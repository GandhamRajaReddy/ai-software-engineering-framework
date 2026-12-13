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
    this.tokenBudget = options.tokenBudget || 500000;
    this.costBudgetUsd = options.costBudgetUsd !== undefined ? options.costBudgetUsd : 10.0;
    this.lock = new FileLock(this.metricsFile + '.lock');
    this.data = this._loadOrInit();
  }

  _loadOrInit() {
    if (fs.existsSync(this.metricsFile)) {
      const data = JSON.parse(fs.readFileSync(this.metricsFile, 'utf8'));
      if (!Number.isFinite(data?.tokens?.totalTokens) || !Number.isFinite(data.estimatedCostUsd)) {
        throw new Error('Persisted budget counters are invalid.');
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

  reserveBudget({ estimatedTokens = 0, estimatedCostUsd = 0, taskId = null } = {}) {
    if (!Number.isSafeInteger(estimatedTokens) || estimatedTokens < 0 ||
        !Number.isFinite(estimatedCostUsd) || estimatedCostUsd < 0) throw new Error('Invalid budget reservation.');
    return this._update(() => {
      const curReservedTokens = this.data.reservedTokens || 0;
      const curReservedCost = this.data.reservedCostUsd || 0;
      const projectedTokens = this.data.tokens.totalTokens + curReservedTokens + estimatedTokens;
      const projectedCost = Number((this.data.estimatedCostUsd + curReservedCost + estimatedCostUsd).toFixed(6));

      if (this.tokenBudget > 0 && projectedTokens > this.tokenBudget) {
        return {
          allowed: false,
          reason: `BUDGET_EXCEEDED: Projected tokens (${projectedTokens}) exceed tokenBudget (${this.tokenBudget}).`
        };
      }
      if (this.costBudgetUsd > 0 && projectedCost > this.costBudgetUsd) {
        return {
          allowed: false,
          reason: `BUDGET_EXCEEDED: Projected cost ($${projectedCost}) exceeds costBudgetUsd ($${this.costBudgetUsd}).`
        };
      }

      const reservationId = randomUUID();
      if (!this.data.reservations) this.data.reservations = {};
      this.data.reservations[reservationId] = {
        taskId,
        estimatedTokens,
        estimatedCostUsd,
        createdAt: new Date().toISOString()
      };
      this.data.reservedTokens = curReservedTokens + estimatedTokens;
      this.data.reservedCostUsd = Number((curReservedCost + estimatedCostUsd).toFixed(6));
      return { allowed: true, reservationId };
    });
  }

  releaseReservation(reservationId, actual = null) {
    return this._update(() => {
      const reservations = this.data.reservations || {};
      const entry = reservations[reservationId];
      if (!entry) return false;
      this.data.reservedTokens = Math.max(0, (this.data.reservedTokens || 0) - entry.estimatedTokens);
      this.data.reservedCostUsd = Math.max(0, Number(((this.data.reservedCostUsd || 0) - entry.estimatedCostUsd).toFixed(6)));
      delete reservations[reservationId];
      if (actual) this._recordUsage(actual);
      return true;
    });
  }

  recordUsage(usage) {
    return this._update(() => this._recordUsage(usage));
  }

  _recordUsage({ stageIndex = null, provider = 'direct-llm', usage = {}, costUsd = 0, durationMs = 0 }) {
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
    const costExceeded = this.costBudgetUsd > 0 && effectiveCost > this.costBudgetUsd;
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
