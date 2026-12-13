/**
 * Metrics Collector & Token/Cost Budget Tracker
 * Tracks pipeline durations, task outcomes, retries, rework cycles, human interventions,
 * token usage, and USD cost with configurable hard budget caps.
 */

const fs = require('fs');
const path = require('path');
const { randomUUID } = require('node:crypto');
const { FileLock, atomicWriteFileSync } = require('../persistence/persistence-adapter');

class MetricsCollector {
  constructor(projectDir = process.cwd(), options = {}) {
    this.projectDir = path.resolve(projectDir);
    this.metricsFile = path.join(this.projectDir, '.asef', 'metrics.json');
    this.tokenBudget = options.tokenBudget ?? 500000;
    this.costBudgetUsd = options.costBudgetUsd !== undefined ? options.costBudgetUsd : 10.0;
    if (!Number.isSafeInteger(this.tokenBudget) || this.tokenBudget < 0 ||
        !Number.isFinite(this.costBudgetUsd) || this.costBudgetUsd < 0) throw new Error('Invalid token or cost budget.');
    this.lock = new FileLock(this.metricsFile + '.lock');
    this.data = this._loadOrInit();
  }

  _loadOrInit() {
    if (fs.existsSync(this.metricsFile)) {
      const data = JSON.parse(fs.readFileSync(this.metricsFile, 'utf8'));
      if (!Number.isSafeInteger(data?.tokens?.totalTokens) || data.tokens.totalTokens < 0 ||
          !Number.isFinite(data.estimatedCostUsd) || data.estimatedCostUsd < 0) {
        throw new Error('Persisted budget counters are invalid.');
      }
      let tokens = 0;
      let cost = 0;
      for (const entry of Object.values(data.reservations || {})) {
        if (!Number.isSafeInteger(entry?.estimatedTokens) || entry.estimatedTokens < 0 ||
            !Number.isFinite(entry.estimatedCostUsd) || entry.estimatedCostUsd < 0) {
          throw new Error('Persisted budget reservation is invalid.');
        }
        tokens += entry.estimatedTokens;
        cost += entry.estimatedCostUsd;
      }
      const costRoundingTolerance = Math.max(1, Object.keys(data.reservations || {}).length) * 0.000001;
      if ((data.reservedTokens ?? 0) !== tokens || !Number.isFinite(data.reservedCostUsd ?? 0) ||
          (data.reservedCostUsd ?? 0) < 0 || Math.abs((data.reservedCostUsd ?? 0) - cost) > costRoundingTolerance) {
        throw new Error('Persisted budget reservation totals do not match their entries.');
      }
      return data;
    }
    return {
      startedAt: new Date().toISOString(),
      completedAt: null,
      totalDurationMs: 0,
      tasksSucceeded: 0,
      tasksFailed: 0,
      totalRetries: 0,
      reworkCycles: 0,
      humanInterventions: 0,
      tokens: {
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0
      },
      estimatedCostUsd: 0,
      reservedTokens: 0,
      reservedCostUsd: 0,
      reservations: {},
      byStage: {},
      byProvider: {}
    };
  }

  _update(change) {
    return this.lock.withLock(() => {
      if (fs.existsSync(this.metricsFile)) this.data = this._loadOrInit();
      const result = change();
      atomicWriteFileSync(this.metricsFile, JSON.stringify(this.data, null, 2));
      return result;
    });
  }

  reserveBudget({ estimatedTokens = 0, estimatedCostUsd = 0, taskId = null, invocation = null } = {}) {
    if (!Number.isSafeInteger(estimatedTokens) || estimatedTokens < 0 ||
        !Number.isFinite(estimatedCostUsd) || estimatedCostUsd < 0) throw new Error('Invalid budget reservation.');
    return this._update(() => {
      const curReservedTokens = this.data.reservedTokens || 0;
      const curReservedCost = this.data.reservedCostUsd || 0;
      const projectedTokens = this.data.tokens.totalTokens + curReservedTokens + estimatedTokens;
      const projectedCost = Number((this.data.estimatedCostUsd + curReservedCost + estimatedCostUsd).toFixed(6));

      if (projectedTokens > this.tokenBudget) {
        return {
          allowed: false,
          reason: `BUDGET_EXCEEDED: Projected tokens (${projectedTokens}) exceed tokenBudget (${this.tokenBudget}).`
        };
      }
      if (projectedCost > this.costBudgetUsd || (this.costBudgetUsd === 0 && estimatedCostUsd > 0)) {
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
        createdAt: new Date().toISOString()
      };
      this.data.reservedTokens = curReservedTokens + estimatedTokens;
      this.data.reservedCostUsd = Number((curReservedCost + estimatedCostUsd).toFixed(6));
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
    this.data.reservedCostUsd = Math.max(0, Number(((this.data.reservedCostUsd || 0) - entry.estimatedCostUsd).toFixed(6)));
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
    if (!fs.existsSync(this.metricsFile)) return;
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

  _recordUsage({ stageIndex = null, provider = 'direct-llm', usage = {}, costUsd = 0, durationMs = 0 }) {
    this._validateUsage({ usage, costUsd, durationMs });
    const prompt = usage.promptTokens || 0;
    const completion = usage.completionTokens || 0;
    const total = usage.totalTokens || (prompt + completion);

    this.data.tokens.promptTokens += prompt;
    this.data.tokens.completionTokens += completion;
    this.data.tokens.totalTokens += total;
    this.data.estimatedCostUsd = Number((this.data.estimatedCostUsd + costUsd).toFixed(6));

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
    if (fs.existsSync(this.metricsFile)) this.data = this._loadOrInit();
    const effectiveTokens = this.data.tokens.totalTokens + (this.data.reservedTokens || 0);
    const effectiveCost = Number((this.data.estimatedCostUsd + (this.data.reservedCostUsd || 0)).toFixed(6));
    const tokenExceeded = effectiveTokens > this.tokenBudget;
    const costExceeded = effectiveCost > this.costBudgetUsd;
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
}

module.exports = {
  MetricsCollector
};
