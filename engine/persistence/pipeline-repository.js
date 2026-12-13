/**
 * Atomic Pipeline Repository & Explicit Lifecycle State Machine
 * Manages durable pipeline snapshots, enforces strict state transitions matching
 * the ASEF control-plane specification, and supports crash recovery.
 */

const fs = require('fs');
const path = require('path');
const { STAGES } = require('../../cli/stages-config');
const { SchemaValidator } = require('../../cli/schema-validator');
const { JsonFilePersistenceAdapter } = require('./persistence-adapter');

const PIPELINE_STATES = {
  CREATED: 'CREATED',
  ANALYZING: 'ANALYZING',
  REQUIREMENTS_READY: 'REQUIREMENTS_READY',
  ARCHITECTURE_READY: 'ARCHITECTURE_READY',
  PLANNED: 'PLANNED',
  EXECUTING: 'EXECUTING',
  OUTPUT_GENERATED: 'OUTPUT_GENERATED',
  VERIFYING: 'VERIFYING',
  REWORK_REQUIRED: 'REWORK_REQUIRED',
  PAUSED: 'PAUSED',
  VERIFIED: 'VERIFIED',
  PACKAGING: 'PACKAGING',
  STAGING_DEPLOYMENT: 'STAGING_DEPLOYMENT',
  SMOKE_TESTING: 'SMOKE_TESTING',
  RELEASE_APPROVAL: 'RELEASE_APPROVAL',
  BLOCKED: 'BLOCKED',
  FAILED: 'FAILED',
  COMPLETED: 'COMPLETED'
};

const PIPELINE_TRANSITIONS = {
  [PIPELINE_STATES.CREATED]: [PIPELINE_STATES.ANALYZING, PIPELINE_STATES.PAUSED, PIPELINE_STATES.FAILED],
  [PIPELINE_STATES.ANALYZING]: [PIPELINE_STATES.REQUIREMENTS_READY, PIPELINE_STATES.ARCHITECTURE_READY, PIPELINE_STATES.PAUSED, PIPELINE_STATES.FAILED, PIPELINE_STATES.BLOCKED],
  [PIPELINE_STATES.REQUIREMENTS_READY]: [PIPELINE_STATES.ARCHITECTURE_READY, PIPELINE_STATES.PAUSED, PIPELINE_STATES.FAILED],
  [PIPELINE_STATES.ARCHITECTURE_READY]: [PIPELINE_STATES.PLANNED, PIPELINE_STATES.PAUSED, PIPELINE_STATES.FAILED],
  [PIPELINE_STATES.PLANNED]: [PIPELINE_STATES.EXECUTING, PIPELINE_STATES.PAUSED, PIPELINE_STATES.BLOCKED, PIPELINE_STATES.FAILED],
  [PIPELINE_STATES.EXECUTING]: [PIPELINE_STATES.OUTPUT_GENERATED, PIPELINE_STATES.REWORK_REQUIRED, PIPELINE_STATES.PAUSED, PIPELINE_STATES.FAILED, PIPELINE_STATES.BLOCKED],
  [PIPELINE_STATES.OUTPUT_GENERATED]: [PIPELINE_STATES.VERIFYING, PIPELINE_STATES.PAUSED, PIPELINE_STATES.FAILED],
  [PIPELINE_STATES.VERIFYING]: [PIPELINE_STATES.VERIFIED, PIPELINE_STATES.REWORK_REQUIRED, PIPELINE_STATES.PAUSED, PIPELINE_STATES.FAILED],
  [PIPELINE_STATES.REWORK_REQUIRED]: [PIPELINE_STATES.PLANNED, PIPELINE_STATES.EXECUTING, PIPELINE_STATES.FAILED],
  [PIPELINE_STATES.PAUSED]: [
    PIPELINE_STATES.ANALYZING,
    PIPELINE_STATES.REQUIREMENTS_READY,
    PIPELINE_STATES.ARCHITECTURE_READY,
    PIPELINE_STATES.PLANNED,
    PIPELINE_STATES.EXECUTING,
    PIPELINE_STATES.VERIFYING,
    PIPELINE_STATES.PACKAGING,
    PIPELINE_STATES.FAILED
  ],
  [PIPELINE_STATES.VERIFIED]: [PIPELINE_STATES.PACKAGING, PIPELINE_STATES.RELEASE_APPROVAL, PIPELINE_STATES.PAUSED, PIPELINE_STATES.FAILED],
  [PIPELINE_STATES.PACKAGING]: [PIPELINE_STATES.STAGING_DEPLOYMENT, PIPELINE_STATES.SMOKE_TESTING, PIPELINE_STATES.RELEASE_APPROVAL, PIPELINE_STATES.REWORK_REQUIRED, PIPELINE_STATES.FAILED, PIPELINE_STATES.BLOCKED],
  [PIPELINE_STATES.STAGING_DEPLOYMENT]: [PIPELINE_STATES.SMOKE_TESTING, PIPELINE_STATES.REWORK_REQUIRED, PIPELINE_STATES.FAILED, PIPELINE_STATES.BLOCKED],
  [PIPELINE_STATES.SMOKE_TESTING]: [PIPELINE_STATES.RELEASE_APPROVAL, PIPELINE_STATES.REWORK_REQUIRED, PIPELINE_STATES.FAILED, PIPELINE_STATES.BLOCKED],
  [PIPELINE_STATES.RELEASE_APPROVAL]: [PIPELINE_STATES.COMPLETED, PIPELINE_STATES.PACKAGING, PIPELINE_STATES.BLOCKED, PIPELINE_STATES.FAILED],
  [PIPELINE_STATES.BLOCKED]: [PIPELINE_STATES.RELEASE_APPROVAL, PIPELINE_STATES.PACKAGING, PIPELINE_STATES.PLANNED, PIPELINE_STATES.EXECUTING, PIPELINE_STATES.PAUSED, PIPELINE_STATES.FAILED],
  [PIPELINE_STATES.FAILED]: [PIPELINE_STATES.ANALYZING, PIPELINE_STATES.REWORK_REQUIRED, PIPELINE_STATES.PLANNED, PIPELINE_STATES.PACKAGING],
  [PIPELINE_STATES.COMPLETED]: []
};

