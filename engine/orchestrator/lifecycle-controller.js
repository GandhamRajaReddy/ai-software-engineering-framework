/**
 * Lifecycle Controller
 * Owns canonical pipeline state transitions, crash recovery, stage handoff validation,
 * and schema-bound event emission via PipelineRepository & EventStore.
 */

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { PIPELINE_STATES, PipelineRepository } = require('../persistence/pipeline-repository');
const { EventStore } = require('../persistence/event-store');
const { TaskRepository } = require('../persistence/task-repository');
const { createPersistenceAdapter } = require('../persistence/persistence-adapter');
const { STAGES } = require('../../cli/stages-config');
const { SchemaValidator } = require('../../cli/schema-validator');
const { computeSourceTreeHash, getValidEvidence } = require('../../cli/evidence-registry');
const { getRequirementTraceabilityEvidence } = require('../verification/requirement-traceability');

class LifecycleController {
  constructor(projectDir, options = {}) {
    this.projectDir = path.resolve(projectDir);
    this.options = options;
    this.controlFile = path.join(projectDir, '.asef', 'run-control.json');
    this.schemaValidator = options.schemaValidator || new SchemaValidator();
    this.adapter = createPersistenceAdapter(projectDir, options);
    this.pipelineRepo = options.pipelineRepo || new PipelineRepository(projectDir, {
      schemaValidator: this.schemaValidator,
      adapter: this.adapter
    });
    this.eventStore = options.eventStore || new EventStore(projectDir, {
      schemaValidator: this.schemaValidator,
      adapter: this.adapter,
      hmacKey: options.hmacKey
    });
  }

  async syncFromAdapter(projectId) {
    if (typeof this.adapter.syncFromBackingStore === 'function') {
      return this.adapter.syncFromBackingStore(projectId);
    }
    return null;
  }

  async flushAdapter() {
    if (typeof this.adapter.flush === 'function') {
      return this.adapter.flush();
    }
    return null;
  }

  initializePipeline(options = {}) {
    return this.adapter.withLock(() => {
      if (this.eventStore.readVerified().some(event => event.type === 'PIPELINE_CREATED')) {
        throw new Error('A pipeline already exists in this workspace. Use pipeline resume.');
      }
      const state = this.pipelineRepo.buildInitialState(options);
      const { projectId, projectName, problemStatement, proposedStack, autonomyMode, approvalPolicy,
        verificationMode, deploymentTarget, createdAt, runPolicy } = state;
      this.eventStore.append({
        type: 'PIPELINE_CREATED',
        pipelineState: state.lifecycleState,
        stageIndex: 0,
        actor: 'orchestrator',
        payload: {
          projectId, autonomyMode, approvalPolicy, deploymentTarget,
          manifest: {
            version: 1,
            intent: { projectId, projectName, problemStatement, proposedStack, autonomyMode, approvalPolicy,
              verificationMode, deploymentTarget, createdAt, ...(runPolicy ? { runPolicy } : {}) }
          }
        }
      });
      return this.pipelineRepo.save(state);
    });
  }

  readControl() {
    let control;
    try { control = JSON.parse(fs.readFileSync(this.controlFile, 'utf8')); }
    catch (error) {
      if (error.code === 'ENOENT') return { owner: null, request: null };
      throw new Error('Pipeline execution control is unreadable or malformed.', { cause: error });
    }
    if (!control || typeof control !== 'object' || Array.isArray(control) ||
        (control.owner != null && (typeof control.owner.id !== 'string' || !control.owner.id ||
          !Number.isSafeInteger(control.owner.pid) || control.owner.pid <= 0)) ||
        (control.request != null && (typeof control.request.id !== 'string' || !control.request.id ||
          typeof control.request.reason !== 'string'))) {
      throw new Error('Pipeline execution control contains invalid ownership or pause data.');
    }
    return control;
  }

  hasActiveExecution() {
    return this._ownerIsAlive(this.readControl().owner);
  }

  _ownerIsAlive(owner) {
    if (!owner) return false;
    if (!Number.isSafeInteger(owner.pid) || owner.pid <= 0) throw new Error('Invalid pipeline execution owner.');
    try {
      process.kill(owner.pid, 0);
      return true;
    } catch (error) {
      if (error.code === 'ESRCH') return false;
      if (error.code === 'EPERM') return true;
      throw error;
    }
  }

  claimExecution(resume) {
    return this.adapter.withLock(() => {
      let control = this.readControl();
      if (this._ownerIsAlive(control.owner)) throw new Error('A pipeline operation is already running in this workspace.');
      if (control.request && !resume) throw new Error('The pipeline is paused. Use pipeline resume.');
      if (control.request) {
        const events = this.eventStore.readVerified({ requiredEventTypes: ['PIPELINE_CREATED'] });
        this.pipelineRepo.reconcileFromEvents(events);
        this.settleExecution(control.owner?.id);
        control = { owner: null, request: null };
      }
      const owner = { id: randomUUID(), pid: process.pid };
      this.adapter.writeJsonAtomic(this.controlFile, { ...control, owner });
      return owner.id;
    });
  }

