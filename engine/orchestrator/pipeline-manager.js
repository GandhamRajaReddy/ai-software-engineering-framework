/**
 * Autonomous Orchestration Engine (Pipeline Manager)
 * Central factory control-plane entrypoint implementing:
 *   await orchestrator.run({
 *     projectId, problemStatement, autonomy, approvalPolicy, verification, deploymentTarget
 *   })
 * Continues driving stages until reaching a terminal state (COMPLETED, BLOCKED, PAUSED, FAILED).
 */

const fs = require('fs');
const path = require('path');
const { LifecycleController, PIPELINE_STATES } = require('./lifecycle-controller');
const { ExecutionCoordinator } = require('./execution-coordinator');

class AutonomousOrchestrator {
  constructor(projectDir = process.cwd(), options = {}) {
    this.projectDir = path.resolve(projectDir);
    this.options = options;
    this.abortController = new AbortController();
    this.lifecycle = new LifecycleController(this.projectDir, options);
  }

  /**
   * Executes the full autonomous software delivery lifecycle
   */
  async run(config = {}) {
    const runOptions = {
      ...this.options,
      ...config,
      autonomy: config.autonomy || this.options.autonomy || 'autonomous',
      approvalPolicy: config.approvalPolicy || this.options.approvalPolicy || 'risk-based',
      verification: config.verification || this.options.verification || 'strict',
      deploymentTarget: config.deploymentTarget || this.options.deploymentTarget || 'staging'
    };

    // Recover cleanly if resuming from interrupted snapshot
    const state = this.lifecycle.initializePipeline({
      projectId: runOptions.projectId,
      projectName: runOptions.projectName || runOptions.projectId,
      problemStatement: runOptions.problemStatement || '',
      proposedStack: runOptions.proposedStack,
      autonomyMode: runOptions.autonomy,
      approvalPolicy: runOptions.approvalPolicy,
      verificationMode: runOptions.verification,
      deploymentTarget: runOptions.deploymentTarget
    });

    return this._executeFromState(state, runOptions);
  }

  /**
   * Resumes a paused, crashed, or approval-blocked pipeline seamlessly
   */
  async resume(config = {}) {
    const recovery = this.lifecycle.recoverIfInterrupted();
    const state = recovery.state || this.lifecycle.getState();

    const runOptions = {
      ...this.options,
      ...config,
      problemStatement: config.problemStatement || state.problemStatement,
      autonomy: config.autonomy || state.autonomyMode || 'autonomous',
      approvalPolicy: config.approvalPolicy || state.approvalPolicy || 'risk-based',
      verification: config.verification || state.verificationMode || 'strict',
      deploymentTarget: config.deploymentTarget || state.deploymentTarget || 'staging'
    };

    if (state.lifecycleState === PIPELINE_STATES.PAUSED || state.lifecycleState === PIPELINE_STATES.BLOCKED || state.lifecycleState === PIPELINE_STATES.FAILED) {
      // Transition back cleanly into an active stage state before resuming loop without bypassing verification
      const stage5Verified = Boolean(state.stages && state.stages[5] && state.stages[5].status === 'COMPLETED');
      const resumeState = (state.currentStageIndex >= 6 && stage5Verified)
        ? PIPELINE_STATES.PACKAGING
        : (state.currentStageIndex >= 4 ? PIPELINE_STATES.PLANNED : (state.pausedFromState || PIPELINE_STATES.ANALYZING));
      this.lifecycle.transition(resumeState, `Resuming pipeline from ${state.lifecycleState} state`);
    }

    return this._executeFromState(this.lifecycle.getState(), runOptions);
  }