class PipelineRepository {
  constructor(projectDir = process.cwd(), options = {}) {
    this.projectDir = path.resolve(projectDir);
    this.stateDir = path.join(this.projectDir, '.asef');
    this.stateFile = path.join(this.stateDir, 'pipeline-state.json');
    this.activePipelineMd = path.join(this.projectDir, 'ACTIVE_PIPELINE.md');
    this.schemaValidator = options.schemaValidator || new SchemaValidator();
    this.adapter = options.adapter || new JsonFilePersistenceAdapter(this.projectDir);
  }

  ensureDir() {
    if (!fs.existsSync(this.stateDir)) {
      fs.mkdirSync(this.stateDir, { recursive: true });
    }
  }

  buildInitialState(options = {}) {
    const now = options.createdAt || new Date().toISOString();
    const projectName = options.projectName || path.basename(this.projectDir);
    const projectId = options.projectId || projectName.toLowerCase().replace(/[^a-z0-9._-]+/g, '-');

    const initialState = {
      version: '2.0.0',
      projectId,
      projectName,
      lifecycleState: PIPELINE_STATES.CREATED,
      status: 'INITIALIZED',
      currentStageIndex: 0,
      reworkCount: 0,
      verificationReworkCount: 0,
      deploymentReworkCount: 0,
      problemStatement: options.problemStatement || '',
      ...(options.runPolicy ? { runPolicy: options.runPolicy } : {}),
      proposedStack: options.proposedStack || 'modern-ts-fullstack',
      selectedStack: null,
      autonomyMode: options.autonomyMode || 'autonomous',
      approvalPolicy: options.approvalPolicy || 'risk-based',
      verificationMode: options.verificationMode || 'strict',
      deploymentTarget: options.deploymentTarget || 'staging',
      createdAt: now,
      updatedAt: now,
      pausedFromState: null,
      stages: STAGES.map(s => ({
        index: s.index,
        id: s.id,
        name: s.name,
        status: s.index === 0 ? 'IN_PROGRESS' : 'PENDING',
        startedAt: s.index === 0 ? now : null,
        completedAt: null,
        artifacts: [],
        gateResults: null,
        errors: []
      })),
      history: [
        {
          timestamp: now,
          event: 'PIPELINE_INITIALIZED',
          stageIndex: 0,
          lifecycleState: PIPELINE_STATES.CREATED
        }
      ],
      stateTransitions: [
        {
          from: null,
          to: PIPELINE_STATES.CREATED,
          timestamp: now,
          reason: 'Pipeline initialized'
        }
      ]
    };

    return initialState;
  }

