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
      byStage: {},
      byProvider: {}
    };
  }

  save() {
    fs.mkdirSync(path.dirname(this.metricsFile), { recursive: true });
    const tmp = `${this.metricsFile}.tmp.${process.pid}.${Date.now()}`;
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), 'utf8');
    fs.renameSync(tmp, this.metricsFile);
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
    const tokenExceeded = this.data.tokens.totalTokens > this.tokenBudget;
    const costExceeded = this.costBudgetUsd > 0 && this.data.estimatedCostUsd > this.costBudgetUsd;
    return {
      withinBudget: !tokenExceeded && !costExceeded,
      tokenExceeded,
      costExceeded,
      tokensUsed: this.data.tokens.totalTokens,
      tokenBudget: this.tokenBudget,
      costUsd: this.data.estimatedCostUsd,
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
