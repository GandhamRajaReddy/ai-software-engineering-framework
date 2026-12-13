/**
 * Lifecycle Controller
 * Owns canonical pipeline state transitions, crash recovery, stage handoff validation,
 * and schema-bound event emission via PipelineRepository & EventStore.
 */

const { PIPELINE_STATES, PipelineRepository } = require('../persistence/pipeline-repository');
const { EventStore } = require('../persistence/event-store');
const { TaskRepository } = require('../persistence/task-repository');
const { createPersistenceAdapter } = require('../persistence/persistence-adapter');
const { STAGES } = require('../../cli/stages-config');
const { SchemaValidator } = require('../../cli/schema-validator');
const { computeSourceTreeHash, getValidEvidence } = require('../../cli/evidence-registry');

class LifecycleController {
  constructor(projectDir, options = {}) {
    this.projectDir = projectDir;
    this.options = options;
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
      const state = this.pipelineRepo.createInitialState(options);
      this.eventStore.append({
        type: 'PIPELINE_CREATED',
        pipelineState: state.lifecycleState,
        stageIndex: 0,
        actor: 'orchestrator',
        payload: {
          projectId: state.projectId,
          autonomyMode: state.autonomyMode,
          approvalPolicy: state.approvalPolicy,
          deploymentTarget: state.deploymentTarget
        }
      });
      return state;
    });
  }

  getState() {
    return this.pipelineRepo.load();
  }

  saveState(state) {
    return this.pipelineRepo.save(state);
  }

  recordCandidateRework(pending) {
    return this.adapter.withLock(() => {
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
    for (const event of events) {
      if (event.type === 'CANDIDATE_REWORK_PENDING') {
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
    return true;
  }

  invalidateStaleVerification(reason = 'Source tree changed after verification') {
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
    const events = this.eventStore.readAll();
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
