/**
 * Metrics Collector & Token/Cost Budget Tracker
 * Tracks pipeline durations, task outcomes, retries, rework cycles, human interventions,
 * token usage, and USD cost with configurable hard budget caps.
 */

const fs = require('fs');
const path = require('path');

class MetricsCollector {
  constructor(projectDir = process.cwd(), options = {}) {
    this.projectDir = path.resolve(projectDir);
    this.metricsFile = path.join(this.projectDir, '.asef', 'metrics.json');
    this.tokenBudget = options.tokenBudget || 500000;
    this.costBudgetUsd = options.costBudgetUsd !== undefined ? options.costBudgetUsd : 10.0;
    this.data = this._loadOrInit();
  }

  _loadOrInit() {
    if (fs.existsSync(this.metricsFile)) {
      try {
        return JSON.parse(fs.readFileSync(this.metricsFile, 'utf8'));
      } catch (e) {
        // Re-initialize on corrupt metrics
      }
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

  save() {
    fs.mkdirSync(path.dirname(this.metricsFile), { recursive: true });
    const tmp = `${this.metricsFile}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}`;
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), 'utf8');
    fs.renameSync(tmp, this.metricsFile);
  }

  reserveBudget({ estimatedTokens = 0, estimatedCostUsd = 0, taskId = null } = {}) {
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

    const reservationId = `res-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    if (!this.data.reservations) this.data.reservations = {};
    this.data.reservations[reservationId] = {
      taskId,
      estimatedTokens,
      estimatedCostUsd,
      createdAt: new Date().toISOString()
    };
    this.data.reservedTokens = curReservedTokens + estimatedTokens;
    this.data.reservedCostUsd = Number((curReservedCost + estimatedCostUsd).toFixed(6));
    this.save();
    return { allowed: true, reservationId };
  }

  releaseReservation(reservationId, actual = null) {
    const map = this.data.reservations || {};
    const entry = map[reservationId];
    if (entry) {
      this.data.reservedTokens = Math.max(0, (this.data.reservedTokens || 0) - (entry.estimatedTokens || 0));
      this.data.reservedCostUsd = Math.max(0, Number(((this.data.reservedCostUsd || 0) - (entry.estimatedCostUsd || 0)).toFixed(6)));
      delete map[reservationId];
    }
    if (actual) {
      this.recordUsage(actual);
    } else if (entry) {
      this.save();
    }
  }

  recordUsage({ stageIndex = null, provider = 'direct-llm', usage = {}, costUsd = 0, durationMs = 0 }) {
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

    this.save();
  }

  recordTaskOutcome({ success, retries = 0 }) {
    if (success) this.data.tasksSucceeded += 1;
    else this.data.tasksFailed += 1;
    this.data.totalRetries += retries;
    this.save();
  }

  recordReworkCycle() {
    this.data.reworkCycles += 1;
    this.save();
  }

  recordHumanIntervention() {
    this.data.humanInterventions += 1;
    this.save();
  }

  checkBudget() {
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
    this.data.completedAt = new Date().toISOString();
    this.data.totalDurationMs = Math.max(0, Date.now() - Date.parse(this.data.startedAt));
    this.save();
    return this.data;
  }
}

module.exports = {
  MetricsCollector
};