  requestPause(reason) {
    return this.adapter.withLock(() => {
      const control = this.readControl();
      const events = this.eventStore.readVerified({ requiredEventTypes: ['PIPELINE_CREATED'] });
      const active = this._ownerIsAlive(control.owner);
      const state = active ? this.getState() : this.pipelineRepo.reconcileFromEvents(events).state;
      if (state.lifecycleState === PIPELINE_STATES.COMPLETED) throw new Error('The pipeline has already completed.');
      control.request ||= { id: randomUUID(), reason, requestedAt: new Date().toISOString() };
      this.adapter.writeJsonAtomic(this.controlFile, control);
      if (active) return { ...state, controlStatus: 'PAUSE_REQUESTED' };
      return this.settleExecution(control.owner?.id);
    });
  }

  settleExecution(ownerId) {
    return this.adapter.withLock(() => {
      const control = this.readControl();
      if (control.owner?.id !== ownerId) throw new Error('Pipeline execution ownership changed.');
      let paused = null;
      if (control.request) {
        const state = this.pipelineRepo.load();
        if (state.lifecycleState !== PIPELINE_STATES.COMPLETED) {
          paused = this.transition(PIPELINE_STATES.PAUSED, control.request.reason, null, {
            idempotencyKey: `pause:${control.request.id}`
          });
          control.request.acknowledgedAt ||= new Date().toISOString();
        } else {
          control.request = null;
        }
      }
      if (control.request) this.adapter.writeJsonAtomic(this.controlFile, { ...control, owner: null });
      else fs.rmSync(this.controlFile, { force: true });
      return paused;
    });
  }

  getState() {
    if (!fs.existsSync(this.pipelineRepo.stateFile)) {
      return this.adapter.withLock(() => {
        const events = this.eventStore.readVerified();
        if (events.length) return this.pipelineRepo.reconcileFromEvents(events).state;
        return this.pipelineRepo.load();
      });
    }
    return this.pipelineRepo.load();
  }

  saveState(state) {
    return this.adapter.withLock(() => {
      this.executionGuard?.();
      return this.pipelineRepo.save(state);
    });
  }

  recordPlan(planDigest, plannedTasks) {
    return this.adapter.withLock(() => {
      this.executionGuard?.();
      const state = this.getState();
      this.eventStore.append({
        type: 'PLAN_RECORDED', pipelineState: state.lifecycleState, stageIndex: 3,
        actor: 'task_planner', payload: { planDigest, plannedTasks }
      });
      return this.saveState({ ...state, planDigest, plannedTasks });
    });
  }

  recordCandidateRework(pending) {
    return this.adapter.withLock(() => {
      this.executionGuard?.();
      const state = this.getState();
      this.eventStore.append({
        type: 'CANDIDATE_REWORK_PENDING', pipelineState: state.lifecycleState, stageIndex: 6,
        actor: 'orchestrator', payload: { pending }
      });
      state.pendingCandidateRework = pending;
      return this.saveState(state);
    });
  }

  completeCandidateRework(cycle) {
    return this.adapter.withLock(() => {
      this.executionGuard?.();
      const state = this.getState();
      if (state.pendingCandidateRework?.cycle !== cycle) return false;
      this.eventStore.append({
        type: 'CANDIDATE_REWORK_VERIFIED', pipelineState: state.lifecycleState, stageIndex: 5,
        actor: 'test_lead', payload: { cycle }
      });
      delete state.pendingCandidateRework;
      this.saveState(state);
      return true;
    });
  }

  recordReleaseReference(reference) {
    return this.adapter.withLock(() => {
      this.executionGuard?.();
      const state = this.getState();
      this.eventStore.append({
        type: 'PRODUCTION_RELEASE_REFERENCE', pipelineState: state.lifecycleState, stageIndex: 6,
        actor: 'orchestrator', payload: { reference }
      });
      state.releaseReference = reference;
      return this.saveState(state);
    });
  }

