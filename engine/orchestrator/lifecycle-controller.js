/**
 * Lifecycle Controller
 * Owns canonical pipeline state transitions, crash recovery, stage handoff validation,
 * and schema-bound event emission via PipelineRepository & EventStore.
 */

const { PIPELINE_STATES, PipelineRepository } = require('../persistence/pipeline-repository');
const { EventStore } = require('../persistence/event-store');
const { JsonFilePersistenceAdapter } = require('../persistence/persistence-adapter');
const { STAGES } = require('../../cli/stages-config');
const { SchemaValidator } = require('../../cli/schema-validator');
const { computeSourceTreeHash, getValidEvidence } = require('../../cli/evidence-registry');

class LifecycleController {
  constructor(projectDir, options = {}) {
    this.projectDir = projectDir;
    this.schemaValidator = options.schemaValidator || new SchemaValidator();
    this.adapter = options.adapter || new JsonFilePersistenceAdapter(projectDir);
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

  initializePipeline(options = {}) {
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
  }

  getState() {
    return this.pipelineRepo.load();
  }

  saveState(state) {
    return this.pipelineRepo.save(state);
  }

  transition(targetState, reason = null, stageIndex = null, extra = {}) {
    return this.adapter.withLock(() => {
      const updated = this.pipelineRepo.transitionState(targetState, { reason });
      this.eventStore.append({
        type: `STATE_${targetState}`,
        pipelineState: updated.lifecycleState,
        stageIndex: stageIndex !== null ? stageIndex : updated.currentStageIndex,
        actor: extra.actor || 'orchestrator',
        idempotencyKey: extra.idempotencyKey || null,
        payload: { reason, ...extra }
      });
      return updated;
    });
  }

  markStageCompleted(stageIndex, artifacts = []) {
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

      this.saveState(state);
      this.eventStore.append({
        type: 'STAGE_HANDOFF',
        pipelineState: state.lifecycleState,
        stageIndex,
        actor: STAGES[stageIndex].agent,
        payload: handoffPayload
      });

      return { state, handoffPayload };
    });
  }

  isVerificationFresh(allowMockVerification = false) {
    const state = this.getState();
    const stage5Done = Boolean(state.stages && state.stages[5] && state.stages[5].status === 'COMPLETED');
    if (!stage5Done) return false;
    const currentHash = computeSourceTreeHash(this.projectDir);
    if (!state.verifiedSourceTreeHash || state.verifiedSourceTreeHash !== currentHash) {
      return false;
    }
    if (!allowMockVerification) {
      const ev = getValidEvidence(this.projectDir, 'TEST_EXECUTION');
      if (!ev.valid) return false;
    }
    return true;
  }

  invalidateStaleVerification(reason = 'Source tree changed after verification') {
    const state = this.getState();
    state.verifiedSourceTreeHash = null;
    if (state.stages && state.stages[5]) {
      state.stages[5].status = 'PENDING';
    }
    state.currentStageIndex = 4;
    this.saveState(state);
    this.eventStore.append({
      type: 'STALE_VERIFICATION_DETECTED',
      pipelineState: state.lifecycleState,
      stageIndex: 5,
      actor: 'orchestrator',
      payload: { reason, currentSourceHash: computeSourceTreeHash(this.projectDir) }
    });
    return state;
  }

  recoverIfInterrupted() {
    const reconcile = this.pipelineRepo.reconcileFromEvents(this.eventStore.readAll());
    const recovery = this.pipelineRepo.recoverInterrupted();
    if (recovery.recovered || reconcile.reconciled) {
      const recoveredState = recovery.state || reconcile.state;
      this.eventStore.append({
        type: 'CRASH_RECOVERY',
        pipelineState: recoveredState ? recoveredState.lifecycleState : PIPELINE_STATES.PAUSED,
        stageIndex: recoveredState ? recoveredState.currentStageIndex : 0,
        actor: 'orchestrator',
        payload: {
          recoveredFrom: recovery.recoveredFrom || (recoveredState && recoveredState.pausedFromState) || 'EVENT_STREAM_RECONCILIATION',
          reconciledFromEvents: Boolean(reconcile.reconciled)
        }
      });
      return {
        recovered: true,
        recoveredFrom: recovery.recoveredFrom || 'EVENT_STREAM_RECONCILIATION',
        reconciledFromEvents: Boolean(reconcile.reconciled),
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
