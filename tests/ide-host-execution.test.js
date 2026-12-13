const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { IdeHostExecutionBridge } = require('../cli/ide-host-bridge');
const { ExecutionCoordinator } = require('../engine/orchestrator/execution-coordinator');
const { AutonomousOrchestrator } = require('../engine/orchestrator/pipeline-manager');
const { LifecycleController } = require('../engine/orchestrator/lifecycle-controller');

function makeWorkspace(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'asef-ide-execution-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('IDE-host backend dispatches through the IDE session without a direct provider request or fabricated USD cost', async t => {
  const projectDir = makeWorkspace(t);
  const lifecycle = new LifecycleController(projectDir);
  const bridge = new IdeHostExecutionBridge({ host: 'antigravity', timeoutMs: 5000 });
  t.after(() => bridge.close());

  const coordinator = new ExecutionCoordinator(projectDir, lifecycle, {
    backend: 'ide-host',
    trustedFixture: false,
    allowMockFallback: false,
    executorFn: payload => bridge.dispatch(payload),
    tokenBudget: 100000,
    costBudgetUsd: 0,
    maxConcurrentPerProvider: 1
  });
  coordinator.metrics.admitRun({
    taskRetries: 1, maxReworkCycles: 1, tokenBudget: 100000, costBudgetUsd: 0, wallClockMs: 60000
  });

  const directDispatch = t.mock.method(coordinator.providerManager, 'execute', async () => {
    assert.fail('IDE-host mode must not call ProviderExecutionManager or require a direct API key.');
  });
  const pending = coordinator._dispatchAgentCall({
    stage: { index: 1, id: '01_REQUIREMENTS', name: 'Requirements', agent: 'requirements_analyst' },
    agentId: 'requirements_analyst',
    prompt: 'Create a complete requirements contract for a static website.',
    abortController: new AbortController()
  });

  const assignment = await bridge.nextAssignment(1000);
  assert.equal(assignment.status, 'assignment');
  assert.equal(assignment.assignment.host, 'antigravity');
  assert.match(assignment.assignment.prompt, /requirements contract/);
  bridge.submitResult(assignment.assignment.assignmentId, 'filepath:01_requirements_spec.md\n# Requirements\nREQ-001: A user can browse the service.');
  const response = await pending;

  assert.equal(response.provider, 'ide-host');
  assert.equal(response.accountingSupported, false);
  assert.equal(response.usageSource, 'host-unreported');
  assert.equal(directDispatch.mock.callCount(), 0);
  assert.ok(coordinator.metrics.data.tokens.totalTokens > 0);
  assert.equal(coordinator.metrics.data.estimatedCostUsd, 0);
  assert.equal(coordinator.metrics.data.byProvider['ide-host'].costAccounting, 'UNAVAILABLE_HOST_MANAGED_BILLING');

  const trace = JSON.parse(fs.readFileSync(coordinator.llmTraceFile, 'utf8').trim());
  assert.equal(trace.backendRequested, 'ide-host');
  assert.equal(trace.usageSource, 'host-estimated');
  assert.equal(trace.accountingSupported, false);
  assert.equal(trace.billingSource, 'HOST_MANAGED_NOT_EXPOSED');
  assert.equal(trace.costUsd, null);
});

test('IDE-host execution kind is persisted distinctly from generic injected test executors', t => {
  const projectDir = makeWorkspace(t);
  const orchestrator = new AutonomousOrchestrator(projectDir, {});
  assert.equal(orchestrator._executionKind({ isFixture: false }, {
    backend: 'ide-host', executorFn: async () => ({ content: 'response' })
  }), 'ide-host');
  assert.equal(orchestrator._executionKind({ isFixture: false }, {
    backend: 'direct-llm', executorFn: async () => ({ content: 'response' })
  }), 'injected');
});

test('IDE-host backend is rejected by admission before production authority is constructed', async t => {
  const projectDir = makeWorkspace(t);
  const orchestrator = new AutonomousOrchestrator(projectDir);
  const state = orchestrator.lifecycle.initializePipeline({
    projectId: 'ide-host-production-boundary',
    projectName: 'ide-host-production-boundary',
    problemStatement: 'Build a website.',
    deploymentTarget: 'production'
  });
  const admitted = await orchestrator._admit(state, {
    backend: 'ide-host',
    trustedFixture: false,
    deploymentTarget: 'production',
    executorFn: async () => ({ content: 'must-not-run' })
  });
  assert.equal(admitted.success, false);
  assert.match(admitted.error, /cannot authorize a production release/i);
  assert.equal(admitted.coordinator, undefined);
});