  _restoreWorkflowMetadata(events) {
    let sawRework = false;
    let pending = null;
    let reference;
    let plan;
    for (const event of events) {
      if (event.type === 'PLAN_RECORDED') {
        plan = event.payload;
      } else if (event.type === 'CANDIDATE_REWORK_PENDING') {
        pending = event.payload.pending;
        sawRework = true;
      } else if (event.type === 'CANDIDATE_REWORK_VERIFIED' && pending?.cycle === event.payload.cycle) {
        pending = null;
      } else if (event.type === 'PRODUCTION_RELEASE_REFERENCE') {
        reference = event.payload.reference;
      }
    }
    const state = this.getState();
    let changed = false;
    if (sawRework && JSON.stringify(state.pendingCandidateRework || null) !== JSON.stringify(pending)) {
      if (pending) state.pendingCandidateRework = pending;
      else delete state.pendingCandidateRework;
      changed = true;
    }
    if (reference && JSON.stringify(reference) !== JSON.stringify(state.releaseReference)) {
      state.releaseReference = reference;
      changed = true;
    }
    if (plan && (state.planDigest !== plan.planDigest ||
        JSON.stringify(state.plannedTasks) !== JSON.stringify(plan.plannedTasks))) {
      state.planDigest = plan.planDigest;
      state.plannedTasks = plan.plannedTasks;
      changed = true;
    }
    if (changed) this.saveState(state);
    return changed;
  }

  /**
   * Event-First Authoritative Ordering:
   * Validates transition legality -> appends durable event to EventStore FIRST ->
   * then projects snapshot state. A crash between EventStore write and snapshot write
   * reconciles strictly FORWARD (never backwards) from the authoritative event log.
   */
  transition(targetState, reason = null, stageIndex = null, extra = {}) {
    return this.adapter.withLock(() => {
      this.executionGuard?.();
      const preState = this.pipelineRepo.load();
      this.pipelineRepo.validateTransition(preState.lifecycleState, targetState);

      this.eventStore.append({
        type: `STATE_${targetState}`,
        pipelineState: targetState,
        stageIndex: stageIndex !== null ? stageIndex : preState.currentStageIndex,
        actor: extra.actor || 'orchestrator',
        idempotencyKey: extra.idempotencyKey || null,
        payload: { reason, ...extra }
      });

      if (typeof extra.onAfterEventAppend === 'function') {
        extra.onAfterEventAppend();
      }
      if (this.options.faultAfterEventAppend && this.options.faultAfterEventAppend === `STATE_${targetState}`) {
        throw new Error(`[Simulated Crash] Process terminated after EventStore append for STATE_${targetState} before snapshot projection.`);
      }

      return this.pipelineRepo.transitionState(targetState, { reason, reworkKind: extra.reworkKind });
    });
  }

  markStageCompleted(stageIndex, artifacts = [], extra = {}) {
    return this.adapter.withLock(() => {
      this.executionGuard?.();
      const state = this.getState();
      const stage = state.stages[stageIndex];
      if (stage) {
        stage.status = 'COMPLETED';
        stage.completedAt = new Date().toISOString();
        for (const art of artifacts) {
          if (!stage.artifacts.includes(art)) stage.artifacts.push(art);
        }
      }
      if (stageIndex + 1 < STAGES.length) {
        state.currentStageIndex = stageIndex + 1;
        state.stages[stageIndex + 1].status = 'IN_PROGRESS';
        if (!state.stages[stageIndex + 1].startedAt) {
          state.stages[stageIndex + 1].startedAt = new Date().toISOString();
        }
      }

      const handoffPayload = {
        handoff_id: `HO-${Date.now()}-${stageIndex}`,
        timestamp: new Date().toISOString(),
        from_stage: String(stageIndex).padStart(2, '0'),
        to_stage: String(Math.min(stageIndex + 1, STAGES.length - 1)).padStart(2, '0'),
        from_agent: STAGES[stageIndex].agent,
        to_agent: STAGES[Math.min(stageIndex + 1, STAGES.length - 1)].agent,
        artifacts_produced: artifacts.length > 0 ? artifacts : [STAGES[stageIndex].targetArtifact || 'artifact'],
        source_tree_hash: computeSourceTreeHash(this.projectDir),
        gate_status: 'PASSED',
        context_summary: `Stage ${stageIndex} (${STAGES[stageIndex].name}) verified cleanly.`
      };

      const validation = this.schemaValidator.validate(handoffPayload, 'agent_handoff_schema.json');
      if (!validation.valid) {
        throw new Error(`[LifecycleController] Handoff contract invalid: ${validation.errors.join('; ')}`);
      }

      state.history.push({
        timestamp: new Date().toISOString(),
        event: 'STAGE_COMPLETED',
        stageIndex,
        handoff: handoffPayload
      });

      // Step 1: Append authoritative STAGE_HANDOFF event FIRST
      this.eventStore.append({
        type: 'STAGE_HANDOFF',
        pipelineState: state.lifecycleState,
        stageIndex,
        actor: STAGES[stageIndex].agent,
        payload: handoffPayload
      });

      if (typeof extra.onAfterEventAppend === 'function') {
        extra.onAfterEventAppend();
      }
      if (this.options.faultAfterEventAppend && this.options.faultAfterEventAppend === `STAGE_HANDOFF_${stageIndex}`) {
        throw new Error(`[Simulated Crash] Process terminated after STAGE_HANDOFF_${stageIndex} before snapshot projection.`);
      }

      // Step 2: Idempotent snapshot projection
      this.saveState(state);
      return { state, handoffPayload };
    });
  }

