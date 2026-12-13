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
const { assertProductionCapabilities } = require('../planning/production-capability-admission');
const { RequirementsPlanner } = require('../planning/requirements-planner');

const RUN_POLICY = ['backend', 'allowMockFallback', 'allowMockVerification', 'maxReworkCycles',
  'allowDeploymentRework', 'tokenBudget', 'costBudgetUsd', 'timeoutMs', 'maxConcurrentPerProvider',
  'taskRetries', 'wallClockMs', 'executionBudgetVersion',
  'concurrencyLimit', 'skipLlmForArchitecture', 'testCommand', 'requireRequirementCoverage', 'traceabilityContractPath', 'dryRunDeployment',
  'ephemeralSigningKey', 'persistentDeployment', 'executionProfile', 'providerPolicy', 'executionKind'];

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

  async _withExecution(operation, { resume = false } = {}) {
    if (this.executionInProgress) throw new Error('A pipeline operation is already running. Wait for it to settle before run or resume.');
    this.executionInProgress = true;
    if (this.abortController.signal.aborted) this.abortController = new AbortController();
    let ownerId;
    let monitor;
    let result;
    let paused;
    try {
      ownerId = this.lifecycle.claimExecution(resume);
      const observe = () => {
        const { owner, request } = this.lifecycle.readControl();
        if (owner?.id !== ownerId) throw new Error('Pipeline execution ownership changed; the stale operation is fenced.');
        // This watchdog must not block worker heartbeats on witness I/O. Fresh
        // authority checks remain mandatory at every attempt/reservation/commit.
        this.activeExecutionBudget?.assertRunDeadline();
        if (request && !this.abortController.signal.aborted) {
          this.abortController.abort(new Error(`PIPELINE_ABORTED: ${request.reason}`));
        }
      };
      this.lifecycle.executionGuard = () => {
        observe();
        this.abortController.signal.throwIfAborted();
      };
      monitor = setInterval(() => {
        try { observe(); } catch (error) { this.abortController.abort(error); }
      }, 50);
      result = await operation();
    } finally {
      clearInterval(monitor);
      this.lifecycle.executionGuard = null;
      this.activeExecutionBudget = null;
      this.executionInProgress = false;
      if (ownerId) paused = this.lifecycle.settleExecution(ownerId);
    }
    if (paused && result?.lifecycleState) {
      return { ...result, success: false, lifecycleState: paused.lifecycleState, state: paused,
        error: this.abortController.signal.reason?.message || 'Execution paused by operator.' };
    }
    return result;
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
    runOptions.backend ||= process.env.ASEF_AGENT_BACKEND || 'direct-llm';
    runOptions.tokenBudget ??= 500000;
    runOptions.costBudgetUsd ??= 10;
    runOptions.timeoutMs ??= 120000;
    runOptions.maxConcurrentPerProvider ??= 2;
    runOptions.taskRetries ??= 1;
    runOptions.maxReworkCycles ??= 1;
    runOptions.wallClockMs ??= 1800000;
    runOptions.executionBudgetVersion = 1;
    this.lastRunOptions = runOptions;

    await this.lifecycle.syncFromAdapter(runOptions.projectId);

    const intent = {
      projectId: runOptions.projectId,
      projectName: runOptions.projectName || runOptions.projectId,
      problemStatement: runOptions.problemStatement || '',
      proposedStack: runOptions.proposedStack,
      autonomyMode: runOptions.autonomy,
      approvalPolicy: runOptions.approvalPolicy,
      verificationMode: runOptions.verification,
      deploymentTarget: runOptions.deploymentTarget
    };
    const candidate = this.lifecycle.pipelineRepo.buildInitialState(intent);
    const admission = await this._admit(candidate, runOptions);
    if (!admission.coordinator) return admission;
    const { coordinator } = admission;
    runOptions.providerPolicy = coordinator.providerPolicy;
    runOptions.executionProfile = coordinator.executionProfile;
    runOptions.executionKind = this._executionKind(coordinator, runOptions);
    const state = this.lifecycle.initializePipeline({
      ...intent,
      runPolicy: Object.fromEntries(RUN_POLICY.filter(key => runOptions[key] !== undefined).map(key => [key, runOptions[key]]))
    });

    return this._executeFromState(state, runOptions, coordinator);
  }

  /**
   * Resumes a paused, crashed, or approval-blocked pipeline seamlessly
   */
  async resume(config = {}) {
    return this._withExecution(() => this._resume(config), { resume: true });
  }

  async _resume(config = {}) {
    await this.lifecycle.syncFromAdapter(config.projectId || this.options.projectId);
    const recovery = this.lifecycle.recoverIfInterrupted();
    const state = recovery.state || this.lifecycle.getState();

    const configured = { ...this.options, ...(this.lastRunOptions || {}),
      ...Object.fromEntries(Object.entries(config).filter(([, value]) => value !== undefined)) };
    const runOptions = {
      ...configured,
      ...state.runPolicy,
      projectId: state.projectId,
      projectName: state.projectName,
      problemStatement: state.problemStatement,
      proposedStack: state.proposedStack,
      autonomy: state.autonomyMode,
      approvalPolicy: state.approvalPolicy,
      verification: state.verificationMode,
      deploymentTarget: state.deploymentTarget
    };
    for (const key of Object.keys(state.runPolicy || {})) {
      if (config[key] !== undefined && config[key] !== runOptions[key]) {
        throw new Error(`Resume cannot change the original ${key} policy.`);
      }
    }
    for (const key of ['projectId', 'problemStatement', 'proposedStack', 'autonomy', 'approvalPolicy', 'verification', 'deploymentTarget']) {
      if (config[key] !== undefined && config[key] !== runOptions[key]) {
        return { success: false, lifecycleState: state.lifecycleState, state, deploymentStatus: 'NOT DEPLOYED',
          releaseStatus: 'ADMISSION_REJECTED', error: `Resume cannot change the original ${key}.` };
      }
    }
    this.lastRunOptions = runOptions;
    if (state.lifecycleState === PIPELINE_STATES.COMPLETED) {
      return { success: true, lifecycleState: state.lifecycleState, state, releaseStatus: 'COMPLETED',
        deploymentStatus: state.releaseReference ? 'RELEASE RECORDED' : 'NOT DEPLOYED' };
    }
    const admission = await this._admit(state, runOptions);
    if (!admission.coordinator) return admission;
    const { coordinator } = admission;

    if (state.pendingCandidateRework) {
      this._restoreCandidateRework(state.pendingCandidateRework, runOptions);
      return this._executeFromState(this.lifecycle.getState(), runOptions, coordinator);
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
        : (latestAfterInvalidate.currentStageIndex >= 4 ? PIPELINE_STATES.PLANNED
          : ([PIPELINE_STATES.REQUIREMENTS_READY, PIPELINE_STATES.ARCHITECTURE_READY].includes(latestAfterInvalidate.pausedFromState)
            ? latestAfterInvalidate.pausedFromState : PIPELINE_STATES.ANALYZING));
      this.lifecycle.transition(resumeState, `Resuming pipeline from ${state.lifecycleState} state`);
    } else if (state.currentStageIndex >= 6 && !this.lifecycle.isVerificationFresh(allowMockVerification, runnerIdentity)) {
      this.lifecycle.invalidateStaleVerification('Source tree mutated after Stage 5 verification');
      this.lifecycle.transition(PIPELINE_STATES.REWORK_REQUIRED, 'Verification invalidated due to source modification', 5);
      this.lifecycle.transition(PIPELINE_STATES.PLANNED, 'Re-queuing verification after source change', 4);
    }

    return this._executeFromState(this.lifecycle.getState(), runOptions, coordinator);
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
      this.activeExecutionBudget?.claimRework('deployment', pending.cycle);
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

  _executionKind(coordinator, options) {
    if (coordinator.isFixture) return 'fixture';
    if (options.backend === 'ide-host') return 'ide-host';
    if (typeof options.executorFn === 'function') return 'injected';
    return options.backend === 'mock' ? 'mock' : 'provider';
  }

  async _admit(state, runOptions) {
    let coordinator;
    try {
      const target = DeploymentManager.validateTargetCapability(runOptions.deploymentTarget);
      if (!target.valid) throw new Error(target.reason);
      if (runOptions.backend === 'ide-host' && target.target === 'production') {
        throw new Error('IDE-hosted execution cannot authorize a production release. Use the separately qualified operator-controlled production workflow.');
      }
      const isFixture = runOptions.trustedFixture ?? (typeof runOptions.executorFn === 'function');
      let productionRelease = null;
      if (!isFixture && runOptions.backend !== 'mock' && runOptions.deploymentTarget === 'production') {
        const blockers = RequirementsPlanner.productionProfileBlockers(state.problemStatement);
        if (blockers.length) throw new Error(`node-http-single-host-v1 does not support: ${blockers.join('; ')}. No provider request was sent.`);
        productionRelease = new ProductionRelease(this.projectDir);
        assertProductionCapabilities({ contract: productionRelease.contract, problemStatement: state.problemStatement });
      }
      coordinator = new ExecutionCoordinator(this.projectDir, this.lifecycle, {
        ...runOptions, projectId: state.projectId, productionRelease
      });
      if (runOptions.executionKind && runOptions.executionKind !== this._executionKind(coordinator, runOptions)) {
        throw new Error('The original execution kind is required to resume this run.');
      }
      const problemStatement = state.problemStatement;
      if (!problemStatement.trim() && !coordinator.isFixture) throw new Error('A complete problem statement is required.');
      const preflightArch = coordinator.archPlanner.planArchitecture({
        problemStatement,
        proposedStack: runOptions.proposedStack || state.selectedStack || state.proposedStack,
        deploymentTarget: runOptions.deploymentTarget,
        productionContract: productionRelease?.contract
      });
      if (!coordinator.isFixture && !preflightArch.supportedByIsolatedProfile) {
        throw new Error(`Unsupported isolated stack "${preflightArch.selectedStack}". The current runtime supports Node.js.`);
      }
      await coordinator.prepareExecution(preflightArch, problemStatement);
      coordinator.contextBuilder.buildPromptContext({ problemStatement });
      coordinator.metrics.admitRun({
        taskRetries: runOptions.taskRetries ?? 1,
        maxReworkCycles: runOptions.maxReworkCycles ?? 1,
        tokenBudget: runOptions.tokenBudget ?? 500000,
        costBudgetUsd: runOptions.costBudgetUsd ?? 10,
        wallClockMs: runOptions.wallClockMs ?? 1800000
      });
      this.activeExecutionBudget = coordinator.metrics;
      this.lifecycle.executionGuard?.();
      return { coordinator };
    } catch (error) {
      return { success: false, lifecycleState: state.lifecycleState, releaseStatus: 'ADMISSION_REJECTED',
        error: error.message, state, metrics: coordinator?.metrics.data };
    }
  }

  async _executeFromState(state, runOptions, coordinator) {
    const problemStatement = state.problemStatement;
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
        if (state.planDigest && Array.isArray(state.plannedTasks) && state.plannedTasks.length > 0) {
          if (state.planDigest !== planDigest) throw new Error('The implementation plan no longer matches the journal. Restore the original plan.');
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
        if (!this.lifecycle.isVerificationFresh(
          coordinator.isFixture || Boolean(runOptions.allowMockVerification && runOptions.backend === 'mock'),
          coordinator.isFixture ? null : process.env.ASEF_RUNNER_IMAGE
        )) {
          this.lifecycle.invalidateStaleVerification('Stage 5 verification or acceptance authority is no longer current before packaging.');
          throw new Error('Current Stage 5 verification and required acceptance evidence must be restored before packaging.');
        }
        const persistedDeploymentRework = Math.max(this.lifecycle.getState().deploymentReworkCount || 0,
          coordinator.metrics.reworkCount('deployment'));
        const canReworkDeployment = runOptions.allowDeploymentRework !== false && persistedDeploymentRework < maxDeploymentRework;
        relRes = await coordinator.runPackagingDeploymentAndRelease(
          problemStatement,
          architecturePlan,
          { ...runOptions, canReworkDeployment },
          this.abortController
        );

        if (!relRes.success && relRes.needsRework && canReworkDeployment) {
          const cycleNum = persistedDeploymentRework + 1;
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
          coordinator.metrics.claimRework('deployment', cycleNum);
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
      if (this.abortController.signal.aborted) {
        // The execution owner acknowledges pause after the operation has fully unwound.
      } else if (err.message.includes('PIPELINE_ABORTED') || err.message.includes('BUDGET_EXCEEDED')) {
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
    const state = this.lifecycle.requestPause(reason);
    if (this.executionInProgress) this.abortController.abort(new Error(`PIPELINE_ABORTED: ${reason}`));
    return state;
  }

  cancel(reason = 'Cancelled by operator') {
    return this.pause(reason);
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
