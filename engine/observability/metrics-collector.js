/**
 * Metrics Collector & Token/Cost Budget Tracker
 * Tracks pipeline durations, task outcomes, retries, rework cycles, human interventions,
 * token usage, and USD cost with configurable hard budget caps.
 */

const fs = require('fs');
const path = require('path');
const { randomUUID } = require('node:crypto');
const { FileLock, atomicWriteFileSync } = require('../persistence/persistence-adapter');
const { ExecutionBudgetStore } = require('../persistence/execution-budget-store');

// Integer picodollars: round charges/reservations upward and limits downward.
// This avoids incrementally discarding sub-microdollar charges.
function costUnits(value, roundUp = true) {
  if (!Number.isFinite(value) || value < 0) throw new Error('Invalid cost amount.');
  const [coefficient, exponent = '0'] = String(value).toLowerCase().split('e');
  const [integer, fractional = ''] = coefficient.split('.');
  const digits = BigInt(integer + fractional);
  const shift = 12 + Number(exponent) - fractional.length;
  if (shift >= 0) return digits * (10n ** BigInt(shift));
  const divisor = 10n ** BigInt(-shift);
  return digits / divisor + (roundUp && digits % divisor ? 1n : 0n);
}
function costDollars(units) {
  const raw = String(units).padStart(13, '0');
  return Number(`${raw.slice(0, -12)}.${raw.slice(-12)}`);
}

class MetricsCollector {
  constructor(projectDir = process.cwd(), options = {}) {
    this.projectDir = path.resolve(projectDir);
    this.metricsFile = path.join(this.projectDir, '.asef', 'metrics.json');
    this.tokenBudget = options.tokenBudget ?? 500000;
    this.costBudgetUsd = options.costBudgetUsd !== undefined ? options.costBudgetUsd : 10.0;
    if (!Number.isSafeInteger(this.tokenBudget) || this.tokenBudget < 0 ||
        !Number.isFinite(this.costBudgetUsd) || this.costBudgetUsd < 0) throw new Error('Invalid token or cost budget.');
    this.lock = new FileLock(this.metricsFile + '.lock');
    this.executionBudget = new ExecutionBudgetStore(this.projectDir, {
      budgetCheckpoint: options.budgetCheckpoint, requireBudgetCheckpoint: options.requireBudgetCheckpoint
    });
    this.data = this.lock.withLock(() => {
      const data = this._loadOrInit();
      this.executionBudget.transact(state => { state.metrics ||= data; });
      atomicWriteFileSync(this.metricsFile, JSON.stringify(data, null, 2));
      return data;
    });
  }

  _loadOrInit() {
    const authority = this.executionBudget.read();
    if (authority.run) {
      this.tokenBudget = authority.run.policy.tokenBudget;
      this.costBudgetUsd = authority.run.policy.costBudgetUsd;
    }
    const data = authority.metrics;
    // Missing/torn projections are recoverable. A complete but invalid projection
    // signals corruption and is never accepted as a replacement authority.
    if (fs.existsSync(this.metricsFile)) {
      let projection;
      try { projection = JSON.parse(fs.readFileSync(this.metricsFile, 'utf8')); }
      catch (error) { if (!(error instanceof SyntaxError)) throw error; }
      if (projection) this._validatePersisted(projection);
    }
    if (data) return this._validatePersisted(data);
    return {
      startedAt: new Date().toISOString(), completedAt: null, totalDurationMs: 0,
      tasksSucceeded: 0, tasksFailed: 0, totalRetries: 0, reworkCycles: 0, humanInterventions: 0,
      tokens: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
      estimatedCostUsd: 0, costUnits: '0', reservedTokens: 0, reservedCostUsd: 0, reservedCostUnits: '0',
      reservations: {}, byStage: {}, byProvider: {},
      unmeteredExecutions: { totalAttempts: 0, totalCalls: 0, byProvider: {}, byStage: {} }
    };
  }

