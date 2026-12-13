const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { MetricsCollector } = require('../engine/observability/metrics-collector');

test('unmetered IDE calls and dispatch attempts persist without fabricated token or dollar usage', t => {
  const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'asef-ide-metrics-'));
  t.after(() => fs.rmSync(projectDir, { recursive: true, force: true }));
  const metrics = new MetricsCollector(projectDir, { tokenBudget: 100, costBudgetUsd: 1 });

  assert.equal(metrics.recordUnmeteredAttempt({ stageIndex: 4, provider: 'ide-host', maxAttempts: 2 }), 1);
  metrics.recordUnmeteredExecution({ stageIndex: 4, provider: 'ide-host', durationMs: 1200 });

  // Recreate the collector to model an MCP/controller process restart.
  const restarted = new MetricsCollector(projectDir);
  assert.equal(restarted.getUnmeteredAttemptCount(), 1);
  assert.equal(restarted.recordUnmeteredAttempt({ stageIndex: 5, provider: 'ide-host', maxAttempts: 2 }), 2);
  assert.throws(() => restarted.recordUnmeteredAttempt({
    stageIndex: 5, provider: 'ide-host', maxAttempts: 2
  }), /durable run allowance is exhausted/);

  const state = MetricsCollector.readAuthority(projectDir);
  assert.equal(state.tokens.totalTokens, 0);
  assert.equal(state.estimatedCostUsd, 0);
  assert.equal(state.unmeteredExecutions.totalAttempts, 2);
  assert.equal(state.unmeteredExecutions.totalCalls, 1);
  assert.equal(state.unmeteredExecutions.byProvider['ide-host'].attempts, 2);
  assert.equal(state.unmeteredExecutions.byProvider['ide-host'].calls, 1);
  assert.equal(state.unmeteredExecutions.byStage.stage_4.totalDurationMs, 1200);
  assert.equal(state.unmeteredExecutions.byStage.stage_5.attempts, 2);
});