  createInitialState(options = {}) {
    return this.save(this.buildInitialState(options));
  }

  load(options = {}) {
    if (!fs.existsSync(this.stateFile)) {
      return this.createInitialState(options);
    }

    try {
      const raw = fs.readFileSync(this.stateFile, 'utf8');
      const parsed = JSON.parse(raw);
      // Upgrade legacy state format seamlessly
      if (!parsed.lifecycleState) {
        parsed.lifecycleState = parsed.status === 'COMPLETED'
          ? PIPELINE_STATES.COMPLETED
          : (parsed.status === 'BLOCKED' ? PIPELINE_STATES.BLOCKED : PIPELINE_STATES.CREATED);
      }
      if (!parsed.projectId) {
        parsed.projectId = (parsed.projectName || path.basename(this.projectDir)).toLowerCase().replace(/[^a-z0-9._-]+/g, '-');
      }
      if (!parsed.createdAt) parsed.createdAt = new Date().toISOString();
      if (!parsed.updatedAt) parsed.updatedAt = new Date().toISOString();
      if (parsed.verificationReworkCount === undefined) parsed.verificationReworkCount = 0;
      if (parsed.deploymentReworkCount === undefined) parsed.deploymentReworkCount = 0;
      return parsed;
    } catch (e) {
      return this.createInitialState(options);
    }
  }

  /**
   * Atomically persists snapshot via lock + fsync + temp-rename
   */
  save(state) {
    return this.adapter.withLock(() => {
      this.ensureDir();
      state.updatedAt = new Date().toISOString();

      const validation = this.schemaValidator.validate(state, 'pipeline_state_schema.json');
      if (!validation.valid) {
        throw new Error(`[PipelineRepository] Invalid pipeline state: ${validation.errors.join('; ')}`);
      }

      this.adapter.writeJsonAtomic(this.stateFile, state);
      this.renderActivePipelineMarkdown(state);
      return state;
    });
  }

  /**
   * Validates transition legality without mutating on-disk snapshot yet (used for Event-First writes)
   */
  validateTransition(currentState, targetState) {
    const current = currentState || PIPELINE_STATES.CREATED;
    if (current === targetState) return true;
    if (targetState === PIPELINE_STATES.PAUSED && current !== PIPELINE_STATES.COMPLETED) return true;
    const allowed = PIPELINE_TRANSITIONS[current] || [];
    if (!allowed.includes(targetState)) {
      throw new Error(`Invalid pipeline lifecycle transition: Cannot transition from ${current} to ${targetState}`);
    }
    return true;
  }

  /**
   * Enforces explicit locked state machine transitions and records audit history
   */
  transitionState(targetState, meta = {}) {
    return this.adapter.withLock(() => {
      const state = this.load();
      const current = state.lifecycleState || PIPELINE_STATES.CREATED;

      if (current === targetState) {
        return state;
      }

      this.validateTransition(current, targetState);

      if (targetState === PIPELINE_STATES.PAUSED) {
        state.pausedFromState = current;
      }

      const now = new Date().toISOString();
      state.lifecycleState = targetState;
      state.status = this._mapLegacyStatus(targetState);

      if (!Array.isArray(state.stateTransitions)) {
        state.stateTransitions = [];
      }
      state.stateTransitions.push({
        from: current,
        to: targetState,
        timestamp: now,
        reason: meta.reason || null
      });

      if (targetState === PIPELINE_STATES.REWORK_REQUIRED) {
        state.reworkCount = (state.reworkCount || 0) + 1;
        if (meta.reworkKind === 'deployment') {
          state.deploymentReworkCount = (state.deploymentReworkCount || 0) + 1;
        } else {
          state.verificationReworkCount = (state.verificationReworkCount || 0) + 1;
        }
      }

      this.adapter.writeJsonAtomic(this.stateFile, state);
      this.renderActivePipelineMarkdown(state);
      return state;
    });
  }

