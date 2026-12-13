/**
 * Autonomous Orchestration Engine (Pipeline Manager)
 * Central factory control-plane entrypoint implementing:
 *   await orchestrator.run({
 *     projectId, problemStatement, autonomy, approvalPolicy, verification, deploymentTarget
 *   })
 * Continues driving stages until reaching a terminal state (COMPLETED, BLOCKED, PAUSED, FAILED).
 */

const fs = require('fs');
const crypto = require('node:crypto');
const path = require('path');
const { LifecycleController, PIPELINE_STATES } = require('./lifecycle-controller');
const { ExecutionCoordinator } = require('./execution-coordinator');
const { DeploymentManager } = require('../deployment/deployment-manager');
const { ProductionRelease } = require('../deployment/production-release');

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
    return this._withExecution(() => this._run(config));
  }

  async _withExecution(operation) {
    if (this.executionInProgress) throw new Error('A pipeline operation is already running. Wait for it to settle before run or resume.');
    this.executionInProgress = true;
    if (this.abortController.signal.aborted) this.abortController = new AbortController();
    try {
      return await operation();
    } finally {
      this.executionInProgress = false;
    }
  }

  async _run(config = {}) {
    const runOptions = {
      ...this.options,
      ...config,
      autonomy: config.autonomy || this.options.autonomy || 'autonomous',
      approvalPolicy: config.approvalPolicy || this.options.approvalPolicy || 'risk-based',
      verification: config.verification || this.options.verification || 'strict',
      deploymentTarget: config.deploymentTarget || this.options.deploymentTarget || 'staging'
    };
    this.lastRunOptions = runOptions;

    await this.lifecycle.syncFromAdapter(runOptions.projectId);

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
    return this._withExecution(() => this._resume(config));
  }

  async _resume(config = {}) {
    await this.lifecycle.syncFromAdapter(config.projectId || this.options.projectId);
    const recovery = this.lifecycle.recoverIfInterrupted();
    const state = recovery.state || this.lifecycle.getState();

    const runOptions = {
      ...this.options,
      ...(this.lastRunOptions || {}),
      ...config,
      projectId: config.projectId || this.options.projectId || state.projectId,
      problemStatement: config.problemStatement || state.problemStatement,
      autonomy: config.autonomy || state.autonomyMode || 'autonomous',
      approvalPolicy: config.approvalPolicy || state.approvalPolicy || 'risk-based',
      verification: config.verification || state.verificationMode || 'strict',
      deploymentTarget: config.deploymentTarget || state.deploymentTarget || 'staging'
    };
    this.lastRunOptions = runOptions;

    if (state.pendingCandidateRework) {
      this._restoreCandidateRework(state.pendingCandidateRework, runOptions);
      return this._executeFromState(this.lifecycle.getState(), runOptions);
    }

    const isFixture = runOptions.trustedFixture ?? (typeof runOptions.executorFn === 'function');
    const allowMockVerification = isFixture || Boolean(runOptions.allowMockVerification && runOptions.backend === 'mock');
    const runnerIdentity = isFixture ? null : process.env.ASEF_RUNNER_IMAGE;

    if (state.lifecycleState === PIPELINE_STATES.PAUSED || state.lifecycleState === PIPELINE_STATES.BLOCKED || state.lifecycleState === PIPELINE_STATES.FAILED) {
      // Transition back cleanly without bypassing hash-bound Stage 5 verification
      let stage5Fresh = this.lifecycle.isVerificationFresh(allowMockVerification, runnerIdentity);
      if (state.currentStageIndex >= 6 && !stage5Fresh) {
        this.lifecycle.invalidateStaleVerification('Source tree mutated or verification evidence became stale prior to resume');
        stage5Fresh = false;
      }
      const latestAfterInvalidate = this.lifecycle.getState();
      const resumeState = (latestAfterInvalidate.currentStageIndex >= 6 && stage5Fresh)
        ? PIPELINE_STATES.PACKAGING
        : (latestAfterInvalidate.currentStageIndex >= 4 ? PIPELINE_STATES.PLANNED : (latestAfterInvalidate.pausedFromState || PIPELINE_STATES.ANALYZING));
      this.lifecycle.transition(resumeState, `Resuming pipeline from ${state.lifecycleState} state`);
    } else if (state.currentStageIndex >= 6 && !this.lifecycle.isVerificationFresh(allowMockVerification, runnerIdentity)) {
      this.lifecycle.invalidateStaleVerification('Source tree mutated after Stage 5 verification');
      this.lifecycle.transition(PIPELINE_STATES.REWORK_REQUIRED, 'Verification invalidated due to source modification', 5);
      this.lifecycle.transition(PIPELINE_STATES.PLANNED, 'Re-queuing verification after source change', 4);
    }

    return this._executeFromState(this.lifecycle.getState(), runOptions);
  }

  _restoreCandidateRework(pending, runOptions) {
    const limit = runOptions.maxReworkCycles !== undefined ? runOptions.maxReworkCycles : 1;
    const current = this.lifecycle.getState();
    const counted = current.deploymentReworkCount || 0;
    if (pending.kind !== 'candidate-acceptance' || !Number.isSafeInteger(pending.cycle) ||
        pending.cycle < 1 || pending.cycle > limit || pending.cycle < counted || pending.cycle > counted + 1 ||
        typeof pending.diagnostics !== 'string') {
      throw new Error('Pending candidate rework exceeds its durable cycle limit or has invalid state.');
    }
    if (counted < pending.cycle) {
      if (current.lifecycleState !== PIPELINE_STATES.PACKAGING) {
        this.lifecycle.transition(PIPELINE_STATES.PACKAGING, 'Recovering the durable candidate rework obligation', 6);
      }
      this.lifecycle.transition(PIPELINE_STATES.REWORK_REQUIRED, pending.diagnostics, 6, { reworkKind: 'deployment' });
    }
    this.lifecycle.invalidateStaleVerification('Independent candidate acceptance requires a new implementation epoch.');
    const state = this.lifecycle.getState();
    if (state.lifecycleState === PIPELINE_STATES.PACKAGING) {
      this.lifecycle.transition(PIPELINE_STATES.BLOCKED, 'Resuming an already-counted candidate rework cycle', 6);
    }
    this.lifecycle.transition(PIPELINE_STATES.PLANNED, 'Re-queuing the durable candidate acceptance failure', 4);
    runOptions.pendingCandidateRework = pending;
    runOptions.deploymentReworkDiagnostics = pending.diagnostics;
  }

  async _executeFromState(state, runOptions) {
    const coordinator = new ExecutionCoordinator(this.projectDir, this.lifecycle, {
      ...runOptions,
      projectId: runOptions.projectId || state.projectId
    });
    const problemStatement = runOptions.problemStatement || state.problemStatement || 'Build production service';

    let architecturePlan = null;
    let executableTasks = [];

    try {
      const targetCheck = DeploymentManager.validateTargetCapability(runOptions.deploymentTarget || 'staging');
      if (!targetCheck.valid) {
        throw new Error(targetCheck.reason);
      }
      const preflightArch = coordinator.archPlanner.planArchitecture({
        problemStatement,
        proposedStack: runOptions.proposedStack || state.selectedStack || state.proposedStack,
        deploymentTarget: runOptions.deploymentTarget
      });
      if (!coordinator.isFixture && !preflightArch.supportedByIsolatedProfile) {
        throw new Error(`Unsupported isolated stack "${preflightArch.selectedStack}". The current runtime supports Node.js.`);
      }

      coordinator.prepareExecution(preflightArch, problemStatement);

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

      if (!coordinator.isFixture && !['mern', 'modern-ts-fullstack'].includes(architecturePlan.selectedStack)) {
        throw new Error(`Unsupported isolated stack "${architecturePlan.selectedStack}". The current runtime supports Node.js.`);
      }

      // 3. Planning & Executable Task DAG
      if (this.lifecycle.getState().currentStageIndex <= 3) {
        executableTasks = await coordinator.runPlanning(problemStatement, architecturePlan, this.abortController);
      } else {
        const planPath = path.join(this.projectDir, '03_implementation_plan.md');
        const planMarkdown = fs.existsSync(planPath) ? fs.readFileSync(planPath, 'utf8') : '';
        const planDigest = crypto.createHash('sha256').update(planMarkdown).digest('hex');
        if (state.planDigest === planDigest && Array.isArray(state.plannedTasks) && state.plannedTasks.length > 0) {
          executableTasks = state.plannedTasks;
        } else {
          executableTasks = coordinator.dagPlanner.buildExecutableDag({
            planMarkdown,
            profile: architecturePlan.profile,
            architecture: architecturePlan,
            deploymentTarget: runOptions.deploymentTarget,
            productionContract: coordinator.productionRelease?.contract || null
          });
        }
        if (coordinator.productionRelease) coordinator.dagPlanner.validateProductionDag(executableTasks, coordinator.productionRelease.contract);
      }

      // 4 -> 7. Bounded Rework Controller spanning Verification AND Deployment Health
      const maxDeploymentRework = runOptions.maxReworkCycles !== undefined ? runOptions.maxReworkCycles : 1;
      let implRes = { success: true };
      let relRes = null;

      while (true) {
        const verificationFresh = this.lifecycle.isVerificationFresh(
          coordinator.isFixture || Boolean(runOptions.allowMockVerification && runOptions.backend === 'mock'),
          coordinator.isFixture ? null : process.env.ASEF_RUNNER_IMAGE
        );
        if (this.lifecycle.getState().currentStageIndex <= 5 || !verificationFresh) {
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
          if (runOptions.pendingCandidateRework) {
            this.lifecycle.completeCandidateRework(runOptions.pendingCandidateRework.cycle);
            delete runOptions.pendingCandidateRework;
            delete runOptions.deploymentReworkDiagnostics;
          }
        }

        // 6 & 7. Packaging, Staging Deployment, Health Checks & Release Approval
        const persistedDeploymentRework = this.lifecycle.getState().deploymentReworkCount || 0;
        const canReworkDeployment = runOptions.allowDeploymentRework !== false && persistedDeploymentRework < maxDeploymentRework;
        relRes = await coordinator.runPackagingDeploymentAndRelease(
          problemStatement,
          architecturePlan,
          { ...runOptions, canReworkDeployment },
          this.abortController
        );

        if (!relRes.success && relRes.needsRework && canReworkDeployment) {
          const cycleNum = persistedDeploymentRework + 1;
          coordinator.metrics.recordReworkCycle();
          if (Array.isArray(relRes.acceptanceResults)) {
            const results = relRes.acceptanceResults.slice(0, 40).map(({ id, requirementId, status, passed }) => ({
              id: String(id).slice(0, 80), requirementId: String(requirementId).slice(0, 32),
              status: Number.isInteger(status) ? status : null, passed: passed === true
            }));
            const pending = {
              kind: 'candidate-acceptance', cycle: cycleNum,
              diagnostics: `Independent candidate acceptance failed. Case results: ${JSON.stringify(results)}`,
              createdAt: new Date().toISOString()
            };
            this.lifecycle.recordCandidateRework(pending);
            this._restoreCandidateRework(pending, runOptions);
            continue;
          }
          this.lifecycle.invalidateStaleVerification(`Deployment health check failed (${relRes.reason}); scheduling rework cycle #${cycleNum}`);
          this.lifecycle.transition(PIPELINE_STATES.REWORK_REQUIRED, `Deployment unhealthy: ${relRes.reason}`, 6, { reworkKind: 'deployment' });
          this.lifecycle.transition(PIPELINE_STATES.PLANNED, 'Re-queuing implementation after unhealthy deployment diagnostics', 4);
          runOptions = {
            ...runOptions,
            deploymentReworkDiagnostics: `Stage 6 Candidate Acceptance Failed: ${relRes.reason}` +
              (Array.isArray(relRes.acceptanceResults) ? `\nIndependent case results: ${JSON.stringify(relRes.acceptanceResults)}` : '')
          };
          continue;
        }
        break;
      }

      const metrics = coordinator.metrics.finalize();
      const finalState = this.lifecycle.getState();

      return {
        success: relRes.success,
        lifecycleState: finalState.lifecycleState,
        projectStatus: implRes.success ? 'VERIFIED' : 'FAILED',
        deploymentStatus: relRes.deploymentStatus
          || (relRes.deploymentResult?.success && relRes.deploymentResult.record && coordinator.isFixture
            ? 'FIXTURE SMOKE CHECK'
            : (relRes.deploymentResult?.record?.status === 'HEALTHY' && relRes.deploymentResult?.record?.persistent
              ? `ACTIVE (${relRes.deploymentResult.record.url})`
              : (relRes.deploymentResult?.record?.status === 'ROLLED_BACK'
                ? `ROLLED_BACK (${relRes.deploymentResult.record.url || 'restored'})`
                : 'NOT DEPLOYED'))),
        releaseStatus: coordinator.isFixture && relRes.releaseStatus === 'APPROVED'
          ? 'FIXTURE PASSED'
          : relRes.releaseStatus || (relRes.awaitingApproval ? 'APPROVAL_REQUIRED' : 'BLOCKED'),
        message: relRes.success ? relRes.reason : undefined,
        error: relRes.success ? undefined : relRes.reason,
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
    } finally {
      await this.lifecycle.flushAdapter();
    }
  }

  pause(reason = 'Paused by operator') {
    return this.lifecycle.transition(PIPELINE_STATES.PAUSED, reason);
  }

  cancel(reason = 'Cancelled by operator') {
    this.abortController.abort();
    return this.lifecycle.transition(PIPELINE_STATES.PAUSED, reason);
  }

  approve(approvalId, approved = true, approver = '', comment = '', authOptions = {}) {
    const state = this.lifecycle.getState();
    const options = this.lastRunOptions || this.options;
    const fixture = options.trustedFixture ?? (typeof options.executorFn === 'function');
    if (state.deploymentTarget === 'production' && !fixture && options.backend !== 'mock') {
      if (!approved) throw new Error('Production approvals require an affirmative operator-signed attestation. An unapproved candidate remains blocked.');
      const publisher = new ProductionRelease(this.projectDir);
      if (publisher.contract.projectId !== state.projectId) throw new Error('The production contract belongs to a different project.');
      return publisher.approve(approvalId, approver, authOptions.token);
    }
    const coord = new ExecutionCoordinator(this.projectDir, this.lifecycle, { ...options, projectId: state.projectId });
    return coord.approvalManager.resolveApproval(approvalId, approved, approver, comment, authOptions);
  }

  getStatus() {
    return this.lifecycle.getState();
  }
}

module.exports = {
  AutonomousOrchestrator,
  PIPELINE_STATES
};
