const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { promisify } = require('node:util');
const { LifecycleController } = require('../engine/orchestrator/lifecycle-controller');
const { AutonomousOrchestrator } = require('../engine/orchestrator/pipeline-manager');
const { ContextBuilder } = require('../engine/planning/context-builder');
const { HealthChecker } = require('../engine/deployment/health-checker');

function workspace(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'asef-durability-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('snapshot loss restores immutable run intent and policies', t => {
  const dir = workspace(t);
  const lifecycle = new LifecycleController(dir);
  lifecycle.initializePipeline({
    projectId: 'translation', projectName: 'Translation API', problemStatement: 'Support Spanish and French.',
    proposedStack: 'mern', verificationMode: 'standard', runPolicy: { tokenBudget: 32000, maxReworkCycles: 0 }
  });
  const tasks = [{ task_id: 'TASK-001', target_files: ['server.js'], acceptance_ids: ['AC-LANGUAGES'] }];
  lifecycle.recordPlan('plan-digest', tasks);
  fs.unlinkSync(lifecycle.pipelineRepo.stateFile);
  const { state } = new LifecycleController(dir).recoverIfInterrupted();
  assert.equal(state.problemStatement, 'Support Spanish and French.');
  assert.equal(state.projectName, 'Translation API');
  assert.equal(state.proposedStack, 'mern');
  assert.equal(state.verificationMode, 'standard');
  assert.deepEqual(state.runPolicy, { tokenBudget: 32000, maxReworkCycles: 0 });
  assert.deepEqual(state.plannedTasks, tasks);
  assert.equal(state.planDigest, 'plan-digest');
});

test('recovery and append refuse a modified complete journal record', t => {
  const lifecycle = new LifecycleController(workspace(t), { hmacKey: 'test-key' });
  lifecycle.initializePipeline({ projectId: 'original' });
  const journal = lifecycle.eventStore.eventsFile;
  fs.writeFileSync(journal, fs.readFileSync(journal, 'utf8').replace('"original"', '"altered"'));
  assert.throws(() => lifecycle.recoverIfInterrupted(), /digest mismatch/);
  assert.throws(() => lifecycle.eventStore.append({ type: 'FOLLOW_UP' }), /digest mismatch/);
});

test('recovery checks signed journal identity and rejects missing interior records', t => {
  const dir = workspace(t);
  const lifecycle = new LifecycleController(dir, { hmacKey: 'test-origin-key' });
  lifecycle.initializePipeline({ projectId: 'signed', problemStatement: 'Build a Node service' });
  lifecycle.eventStore.append({ type: 'NOTE' });
  lifecycle.eventStore.append({ type: 'NOTE' });
  assert.throws(() => new LifecycleController(dir, { hmacKey: 'test-wrong-key' }).recoverIfInterrupted(), /HMAC signature verification failed/);
  const journal = lifecycle.eventStore.eventsFile;
  const [first, , last] = fs.readFileSync(journal, 'utf8').trim().split('\n');
  fs.writeFileSync(journal, [first, last, ''].join('\n'));
  assert.throws(() => lifecycle.recoverIfInterrupted(), /sequence discontinuity/i);
});

test('a CLI pause aborts outstanding dispatch and acknowledges only after it settles', { timeout: 10000 }, async t => {
  const dir = workspace(t);
  let onStart;
  const entered = new Promise(resolve => { onStart = resolve; });
  let onAbort;
  const aborted = new Promise(resolve => { onAbort = resolve; });
  let finish;
  const held = new Promise(resolve => { finish = resolve; });
  const orchestrator = new AutonomousOrchestrator(dir, {
    backend: 'mock',
    executorFn: async ({ abortSignal }) => {
      abortSignal?.addEventListener('abort', onAbort, { once: true });
      onStart();
      await held;
      return { isMock: true, content: 'OK' };
    }
  });
  const run = orchestrator.run({ problemStatement: 'Build a greeting API', deploymentTarget: 'none' });
  try {
    await entered;
    const cli = path.resolve(__dirname, '../bin/asef.js');
    const { stdout } = await promisify(execFile)(process.execPath, [cli, 'pipeline', 'pause', '--dir', dir]);
    assert.match(stdout, /Pause requested/i);
    await aborted;
    await assert.rejects(new AutonomousOrchestrator(dir).resume(), /already running/);
  } finally {
    finish();
    await run;
  }
  assert.equal((await run).lifecycleState, 'PAUSED');
  assert.equal(new AutonomousOrchestrator(dir).getStatus().currentStageIndex, 1);
  assert.equal(fs.existsSync(path.join(dir, '01_requirements_spec.md')), false);
});