  isVerificationFresh(allowMockVerification = false, runnerIdentity = null) {
    const state = this.getState();
    const stage5Done = Boolean(state.stages && state.stages[5] && state.stages[5].status === 'COMPLETED');
    if (!stage5Done) return false;
    const currentHash = computeSourceTreeHash(this.projectDir);
    if (!state.verifiedSourceTreeHash || state.verifiedSourceTreeHash !== currentHash) {
      return false;
    }
    if (!allowMockVerification || runnerIdentity) {
      const ev = getValidEvidence(this.projectDir, 'TEST_EXECUTION');
      if (!ev.valid && !(allowMockVerification && ev.isMock && ev.record?.passed)) return false;
      if (runnerIdentity && ev.record?.details?.runnerIdentity !== runnerIdentity) return false;
    }
    // Acceptance is an obligation of the persisted run, not a caller override.
    // Source-bound unit evidence alone cannot renew expired or superseded proof.
    const policy = state.runPolicy || {};
    const profile = policy.executionProfile || {};
    if (policy.requireRequirementCoverage || policy.traceabilityContractPath || profile.traceabilityContractDigest) {
      if (!policy.traceabilityContractPath || !/^[a-f0-9]{64}$/.test(profile.traceabilityContractDigest || '') ||
          !profile.runnerImage || runnerIdentity && runnerIdentity !== profile.runnerImage) return false;
      const acceptance = getRequirementTraceabilityEvidence(this.projectDir, {
        contractPath: policy.traceabilityContractPath, runnerImage: profile.runnerImage
      });
      if (!acceptance.valid ||
          acceptance.record?.details?.traceability?.receipt?.contractDigest !== profile.traceabilityContractDigest) return false;
    }
    return true;
  }

  invalidateStaleVerification(reason = 'Source tree changed after verification') {
    this.executionGuard?.();
    const state = this.getState();
    this.eventStore.append({
      type: 'STALE_VERIFICATION_DETECTED',
      pipelineState: state.lifecycleState,
      stageIndex: 5,
      actor: 'orchestrator',
      payload: { reason, currentSourceHash: computeSourceTreeHash(this.projectDir) }
    });
    if (typeof this.options.onAfterEventAppend === 'function') {
      this.options.onAfterEventAppend('STALE_VERIFICATION_DETECTED', { stageIndex: 5, reason });
    }
    if (this.options.faultAfterEventAppend === 'STALE_VERIFICATION_DETECTED') {
      throw new Error('Injected fault after event append for STALE_VERIFICATION_DETECTED');
    }
    state.verifiedSourceTreeHash = null;
    if (state.stages && state.stages[5]) {
      state.stages[5].status = 'PENDING';
    }
    state.currentStageIndex = 4;
    this.saveState(state);
    return state;
  }

  recoverIfInterrupted() {
    return this.adapter.withLock(() => this._recoverIfInterrupted());
  }

  _recoverIfInterrupted() {
    const events = this.eventStore.readVerified({ requiredEventTypes: ['PIPELINE_CREATED'] });
    const reconcile = this.pipelineRepo.reconcileFromEvents(events);
    const workflowMetadataRecovered = this._restoreWorkflowMetadata(events);
    const recovery = this.pipelineRepo.recoverInterrupted();
    const taskRepo = new TaskRepository(this.projectDir, { adapter: this.adapter });
    const reclaimedTasks = taskRepo.reclaimAbandonedLeases();
    if (recovery.recovered || reconcile.reconciled || workflowMetadataRecovered || reclaimedTasks.length > 0) {
      const recoveredState = this.getState();
      this.eventStore.append({
        type: 'CRASH_RECOVERY',
        pipelineState: recoveredState ? recoveredState.lifecycleState : PIPELINE_STATES.PAUSED,
        stageIndex: recoveredState ? recoveredState.currentStageIndex : 0,
        actor: 'orchestrator',
        payload: {
          recoveredFrom: recovery.recoveredFrom || (recoveredState && recoveredState.pausedFromState) || 'EVENT_STREAM_RECONCILIATION',
          reconciledFromEvents: Boolean(reconcile.reconciled),
          reclaimedTasks
        }
      });
      return {
        recovered: true,
        recoveredFrom: recovery.recoveredFrom || 'EVENT_STREAM_RECONCILIATION',
        reconciledFromEvents: Boolean(reconcile.reconciled),
        reclaimedTasks,
        state: recoveredState
      };
    }
    return recovery;
  }
}

module.exports = {
  LifecycleController,
  PIPELINE_STATES
};
