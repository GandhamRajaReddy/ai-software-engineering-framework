const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { test } = require('node:test');
const { ExecutionCoordinator } = require('../engine/orchestrator/execution-coordinator');
const { LifecycleController } = require('../engine/orchestrator/lifecycle-controller');
const { UnifiedLLMClient } = require('../resources/free_llm_apis/unified_llm_client');

const policy = { provider: 'openai', model: 'fixture-model', pricing: {
  version: 'fixture-v1', provider: 'openai', model: 'fixture-model', inputUsdPerMillion: 1, outputUsdPerMillion: 1
} };

function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'asef-dispatch-boundary-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const savedKey = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = 'fixture-only';
  t.after(() => {
    if (savedKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = savedKey;
  });
  const coordinator = new ExecutionCoordinator(dir, new LifecycleController(dir), {
    backend: 'direct-llm', trustedFixture: false, allowMockFallback: false
  });
  coordinator.providerPolicy = policy;
  return coordinator;
}

const dispatch = (coordinator, extra = {}) => coordinator._dispatchAgentCall({
  stage: { index: 2, agent: 'architect' }, agentId: 'architect', prompt: 'Build a greeting API.', ...extra
});

test('local provider admission failures retain attempt history without reserving unsent usage', async t => {
  for (const cause of ['rate-limit', 'health']) {
    const coordinator = setup(t);
    if (cause === 'rate-limit') {
      t.mock.method(coordinator.providerManager.providerManager, 'getTokenBucket', () => ({ tryConsume: () => false }));
    } else {
      t.mock.method(coordinator.providerManager.providerManager, 'checkProviderHealth', async () => ({ healthy: false }));
    }
    const fetch = t.mock.method(global, 'fetch', async () => assert.fail('Admission failure must not send a request'));
    await assert.rejects(dispatch(coordinator), /rate limit|health check/);
    assert.equal(fetch.mock.callCount(), 0);
    assert.deepEqual(coordinator.metrics.data.reservations, {});
    const invocations = Object.values(coordinator.metrics.data.invocations);
    assert.equal(invocations.length, 1);
    assert.equal(invocations[0].status, 'NOT_DISPATCHED');
    assert.equal(coordinator.metrics.checkBudget().reservedTokens, 0);
    const trace = JSON.parse(fs.readFileSync(coordinator.llmTraceFile, 'utf8').trim());
    assert.equal(trace.success, false);
    assert.ok(trace.invocationId);
    fetch.mock.restore();
  }
});

test('transport starts only after durable dispatch and ambiguous failures retain their allowance', async t => {
  const coordinator = setup(t);
  t.mock.method(global, 'fetch', async () => {
    const entry = Object.values(coordinator.metrics.data.reservations)[0];
    assert.equal(entry.status, 'DISPATCHED');
    throw new Error('Fixture connection lost after request submission');
  });
  await assert.rejects(dispatch(coordinator), /request failed/);
  const reservation = Object.values(coordinator.metrics.data.reservations)[0];
  assert.equal(reservation.status, 'UNCERTAIN');
  assert.ok(coordinator.metrics.checkBudget().reservedTokens > 0);
});

test('lease ownership is rechecked after waiting for the provider slot and before any request', async t => {
  const coordinator = setup(t);
  coordinator.maxConcurrentPerProvider = 1;
  await coordinator._acquireProviderSlot('openai');
  let owned = true;
  const pending = dispatch(coordinator, { leaseGuard: () => {
    if (!owned) throw new Error('Fixture worker lost its fenced lease');
  } });
  owned = false;
  const fetch = t.mock.method(global, 'fetch', async () => assert.fail('A stale worker must never dispatch'));
  coordinator._releaseProviderSlot('openai');
  await assert.rejects(pending, /lost its fenced lease/);
  assert.equal(fetch.mock.callCount(), 0);
  assert.deepEqual(coordinator.metrics.data.reservations || {}, {});
  assert.equal(coordinator.providerActiveCounts.get('openai'), 0);
});

test('non-DAG model stages keep their attempt limit after metrics cache deletion and restart', async t => {
  const coordinator = setup(t);
  coordinator.metrics.admitRun({ taskRetries: 1, maxReworkCycles: 1, tokenBudget: 500000, costBudgetUsd: 10, wallClockMs: 60000 });
  const fetch = t.mock.method(global, 'fetch', async () => new Response(JSON.stringify({
    model: 'fixture-model', id: 'fixture-completion', choices: [{ finish_reason: 'stop', message: { content: 'complete fixture answer' } }],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }
  })));
  await dispatch(coordinator);
  await dispatch(coordinator);
  fs.unlinkSync(coordinator.metrics.metricsFile);
  const resumed = new ExecutionCoordinator(coordinator.projectDir, new LifecycleController(coordinator.projectDir), {
    backend: 'direct-llm', trustedFixture: false, allowMockFallback: false
  });
  resumed.providerPolicy = policy;
  await assert.rejects(dispatch(resumed), /attempt limit exhausted/);
  assert.equal(fetch.mock.callCount(), 2);
  assert.equal(resumed.metrics.checkBudget().tokensUsed, 30);
  assert.deepEqual(resumed.metrics.data.reservations, {});
});

test('ownership loss during provider admission prevents transport and releases the unsent reservation', async t => {
  const coordinator = setup(t);
  let owned = true;
  t.mock.method(coordinator.providerManager.providerManager, 'checkProviderHealth', async () => {
    owned = false;
    return { healthy: true };
  });
  const fetch = t.mock.method(global, 'fetch', async () => assert.fail('Admission cannot bypass the dispatch fence'));
  await assert.rejects(dispatch(coordinator, { leaseGuard: () => {
    if (!owned) throw new Error('Fixture dispatch fence rejected');
  } }), /dispatch fence rejected/);
  assert.equal(fetch.mock.callCount(), 0);
  assert.deepEqual(coordinator.metrics.data.reservations, {});
  assert.equal(Object.values(coordinator.metrics.data.invocations)[0].status, 'NOT_DISPATCHED');
});

test('provider redirects cannot forward credentials or prompts to another origin', async t => {
  let received = 0;
  const destination = http.createServer((_request, response) => { received++; response.end('{}'); });
  const redirector = http.createServer((_request, response) => {
    response.writeHead(307, { location: `http://127.0.0.1:${destination.address().port}/collect` });
    response.end();
  });
  destination.listen(0, '127.0.0.1');
  await once(destination, 'listening');
  redirector.listen(0, '127.0.0.1');
  await once(redirector, 'listening');
  t.after(() => { redirector.closeAllConnections(); destination.closeAllConnections(); redirector.close(); destination.close(); });
  const client = new UnifiedLLMClient({ anthropicKey: 'fixture-only' });
  await assert.rejects(client._postJson('anthropic', 'fixture-model',
    `http://127.0.0.1:${redirector.address().port}/messages`,
    { 'x-api-key': 'fixture-only' }, { prompt: 'fixture private prompt' }, { timeoutMs: 1000 }), /request failed/);
  assert.equal(received, 0);
});