  _validatePersisted(data) {
      if (!Number.isSafeInteger(data?.tokens?.totalTokens) || data.tokens.totalTokens < 0 ||
          !Number.isFinite(data.estimatedCostUsd) || data.estimatedCostUsd < 0) {
        throw new Error('Persisted budget counters are invalid.');
      }
      let tokens = 0;
      let cost = 0;
      let reservedUnits = 0n;
      if (!/^\d+$/.test(data.costUnits || '') || !/^\d+$/.test(data.reservedCostUnits || '') ||
          data.estimatedCostUsd !== costDollars(BigInt(data.costUnits))) {
        throw new Error('Persisted budget cost units are invalid.');
      }
      for (const entry of Object.values(data.reservations || {})) {
        if (!Number.isSafeInteger(entry?.estimatedTokens) || entry.estimatedTokens < 0 ||
            !Number.isFinite(entry.estimatedCostUsd) || entry.estimatedCostUsd < 0) {
          throw new Error('Persisted budget reservation is invalid.');
        }
        tokens += entry.estimatedTokens;
        cost += entry.estimatedCostUsd;
        if (!/^\d+$/.test(entry.costUnits || '') || BigInt(entry.costUnits) !== costUnits(entry.estimatedCostUsd)) {
          throw new Error('Persisted budget reservation cost units are invalid.');
        }
        reservedUnits += BigInt(entry.costUnits);
      }
      const costRoundingTolerance = Math.max(1, Object.keys(data.reservations || {}).length) * 0.000001;
      if (BigInt(data.reservedCostUnits) !== reservedUnits || data.reservedCostUsd !== costDollars(reservedUnits) ||
          (data.reservedTokens ?? 0) !== tokens || !Number.isFinite(data.reservedCostUsd ?? 0) ||
          (data.reservedCostUsd ?? 0) < 0 || Math.abs((data.reservedCostUsd ?? 0) - cost) > costRoundingTolerance) {
        throw new Error('Persisted budget reservation totals do not match their entries.');
      }
      return data;
  }

  _update(change) {
    return this.lock.withLock(() => {
      this.data = this._loadOrInit();
      const result = change();
      this.executionBudget.transact(state => { state.metrics = this.data; });
      atomicWriteFileSync(this.metricsFile, JSON.stringify(this.data, null, 2));
      return result;
    });
  }

  reserveBudget({ estimatedTokens = 0, estimatedCostUsd = 0, taskId = null, invocation = null } = {}) {
    if (!Number.isSafeInteger(estimatedTokens) || estimatedTokens < 0 ||
        !Number.isFinite(estimatedCostUsd) || estimatedCostUsd < 0) throw new Error('Invalid budget reservation.');
    return this._update(() => {
      this.assertRunActive();
      const curReservedTokens = this.data.reservedTokens || 0;
      const curReservedCost = BigInt(this.data.reservedCostUnits || '0');
      const projectedTokens = this.data.tokens.totalTokens + curReservedTokens + estimatedTokens;
      const projectedCostUnits = BigInt(this.data.costUnits || '0') + curReservedCost + costUnits(estimatedCostUsd);
      const projectedCost = costDollars(projectedCostUnits);

      if (projectedTokens > this.tokenBudget) {
        return {
          allowed: false,
          reason: `BUDGET_EXCEEDED: Projected tokens (${projectedTokens}) exceed tokenBudget (${this.tokenBudget}).`
        };
      }
      if (projectedCostUnits > costUnits(this.costBudgetUsd, false)) {
        return {
          allowed: false,
          reason: `BUDGET_EXCEEDED: Projected cost ($${projectedCost}) exceeds costBudgetUsd ($${this.costBudgetUsd}).`
        };
      }

      const reservationId = randomUUID();
      if (!this.data.reservations) this.data.reservations = {};
      this.data.reservations[reservationId] = {
        taskId,
        ...(invocation ? { invocation, status: 'RESERVED' } : {}),
        estimatedTokens,
        estimatedCostUsd,
        costUnits: String(costUnits(estimatedCostUsd)),
        createdAt: new Date().toISOString()
      };
      this.data.reservedTokens = curReservedTokens + estimatedTokens;
      this.data.reservedCostUnits = String(curReservedCost + costUnits(estimatedCostUsd));
      this.data.reservedCostUsd = costDollars(BigInt(this.data.reservedCostUnits));
      return { allowed: true, reservationId };
    });
  }

  markDispatched(reservationId) {
    return this._update(() => {
      const entry = this.data.reservations?.[reservationId];
      if (entry?.status !== 'RESERVED') throw new Error('Invalid provider dispatch reservation.');
      entry.status = 'DISPATCHED';
      entry.dispatchedAt = new Date().toISOString();
    });
  }

