const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { ExecutionCoordinator } = require('../engine/orchestrator/execution-coordinator');
const { LifecycleController } = require('../engine/orchestrator/lifecycle-controller');

const policy = {
  provider: 'openai', model: 'fixture-model',
  pricing: { version: 'fixture-v1', provider: 'openai', model: 'fixture-model',
    inputUsdPerMillion: 1, outputUsdPerMillion: 2 }
};

function coordinator(t, response) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'asef-provider-evidence-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const instance = new ExecutionCoordinator(dir, new LifecycleController(dir), {
    backend: 'direct-llm', trustedFixture: false, executorFn: async () => {
      if (response instanceof Error) throw response;
      return { provider: 'openai', model: 'fixture-model', actualBackend: 'direct-llm',
        content: 'Complete fixture answer', requestId: 'fixture-request', completionId: 'fixture-completion',
        finishReason: 'stop', usageSource: 'provider-reported',
        usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 }, ...response };
    }
  });
  instance.providerPolicy = policy;
  return instance;
}

function dispatch(instance) {
  return instance._dispatchAgentCall({ stage: { index: 2, agent: 'architect' },
    agentId: 'architect', prompt: 'Design a stateless greeting API.' });
}

test('incomplete and inconsistent provider usage retain an uncertain reservation', async t => {
  for (const usage of [null, { totalTokens: 15 }, { promptTokens: 10, completionTokens: 5, totalTokens: 10 }]) {
    const instance = coordinator(t, { usage });
    await assert.rejects(dispatch(instance), /response failed pinned/);
    const reservations = Object.values(instance.metrics.data.reservations);
    assert.equal(reservations.length, 1);
    assert.equal(reservations[0].status, 'UNCERTAIN');
    assert.equal(reservations[0].outcome.usageSource, 'unavailable');
    assert.equal(instance.metrics.checkBudget().tokensUsed, 0);
    assert.ok(instance.metrics.checkBudget().reservedTokens > 0);
    const trace = JSON.parse(fs.readFileSync(instance.llmTraceFile, 'utf8').trim());
    assert.equal(trace.usage, null);
    assert.equal(trace.costUsd, null);
    assert.equal(trace.success, false);
  }
});

test('unsupported token accounting cannot be settled using the ordinary rate card', async t => {
  const instance = coordinator(t, { accountingSupported: false, usageDetails: { cacheCreationTokens: 10 } });
  await assert.rejects(dispatch(instance), /response failed pinned/);
  const reservation = Object.values(instance.metrics.data.reservations)[0];
  assert.equal(reservation.status, 'UNCERTAIN');
  assert.equal(reservation.outcome.accountingSupported, false);
  assert.equal(instance.metrics.checkBudget().tokensUsed, 0);
});

test('empty or simulated completions fail while known provider usage remains accounted', async t => {
  for (const response of [{ content: '   ' }, { isMock: true }]) {
    const instance = coordinator(t, response);
    await assert.rejects(dispatch(instance), /response failed pinned/);
    const invocation = Object.values(instance.metrics.data.invocations)[0];
    assert.equal(invocation.status, 'SETTLED');
    assert.equal(invocation.outcome.status, 'UNQUALIFIED_RESPONSE');
    assert.equal(instance.metrics.checkBudget().tokensUsed, 15);
    assert.deepEqual(invocation.invocation.pricing, policy.pricing);
    assert.match(invocation.invocation.providerPolicyDigest, /^[a-f0-9]{64}$/);
  }
});

test('provider error identity survives durable failure and trace recording', async t => {
  const error = new Error('Provider request failed with HTTP 429');
  error.providerEvidence = { provider: 'openai', model: 'fixture-model', requestId: 'fixture-error-id',
    completionId: null, httpStatus: 429, failureKind: 'http', usageSource: 'unavailable' };
  const instance = coordinator(t, error);
  await assert.rejects(dispatch(instance), /HTTP 429/);
  const reservation = Object.values(instance.metrics.data.reservations)[0];
  assert.equal(reservation.status, 'UNCERTAIN');
  assert.deepEqual(reservation.outcome.providerEvidence, error.providerEvidence);
  const trace = JSON.parse(fs.readFileSync(instance.llmTraceFile, 'utf8').trim());
  assert.deepEqual(trace.providerEvidence, error.providerEvidence);
  assert.equal(trace.invocationId, Object.keys(instance.metrics.data.reservations)[0]);
});