  /**
   * Reconciles snapshot state directly from authoritative EventStore stream after a mid-transaction crash
   * Strictly replays chronological events so stale snapshots, missed handoffs, and stale-verification
   * invalidations stay 100% consistent without skipping or repeating completed stages.
   */
  reconcileFromEvents(events = []) {
    if (!Array.isArray(events) || events.length === 0) {
      return { reconciled: false, state: this.load() };
    }

    return this.adapter.withLock(() => {
      const genesis = events.find(event => event.type === 'PIPELINE_CREATED');
      const manifest = genesis?.payload?.manifest;
      if (manifest && manifest.version !== 1) throw new Error('Unsupported pipeline run manifest version.');
      let state;
      try {
        state = JSON.parse(fs.readFileSync(this.stateFile, 'utf8'));
      } catch (error) {
        if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
      }
      const hadSnapshot = Boolean(state);
      let modified = !state;
      if (!state) {
        if (!manifest) throw new Error('Cannot restore the pipeline: the original run manifest is missing.');
        state = this.buildInitialState(manifest.intent);
      }
      const snapshot = JSON.stringify(state);
      if (manifest) {
        // A snapshot is only a projection. Replay progress from genesis, including
        // backwards correction when a complete JSON snapshot claims unrecorded work.
        const initial = this.buildInitialState(manifest.intent);
        state = { ...state, ...initial, updatedAt: state.updatedAt,
          history: Array.isArray(state.history) ? state.history : initial.history };
        if (!Object.hasOwn(manifest.intent, 'runPolicy')) delete state.runPolicy;
        for (const key of ['planDigest', 'plannedTasks', 'pendingCandidateRework', 'releaseReference', 'verifiedSourceTreeHash']) {
          delete state[key];
        }
      }

      let replayedReworkCount = 0;
      let replayedDeployReworkCount = 0;
      let replayedVerifyReworkCount = 0;

      const knownTransitions = new Set(
        (state.stateTransitions || []).map(t => `${t.to}@${t.timestamp || ''}`)
      );

      for (const ev of events) {
        if ((ev.type.startsWith('STATE_') || ev.type === 'CRASH_RECOVERY') && ev.pipeline_state) {
          if (ev.type === 'STATE_REWORK_REQUIRED' && state.lifecycleState !== PIPELINE_STATES.REWORK_REQUIRED) {
            replayedReworkCount++;
            if (ev.payload && ev.payload.reworkKind === 'deployment') replayedDeployReworkCount++;
            else replayedVerifyReworkCount++;
          }
          if (ev.pipeline_state === PIPELINE_STATES.PAUSED && state.lifecycleState !== PIPELINE_STATES.PAUSED) {
            state.pausedFromState = state.lifecycleState;
          }
          if (state.lifecycleState !== ev.pipeline_state) {
            const prevState = state.lifecycleState;
            state.lifecycleState = ev.pipeline_state;
            state.status = this._mapLegacyStatus(ev.pipeline_state);
            const tKey = `${ev.pipeline_state}@${ev.timestamp || ''}`;
            if (!knownTransitions.has(tKey)) {
              state.stateTransitions = state.stateTransitions || [];
              state.stateTransitions.push({
                from: prevState,
                to: ev.pipeline_state,
                timestamp: ev.timestamp || new Date().toISOString(),
                reason: (ev.payload && ev.payload.reason) || 'Reconciled from EventStore'
              });
              knownTransitions.add(tKey);
            }
            modified = true;
          }
          if (ev.pipeline_state === PIPELINE_STATES.ARCHITECTURE_READY && ev.payload && ev.payload.reason) {
            const m = String(ev.payload.reason).match(/Selected stack:\s*(\S+)/i);
            if (m && state.selectedStack !== m[1]) {
              state.selectedStack = m[1];
              modified = true;
            }
          }
        }

        if (ev.type === 'STAGE_HANDOFF' && typeof ev.stage_index === 'number') {
          const idx = ev.stage_index;
          if (state.stages[idx]) {
            if (state.stages[idx].status !== 'COMPLETED') {
              state.stages[idx].status = 'COMPLETED';
              state.stages[idx].completedAt = ev.timestamp;
              modified = true;
            }
            if (ev.payload && Array.isArray(ev.payload.artifacts_produced)) {
              for (const art of ev.payload.artifacts_produced) {
                if (!state.stages[idx].artifacts.includes(art)) {
                  state.stages[idx].artifacts.push(art);
                  modified = true;
                }
              }
            }
            if (idx + 1 < STAGES.length && (state.currentStageIndex || 0) < idx + 1) {
              state.currentStageIndex = idx + 1;
              if (state.stages[idx + 1] && state.stages[idx + 1].status === 'PENDING') {
                state.stages[idx + 1].status = 'IN_PROGRESS';
                state.stages[idx + 1].startedAt = state.stages[idx + 1].startedAt || ev.timestamp;
              }
              modified = true;
            }
          }
          if (idx === 5 && ev.payload && ev.payload.source_tree_hash && state.verifiedSourceTreeHash !== ev.payload.source_tree_hash) {
            state.verifiedSourceTreeHash = ev.payload.source_tree_hash;
            modified = true;
          }
        }

        if (ev.type === 'STALE_VERIFICATION_DETECTED') {
          if (state.verifiedSourceTreeHash !== null) {
            state.verifiedSourceTreeHash = null;
            modified = true;
          }
          if (state.stages[5] && state.stages[5].status !== 'PENDING') {
            state.stages[5].status = 'PENDING';
            modified = true;
          }
          if ((state.currentStageIndex || 0) > 4) {
            state.currentStageIndex = 4;
            modified = true;
          }
        }

        if (ev.type === 'PLAN_RECORDED') {
          state.planDigest = ev.payload.planDigest;
          state.plannedTasks = ev.payload.plannedTasks;
        } else if (ev.type === 'CANDIDATE_REWORK_PENDING') {
          state.pendingCandidateRework = ev.payload.pending;
        } else if (ev.type === 'CANDIDATE_REWORK_VERIFIED' && state.pendingCandidateRework?.cycle === ev.payload.cycle) {
          delete state.pendingCandidateRework;
        } else if (ev.type === 'PRODUCTION_RELEASE_REFERENCE') {
          state.releaseReference = ev.payload.reference;
        }
      }

      if (replayedReworkCount > (state.reworkCount || 0)) {
        state.reworkCount = replayedReworkCount;
        modified = true;
      }
      if (replayedDeployReworkCount > (state.deploymentReworkCount || 0)) {
        state.deploymentReworkCount = replayedDeployReworkCount;
        modified = true;
      }
      if (replayedVerifyReworkCount > (state.verificationReworkCount || 0)) {
        state.verificationReworkCount = replayedVerifyReworkCount;
        modified = true;
      }

      // Replaying valid history need not itself create another recovery record.
      if (manifest) modified = !hadSnapshot || snapshot !== JSON.stringify(state);

      if (modified) {
        this.adapter.writeJsonAtomic(this.stateFile, state);
        this.renderActivePipelineMarkdown(state);
      }

      return { reconciled: modified, state };
    });
  }