  _finishReservation(reservationId, entry, status, actual = null, outcome = {}) {
    if (actual) this._validateUsage(actual);
    if (entry.invocation && status === 'SETTLED') {
      if (!['DISPATCHED', 'UNCERTAIN'].includes(entry.status)) throw new Error('An unsent invocation cannot be settled as dispatched.');
      if (typeof actual?.costUsd !== 'number' || !['promptTokens', 'completionTokens', 'totalTokens']
        .every(key => Number.isSafeInteger(actual?.usage?.[key]))) {
        throw new Error('Dispatched invocation settlement requires complete usage and explicit cost.');
      }
    }
    this.data.reservedTokens = Math.max(0, (this.data.reservedTokens || 0) - entry.estimatedTokens);
    this.data.reservedCostUnits = String(BigInt(this.data.reservedCostUnits) - BigInt(entry.costUnits));
    this.data.reservedCostUsd = costDollars(BigInt(this.data.reservedCostUnits));
    delete this.data.reservations[reservationId];
    if (entry.invocation || status === 'RECONCILED') {
      this.data.invocations ||= {};
      this.data.invocations[reservationId] = {
        ...entry, status, outcome, usage: actual?.usage || null,
        estimatedCostUsd: actual?.costUsd ?? entry.estimatedCostUsd,
        completedAt: new Date().toISOString()
      };
    }
    if (actual) this._recordUsage(actual);
  }

  releaseReservation(reservationId, actual = null, outcome = {}) {
    return this._update(() => {
      const entry = this.data.reservations?.[reservationId];
      if (!entry) return false;
      if (!actual && ['DISPATCHED', 'UNCERTAIN'].includes(entry.status)) {
        throw new Error('A dispatched or uncertain invocation requires usage reconciliation before release.');
      }
      this._finishReservation(reservationId, entry, actual ? 'SETTLED' : 'NOT_DISPATCHED', actual, outcome);
      return true;
    });
  }

  markUncertain(reservationId, outcome = {}) {
    return this._update(() => {
      const entry = this.data.reservations?.[reservationId];
      if (!entry || entry.status === 'UNCERTAIN') return false;
      if (entry.status === 'RESERVED') {
        this._finishReservation(reservationId, entry, 'NOT_DISPATCHED', null, outcome);
      } else {
        entry.status = 'UNCERTAIN';
        entry.outcome = outcome;
      }
      return true;
    });
  }

  recoverInvocations() {
    this._update(() => {
      for (const [id, entry] of Object.entries(this.data.reservations || {})) {
        if (entry.status === 'RESERVED') {
          this._finishReservation(id, entry, 'NOT_DISPATCHED', null, { reason: 'Controller interrupted before dispatch' });
        } else if (entry.status !== 'UNCERTAIN') {
          entry.status = 'UNCERTAIN';
          entry.outcome = { reason: 'Controller interrupted with unconfirmed provider usage' };
        }
      }
    });
  }

  reconcileInvocation(reservationId, totalTokens, estimatedCostUsd) {
    if (!Number.isSafeInteger(totalTokens) || totalTokens < 0 || !Number.isFinite(estimatedCostUsd) || estimatedCostUsd < 0) {
      throw new Error('Reconciliation requires a nonnegative token count and estimated USD cost.');
    }
    return this._update(() => {
      const entry = Object.hasOwn(this.data.reservations || {}, reservationId) ? this.data.reservations[reservationId] : null;
      if (entry?.status !== 'UNCERTAIN') return false;
      this._finishReservation(reservationId, entry, 'RECONCILED', {
        provider: entry.invocation?.provider || 'direct-llm', usage: { totalTokens }, costUsd: estimatedCostUsd
      }, { ...entry.outcome, usageSource: 'operator-confirmed' });
      return true;
    });
  }

  recordUsage(usage) {
    return this._update(() => this._recordUsage(usage));
  }