  async _executeFromState(state, runOptions) {
    const coordinator = new ExecutionCoordinator(this.projectDir, this.lifecycle, runOptions);
    const problemStatement = runOptions.problemStatement || state.problemStatement || 'Build production service';

    let architecturePlan = null;
    let executableTasks = [];

    try {
      // 1. Problem Ingestion & Requirements
      if (state.currentStageIndex <= 1) {
        await coordinator.runAnalysisAndRequirements(problemStatement, runOptions, this.abortController);
      }

      // 2. Architecture & Stack Selection
      if (this.lifecycle.getState().currentStageIndex <= 2) {
        architecturePlan = await coordinator.runArchitecture(problemStatement, runOptions, this.abortController);
      } else {
        architecturePlan = coordinator.archPlanner.planArchitecture({
          problemStatement,
          proposedStack: state.selectedStack || state.proposedStack,
          deploymentTarget: runOptions.deploymentTarget
        });
      }

      // 3. Planning & Executable Task DAG
      if (this.lifecycle.getState().currentStageIndex <= 3) {
        executableTasks = await coordinator.runPlanning(problemStatement, architecturePlan, this.abortController);
      } else {
        const planPath = path.join(this.projectDir, '03_implementation_plan.md');
        const planMarkdown = fs.existsSync(planPath) ? fs.readFileSync(planPath, 'utf8') : '';
        executableTasks = coordinator.dagPlanner.buildExecutableDag({
          planMarkdown,
          profile: architecturePlan.profile,
          architecture: architecturePlan,
          deploymentTarget: runOptions.deploymentTarget
        });
      }

      // 4 & 5. Implementation + Dual-Control Independent Verification (with Rework Loop)
      let implRes = { success: true };
      if (this.lifecycle.getState().currentStageIndex <= 5) {
        implRes = await coordinator.runImplementationAndVerification(
          problemStatement,
          architecturePlan,
          executableTasks,
          runOptions,
          this.abortController
        );
        if (!implRes.success) {
          const metrics = coordinator.metrics.finalize();
          return {
            success: false,
            lifecycleState: this.lifecycle.getState().lifecycleState,
            projectStatus: implRes.awaitingApproval ? 'PLANNED' : 'FAILED',
            deploymentStatus: 'NOT DEPLOYED',
            releaseStatus: implRes.awaitingApproval ? 'APPROVAL_REQUIRED' : 'FAILED',
            awaitingApproval: Boolean(implRes.awaitingApproval),
            approvalId: implRes.approvalId || null,
            error: implRes.error || implRes.reason,
            metrics,
            state: this.lifecycle.getState()
          };
        }
      }

      // 6 & 7. Packaging, Staging Deployment, Health Checks & Release Approval
      const relRes = await coordinator.runPackagingDeploymentAndRelease(
        problemStatement,
        architecturePlan,
        runOptions,
        this.abortController
      );

      const metrics = coordinator.metrics.finalize();
      const finalState = this.lifecycle.getState();

      return {
        success: relRes.success,
        lifecycleState: finalState.lifecycleState,
        projectStatus: implRes.success ? 'VERIFIED' : 'FAILED',
        deploymentStatus: relRes.deploymentResult && relRes.deploymentResult.success ? `${runOptions.deploymentTarget.toUpperCase()} READY` : 'NOT DEPLOYED',
        releaseStatus: relRes.releaseStatus || (relRes.awaitingApproval ? 'APPROVAL_REQUIRED' : 'BLOCKED'),
        awaitingApproval: Boolean(relRes.awaitingApproval),
        approvalId: relRes.approvalId || null,
        architecture: {
          stack: architecturePlan.selectedStack,
          specialists: architecturePlan.specialists
        },
        releaseGate: relRes.releaseGate || null,
        deployment: relRes.deploymentResult ? relRes.deploymentResult.record : null,
        metrics,
        state: finalState
      };
    } catch (err) {
      const current = this.lifecycle.getState();
      if (err.message.includes('PIPELINE_ABORTED') || err.message.includes('BUDGET_EXCEEDED')) {
        if (current.lifecycleState !== PIPELINE_STATES.PAUSED && current.lifecycleState !== PIPELINE_STATES.FAILED) {
          this.lifecycle.transition(PIPELINE_STATES.PAUSED, err.message);
        }
      } else if (current.lifecycleState !== PIPELINE_STATES.FAILED && current.lifecycleState !== PIPELINE_STATES.COMPLETED) {
        this.lifecycle.transition(PIPELINE_STATES.FAILED, err.message);
      }

      const metrics = coordinator.metrics.finalize();
      return {
        success: false,
        lifecycleState: this.lifecycle.getState().lifecycleState,
        error: err.message,
        metrics,
        state: this.lifecycle.getState()
      };
    }
  }

  pause(reason = 'Paused by operator') {
    return this.lifecycle.transition(PIPELINE_STATES.PAUSED, reason);
  }

  cancel(reason = 'Cancelled by operator') {
    this.abortController.abort();
    return this.lifecycle.transition(PIPELINE_STATES.PAUSED, reason);
  }

  approve(approvalId, approved = true, approver = 'human-operator', comment = '') {
    const coord = new ExecutionCoordinator(this.projectDir, this.lifecycle, this.options);
    return coord.approvalManager.resolveApproval(approvalId, approved, approver, comment);
  }

  getStatus() {
    return this.lifecycle.getState();
  }
}

module.exports = {
  AutonomousOrchestrator,
  PIPELINE_STATES
};