  /**
   * Crash-recovery handler: reconciles mid-flight states after unexpected process exit
   */
  recoverInterrupted() {
    if (!fs.existsSync(this.stateFile)) {
      return { recovered: false, reason: 'No existing state snapshot found' };
    }

    const state = this.load();
    const interruptedStates = [
      PIPELINE_STATES.ANALYZING,
      PIPELINE_STATES.EXECUTING,
      PIPELINE_STATES.VERIFYING,
      PIPELINE_STATES.PACKAGING,
      PIPELINE_STATES.STAGING_DEPLOYMENT,
      PIPELINE_STATES.SMOKE_TESTING
    ];

    if (interruptedStates.includes(state.lifecycleState)) {
      const prior = state.lifecycleState;
      state.lifecycleState = PIPELINE_STATES.PAUSED;
      state.pausedFromState = prior;
      state.status = 'PAUSED';
      state.history.push({
        timestamp: new Date().toISOString(),
        event: 'CRASH_RECOVERY_PAUSED',
        recoveredFrom: prior
      });
      this.save(state);
      return { recovered: true, recoveredFrom: prior, state };
    }

    return { recovered: false, state };
  }

  _mapLegacyStatus(lifecycleState) {
    if (lifecycleState === PIPELINE_STATES.COMPLETED) return 'COMPLETED';
    if (lifecycleState === PIPELINE_STATES.BLOCKED || lifecycleState === PIPELINE_STATES.FAILED) return 'BLOCKED';
    if (lifecycleState === PIPELINE_STATES.CREATED) return 'INITIALIZED';
    if (lifecycleState === PIPELINE_STATES.PAUSED) return 'PAUSED';
    return 'IN_PROGRESS';
  }