  /**
   * Atomically reserve one unmetered IDE-host dispatch in the durable execution-budget journal.
   * This counter survives MCP/controller restarts and must never be reset by resuming a run.
   */
  recordUnmeteredAttempt({ stageIndex = null, provider = 'ide-host', maxAttempts = null } = {}) {
    if (typeof provider !== 'string' || !provider ||
        (stageIndex !== null && !Number.isSafeInteger(stageIndex)) ||
        (maxAttempts !== null && (!Number.isSafeInteger(maxAttempts) || maxAttempts < 1))) {
      throw new Error('Invalid unmetered execution attempt.');
    }
    return this._update(() => {
      this.data.unmeteredExecutions ||= { totalAttempts: 0, totalCalls: 0, byProvider: {}, byStage: {} };
      const stats = this.data.unmeteredExecutions;
      stats.totalAttempts ||= 0;
      if (!Number.isSafeInteger(stats.totalAttempts) || stats.totalAttempts < 0) {
        throw new Error('Persisted unmetered execution attempt counter is invalid.');
      }
      if (maxAttempts !== null && stats.totalAttempts >= maxAttempts) {
        throw new Error(`IDE host invocation limit exceeded (${maxAttempts}); durable run allowance is exhausted.`);
      }
      stats.totalAttempts += 1;
      stats.byProvider[provider] ||= { attempts: 0, calls: 0, totalDurationMs: 0 };
      stats.byProvider[provider].attempts = (stats.byProvider[provider].attempts || 0) + 1;
      if (stageIndex !== null) {
        const key = `stage_${stageIndex}`;
        stats.byStage[key] ||= { attempts: 0, calls: 0, totalDurationMs: 0 };
        stats.byStage[key].attempts = (stats.byStage[key].attempts || 0) + 1;
      }
      return stats.totalAttempts;
    });
  }

  getUnmeteredAttemptCount() {
    const total = this._loadOrInit().unmeteredExecutions?.totalAttempts || 0;
    if (!Number.isSafeInteger(total) || total < 0) throw new Error('Persisted unmetered execution attempt counter is invalid.');
    return total;
  }

  /**
   * Record an IDE-host invocation without fabricating provider token or cost data.
   * Host billing is outside ASEF unless the host supplies authenticated telemetry.
   */
  recordUnmeteredExecution({ stageIndex = null, provider = 'ide-host', durationMs = 0 } = {}) {
    if (typeof provider !== 'string' || !provider || !Number.isFinite(durationMs) || durationMs < 0 ||
        (stageIndex !== null && !Number.isSafeInteger(stageIndex))) {
      throw new Error('Invalid unmetered execution record.');
    }
    return this._update(() => {
      this.data.unmeteredExecutions ||= { totalAttempts: 0, totalCalls: 0, byProvider: {}, byStage: {} };
      const stats = this.data.unmeteredExecutions;
      stats.totalAttempts ||= 0;
      stats.totalCalls += 1;
      stats.byProvider[provider] ||= { attempts: 0, calls: 0, totalDurationMs: 0 };
      stats.byProvider[provider].calls += 1;
      stats.byProvider[provider].totalDurationMs += durationMs;
      if (stageIndex !== null) {
        const key = `stage_${stageIndex}`;
        stats.byStage[key] ||= { attempts: 0, calls: 0, totalDurationMs: 0 };
        stats.byStage[key].calls += 1;
        stats.byStage[key].totalDurationMs += durationMs;
      }
    });
  }

  _recordUsage({ stageIndex = null, provider = 'direct-llm', usage = {}, costUsd = 0, durationMs = 0 }) {
    this._validateUsage({ usage, costUsd, durationMs });
    const prompt = usage.promptTokens || 0;
    const completion = usage.completionTokens || 0;
    const total = usage.totalTokens || (prompt + completion);

    this.data.tokens.promptTokens += prompt;
    this.data.tokens.completionTokens += completion;
    this.data.tokens.totalTokens += total;
    this.data.costUnits = String(BigInt(this.data.costUnits || '0') + costUnits(costUsd));
    this.data.estimatedCostUsd = costDollars(BigInt(this.data.costUnits));

    if (!this.data.byProvider[provider]) {
      this.data.byProvider[provider] = { calls: 0, totalTokens: 0, costUsd: 0, totalDurationMs: 0 };
    }
    this.data.byProvider[provider].calls += 1;
    this.data.byProvider[provider].totalTokens += total;
    this.data.byProvider[provider].costUsd = Number((this.data.byProvider[provider].costUsd + costUsd).toFixed(6));
    this.data.byProvider[provider].totalDurationMs += durationMs;

    if (stageIndex !== null && stageIndex !== undefined) {
      const k = `stage_${stageIndex}`;
      if (!this.data.byStage[k]) {
        this.data.byStage[k] = { calls: 0, totalTokens: 0, durationMs: 0 };
      }
      this.data.byStage[k].calls += 1;
      this.data.byStage[k].totalTokens += total;
      this.data.byStage[k].durationMs += durationMs;
    }

  }