test('ordinary requirements at the end of the problem remain visible or the run is rejected', t => {
  const builder = new ContextBuilder(workspace(t));
  const tail = 'Support Spanish and French greetings.';
  assert.match(builder.buildPrompt({ problemStatement: 'a'.repeat(1900) + tail }), /Support Spanish and French greetings/);
  assert.throws(() => builder.buildPrompt({ problemStatement: 'a'.repeat(50000) + tail }), /prompt budget/i);
});

test('HTTP request deadline counts time even when response bytes keep arriving', async t => {
  const server = http.createServer((_req, res) => {
    const timer = setInterval(() => res.write('x'), 10);
    const finish = setTimeout(() => res.end('done'), 250);
    res.once('close', () => { clearInterval(timer); clearTimeout(finish); });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  await assert.rejects(HealthChecker.requestOnce(`http://127.0.0.1:${server.address().port}`, { timeoutMs: 50 }), /timeout/i);
});

test('interrupted reservations distinguish unsent work and unknown usage', t => {
  const { MetricsCollector } = require('../engine/observability/metrics-collector');
  const dir = workspace(t);
  const metrics = new MetricsCollector(dir, { tokenBudget: 100 });
  const invocation = { provider: 'openai', model: 'fixed', pricingVersion: 'test' };
  const first = metrics.reserveBudget({ estimatedTokens: 60, invocation }).reservationId;
  const second = metrics.reserveBudget({ estimatedTokens: 40, invocation }).reservationId;
  metrics.markDispatched(first);

  const restored = new MetricsCollector(dir, { tokenBudget: 100 });
  restored.recoverInvocations();
  assert.equal(restored.data.invocations[second].status, 'NOT_DISPATCHED');
  assert.equal(restored.data.reservations[first].status, 'UNCERTAIN');
  assert.equal(restored.checkBudget().reservedTokens, 60);
  assert.equal(restored.reserveBudget({ estimatedTokens: 41 }).allowed, false);
  assert.equal(restored.reconcileInvocation(first, 20, 0.001), true);
  assert.equal(restored.reconcileInvocation(first, 20, 0.001), false);
  assert.equal(restored.checkBudget().tokensUsed, 20);
  assert.equal(restored.checkBudget().reservedTokens, 0);
});

test('pinned dispatch preserves response identity and refuses missing credentials or incomplete output', async t => {
  const { ExecutionCoordinator } = require('../engine/orchestrator/execution-coordinator');
  const { UnifiedLLMClient } = require('../resources/free_llm_apis/unified_llm_client');
  const dir = workspace(t);
  const prior = process.env.OPENAI_API_KEY;
  const priorGemini = process.env.GEMINI_API_KEY;
  process.env.OPENAI_API_KEY = 'fixture-only';
  delete process.env.GEMINI_API_KEY;
  t.after(() => {
    if (prior === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = prior;
    if (priorGemini === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = priorGemini;
  });
  const fetch = t.mock.method(global, 'fetch', async url => {
    assert.equal(new URL(url).hostname, 'api.openai.com');
    return new Response(JSON.stringify({
      id: 'completion-fixture', model: 'model-fixture',
      choices: [{ message: { content: 'Partial' }, finish_reason: 'length' }],
      usage: { prompt_tokens: 8, completion_tokens: 4, total_tokens: 12 }
    }), { headers: { 'x-request-id': 'request-fixture' } });
  });
  await assert.rejects(new UnifiedLLMClient().complete([], { provider: 'gemini', strictProvider: true }), /lacks configured credentials/);
  assert.equal(fetch.mock.callCount(), 0);
  const lifecycle = new LifecycleController(dir);
  const coordinator = new ExecutionCoordinator(dir, lifecycle);
  coordinator.providerPolicy = { provider: 'openai', model: 'model-fixture',
    pricing: { version: 'fixture-v1', inputUsdPerMillion: 5, outputUsdPerMillion: 15 } };
  await assert.rejects(coordinator._dispatchAgentCall({
    stage: { index: 1, agent: 'Requirements Analyst' }, agentId: 'requirements_analyst', prompt: 'Design a greeting.'
  }), /response failed pinned/);
  assert.equal(fetch.mock.callCount(), 1);
  const attempt = Object.values(coordinator.metrics.data.invocations)[0];
  assert.equal(attempt.status, 'SETTLED');
  assert.equal(attempt.outcome.requestId, 'request-fixture');
  assert.equal(attempt.outcome.completionId, 'completion-fixture');
  assert.equal(attempt.outcome.finishReason, 'length');
  assert.equal(attempt.usage.totalTokens, 12);
  assert.equal(attempt.estimatedCostUsd, 0.0001);
});

test('mandatory readiness requires affirmative results and every requested feature', async t => {
  let body;
  const server = http.createServer((req, res) => {
    res.end(req.url === '/healthz' ? '{"service":"expected"}' : body);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const check = options => HealthChecker.verifyMandatoryProbes(
    `http://127.0.0.1:${server.address().port}`, options);
  for (body of ['<html>SPA</html>', 'null', '{}', '{"ready":"true"}', '{"status":"down"}',
    '{"ready":true,"status":"degraded","features":{"crop":false}}', '{"ready":false,"status":"ok"}']) {
    assert.equal((await check()).passed, false, body);
  }
  body = '{"status":"ready","features":{"store":true,"crop":false}}';
  assert.equal((await check({ requiredFeatures: ['store'] })).passed, true);
  for (const feature of ['crop', 'absent', 'constructor']) {
    assert.equal((await check({ requiredFeatures: [feature] })).passed, false);
  }
  body = '{"ready":true,"features":{"crop":"true"}}';
  assert.equal((await check({ requiredFeatures: ['crop'], requireReady: false })).passed, false);
  body = JSON.stringify({ ready: true, detail: 'x'.repeat(350), service: 'actual' });
  assert.equal((await check({ expectedService: 'expected' })).passed, false);
  assert.equal((await check({ expectedService: 'actual' })).passed, true);
});

test('feature requirements reach local deployment and block unsupported release paths', async t => {
  const { ExecutionCoordinator } = require('../engine/orchestrator/execution-coordinator');
  const { DeploymentManager } = require('../engine/deployment/deployment-manager');
  const projectDir = workspace(t);
  fs.writeFileSync(path.join(projectDir, 'index.html'), 'Static');
  const manager = new DeploymentManager(projectDir, { localOnly: true });
  const calls = [];
  const coordinator = {
    projectDir, isFixture: true, options: {}, _guardPreFlight() {},
    lifecycle: { getState: () => ({ projectId: 'sample' }), transition() {} },
    approvalManager: { checkOrRequestApproval: async () => ({ approved: true }) },
    deploymentManager: { async deployAndVerify(options) {
      calls.push(options);
      return manager.deployAndVerify(options);
    } }
  };
  const invoke = options => ExecutionCoordinator.prototype.runPackagingDeploymentAndRelease.call(
    coordinator, 'Feature check', {}, { canReworkDeployment: true, requiredFeatures: ['crop'], ...options });
  const result = await invoke({ deploymentTarget: 'local' });
  assert.deepEqual(calls[0].requiredFeatures, ['crop']);
  assert.equal(result.success, false);
  assert.match(result.reason, /required features/i);
  for (const options of [{ dryRun: true }, { target: 'none' }]) {
    const dry = await manager.deployAndVerify({ projectId: 'sample', target: 'local', requiredFeatures: ['crop'], ...options });
    assert.equal(dry.success, false);
  }
  coordinator.isFixture = false;
  const unsupported = await invoke({ deploymentTarget: 'production' });
  assert.equal(unsupported.success, false);
  assert.match(unsupported.reason, /required features/i);
  assert.equal(calls.length, 1);
});