  renderActivePipelineMarkdown(state) {
    const idx = Math.min(state.currentStageIndex || 0, STAGES.length - 1);
    let md = `# Active Development Pipeline: ${state.projectName}\n\n`;
    md += `> **Lifecycle State:** \`${state.lifecycleState}\`\n`;
    md += `> **Overall Pipeline Status:** \`${state.status}\`\n`;
    md += `> **Current Active Stage:** **Stage ${idx} (${STAGES[idx].name})**\n`;
    md += `> **Active Agent Persona:** \`${STAGES[idx].agent}\`\n`;
    md += `> **Last Updated:** ${state.updatedAt}\n\n`;

    md += `## Stage Lifecycle Progression\n\n`;
    md += `| Index | Stage Name | Assigned Agent | Status | Target Artifact |\n`;
    md += `|:-----:|:-----------|:---------------|:------:|:----------------|\n`;
    for (const s of state.stages) {
      const icon = s.status === 'COMPLETED' ? '✅ COMPLETED' :
                   s.status === 'IN_PROGRESS' ? '🔵 IN_PROGRESS' :
                   s.status === 'REWORK_REQUIRED' ? '🟠 REWORK' :
                   s.status === 'PAUSED' ? '⏸️ PAUSED' :
                   s.status === 'FAILED' || s.status === 'BLOCKED' ? '🔴 BLOCKED' : '⚪ PENDING';
      const target = STAGES[s.index].targetArtifact || 'N/A';
      md += `| ${s.index} | **${s.name}** | ${STAGES[s.index].agent} | ${icon} | \`${target}\` |\n`;
    }

    md += `\n## Visual Pipeline Progression (Mermaid)\n\n`;
    md += `\`\`\`mermaid\ngraph LR\n`;
    for (let i = 0; i < STAGES.length; i++) {
      const s = state.stages[i];
      const fill = s.status === 'COMPLETED' ? '#2ecc71' :
                   s.status === 'IN_PROGRESS' ? '#3498db' :
                   s.status === 'REWORK_REQUIRED' ? '#e67e22' :
                   s.status === 'FAILED' || s.status === 'BLOCKED' ? '#e74c3c' : '#bdc3c7';
      md += `    S${i}["Stage ${i}: ${s.name}"]\n`;
      md += `    style S${i} fill:${fill},stroke:#333,stroke-width:1px,color:#fff\n`;
      if (i > 0) {
        md += `    S${i - 1} --> S${i}\n`;
      }
    }
    md += `\`\`\`\n`;

    fs.writeFileSync(this.activePipelineMd, md, 'utf8');
  }
}

module.exports = {
  PIPELINE_STATES,
  PIPELINE_TRANSITIONS,
  PipelineRepository
};