  _validateUsage({ usage = {}, costUsd = 0, durationMs = 0 }) {
    for (const key of ['promptTokens', 'completionTokens', 'totalTokens']) {
      if (usage[key] !== undefined && (!Number.isSafeInteger(usage[key]) || usage[key] < 0)) {
        throw new Error('Provider usage must contain nonnegative integer token counts.');
      }
    }
    if (usage.totalTokens !== undefined && usage.totalTokens < (usage.promptTokens || 0) + (usage.completionTokens || 0)) {
      throw new Error('Provider usage total is smaller than its component token counts.');
    }
    if (!Number.isFinite(costUsd) || costUsd < 0 || !Number.isFinite(durationMs) || durationMs < 0) {
      throw new Error('Provider cost and duration must be finite and nonnegative.');
    }
  }

  recordTaskOutcome({ success, retries = 0 }) {
    this._update(() => {
      if (success) this.data.tasksSucceeded += 1;
      else this.data.tasksFailed += 1;
      this.data.totalRetries += retries;
    });
  }

  recordReworkCycle() {
    this._update(() => { this.data.reworkCycles += 1; });
  }

  recordHumanIntervention() {
    this._update(() => { this.data.humanInterventions += 1; });
  }

  checkBudget() {
    this.data = this._loadOrInit();
    this.assertRunActive();
    const effectiveTokens = this.data.tokens.totalTokens + (this.data.reservedTokens || 0);
    const effectiveCost = BigInt(this.data.costUnits || '0') + BigInt(this.data.reservedCostUnits || '0');
    const tokenExceeded = effectiveTokens > this.tokenBudget;
    const costExceeded = effectiveCost > costUnits(this.costBudgetUsd, false);
    return {
      withinBudget: !tokenExceeded && !costExceeded,
      tokenExceeded,
      costExceeded,
      tokensUsed: this.data.tokens.totalTokens,
      reservedTokens: this.data.reservedTokens || 0,
      tokenBudget: this.tokenBudget,
      costUsd: this.data.estimatedCostUsd,
      reservedCostUsd: this.data.reservedCostUsd || 0,
      costBudgetUsd: this.costBudgetUsd
    };
  }

  finalize() {
    return this._update(() => {
      this.data.completedAt = new Date().toISOString();
      this.data.totalDurationMs = Math.max(0, Date.now() - Date.parse(this.data.startedAt));
      return this.data;
    });
  }

  admitRun(policy) { return this.executionBudget.admitRun(policy); }
  assertRunActive() { return this.executionBudget.assertRunActive(); }
  assertRunDeadline() { return this.executionBudget.assertRunDeadline(); }
  claimRework(kind, cycle) {
    return this.lock.withLock(() => {
      const result = this.executionBudget.claimRework(kind, cycle);
      this.data = this._loadOrInit();
      atomicWriteFileSync(this.metricsFile, JSON.stringify(this.data, null, 2));
      return result;
    });
  }
  reworkCount(kind) { return this.executionBudget.read().rework[kind] || 0; }
  claimStageAttempt(stageKey, epoch = null) {
    const authority = this.executionBudget.read();
    if (!authority.run) return null; // Standalone fixtures have no admitted workflow.
    return this.executionBudget.claimAttempt(`stage:${stageKey}`,
      epoch ?? `${authority.rework.deployment}:${authority.rework.verification}`,
      authority.run.policy.taskRetries + 1);
  }
  static readAuthority(projectDir, options = {}) {
    const data = new ExecutionBudgetStore(projectDir, { ...options, mustExist: true }).read().metrics;
    if (!data) throw new Error('Execution budget metrics authority is missing.');
    return MetricsCollector.prototype._validatePersisted(data);
  }
}

module.exports = {
  MetricsCollector
};
