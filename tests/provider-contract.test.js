const assert = require('node:assert/strict');
const { test } = require('node:test');
const { UnifiedLLMClient } = require('../resources/free_llm_apis/unified_llm_client');
const { ProviderExecutionManager } = require('../cli/provider-execution-manager');

const providers = ['openai', 'groq', 'openrouter', 'anthropic', 'gemini'];

function fixture(provider) {
  if (provider === 'anthropic') return { model: 'fixed-model', id: 'message-fixture', stop_reason: 'end_turn',
    content: [{ type: 'text', text: 'complete' }], usage: { input_tokens: 10, output_tokens: 4 } };
  if (provider === 'gemini') return { modelVersion: 'fixed-model', responseId: 'gemini-fixture',
    candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'complete' }] } }],
    usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 4, totalTokenCount: 14 } };
  return { model: 'fixed-model', id: 'completion-fixture', provider: provider === 'openrouter' ? 'host-fixture' : undefined,
    x_groq: provider === 'groq' ? { id: 'groq-request-fixture' } : undefined,
    choices: [{ finish_reason: 'stop', message: { content: 'complete' } }],
    usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 } };
}

function client(provider) {
  return new UnifiedLLMClient({ [provider + 'Key']: 'fixture-only' });
}

const request = provider => ({ provider, model: 'fixed-model', strictProvider: true });

test('all provider adapters preserve real response identity and complete numeric usage from transport fixtures', async t => {
  let body;
  t.mock.method(global, 'fetch', async () => new Response(JSON.stringify(body), {
    headers: { 'x-request-id': 'request-fixture', 'request-id': 'request-fixture' }
  }));
  for (const provider of providers) {
    body = fixture(provider);
    const result = await client(provider).complete([], request(provider));
    assert.equal(result.provider, provider);
    assert.equal(result.model, 'fixed-model');
    assert.equal(result.requestId, 'request-fixture');
    assert.ok(result.completionId);
    assert.equal(result.content, 'complete');
    assert.equal(result.usageSource, 'provider-reported');
    assert.deepEqual(result.usage, { promptTokens: 10, completionTokens: 4, totalTokens: 14 });
    assert.equal(result.accountingSupported, true);
    assert.equal(result.providerAttempts.length, 1);
    if (provider === 'openrouter') assert.equal(result.executionProvider, 'host-fixture');
  }
});

test('absent, partial, inconsistent and invalid usage never becomes zero-cost provider evidence', async t => {
  let body;
  t.mock.method(global, 'fetch', async () => new Response(JSON.stringify(body)));
  for (const provider of providers) {
    const property = provider === 'gemini' ? 'usageMetadata' : 'usage';
    const input = provider === 'gemini' ? 'promptTokenCount' : provider === 'anthropic' ? 'input_tokens' : 'prompt_tokens';
    for (const missing of [true, false]) {
      body = fixture(provider);
      if (missing) delete body[property];
      else delete body[property][input];
      const result = await client(provider).complete([], request(provider));
      assert.equal(result.usage, null, `${provider}: missing=${missing}`);
      assert.equal(result.usageSource, 'unavailable');
    }
    for (const invalid of [-1, 1.5, '10', null, Number.MAX_SAFE_INTEGER + 1]) {
      body = fixture(provider);
      body[property][input] = invalid;
      assert.equal((await client(provider).complete([], request(provider))).usage, null, `${provider}: ${invalid}`);
    }
    if (provider !== 'anthropic') {
      body = fixture(provider);
      body[property][provider === 'gemini' ? 'totalTokenCount' : 'total_tokens'] = 1;
      assert.equal((await client(provider).complete([], request(provider))).usage, null);
    }
  }
});

test('Gemini joins visible text parts, accounts for thinking tokens and records refusal', async t => {
  const body = fixture('gemini');
  body.candidates[0].content.parts = [
    { thought: true, text: 'internal summary' }, { text: 'first' }, { text: 'second' }
  ];
  body.usageMetadata.thoughtsTokenCount = 7;
  body.usageMetadata.totalTokenCount = 21;
  t.mock.method(global, 'fetch', async () => new Response(JSON.stringify(body)));
  const response = await client('gemini').complete([], request('gemini'));
  assert.equal(response.content, 'firstsecond');
  assert.deepEqual(response.usage, { promptTokens: 10, completionTokens: 11, totalTokens: 21 });
  assert.equal(response.usageDetails.reasoningTokens, 7);
  body.candidates[0].finishReason = 'SAFETY';
  assert.equal((await client('gemini').complete([], request('gemini'))).refused, true);
});

test('separately priced cache creation is not qualified by a two-rate pricing contract', async t => {
  const body = fixture('anthropic');
  body.usage.cache_read_input_tokens = 100;
  body.usage.cache_creation_input_tokens = 20;
  t.mock.method(global, 'fetch', async () => new Response(JSON.stringify(body)));
  const response = await client('anthropic').complete([], request('anthropic'));
  assert.deepEqual(response.usage, { promptTokens: 130, completionTokens: 4, totalTokens: 134 });
  assert.equal(response.usageDetails.cachedReadTokens, 100);
  assert.equal(response.usageDetails.cacheCreationTokens, 20);
  assert.equal(response.accountingSupported, false);
});

test('Groq request identity survives when it is supplied in the body without a header', async t => {
  t.mock.method(global, 'fetch', async () => new Response(JSON.stringify(fixture('groq'))));
  assert.equal((await client('groq').complete([], request('groq'))).requestId, 'groq-request-fixture');
});

test('explicit caller signals retain a total timeout and cancellation does not attempt another provider', async t => {
  let calls = 0;
  const external = new AbortController();
  t.mock.method(global, 'fetch', async (_url, options) => new Promise((resolve, reject) => {
    calls++;
    const timer = setTimeout(() => resolve(new Response(JSON.stringify(fixture('openai')))), 2000);
    options.signal.addEventListener('abort', () => { clearTimeout(timer); reject(options.signal.reason); }, { once: true });
  }));
  const provider = new UnifiedLLMClient({ openaiKey: 'fixture-only', anthropicKey: 'fixture-only' });
  await assert.rejects(provider.complete([], { ...request('openai'), signal: external.signal, timeoutMs: 20 }), error => {
    assert.equal(error.name, 'TimeoutError');
    assert.equal(error.providerEvidence.failureKind, 'timeout');
    return true;
  });
  assert.equal(calls, 1);
  assert.equal(external.signal.aborted, false);
});

test('strict provider requests reject missing model and invalid limits before any request', async t => {
  const fetch = t.mock.method(global, 'fetch', async () => assert.fail('must not dispatch'));
  await assert.rejects(client('openai').complete([], { provider: 'openai', strictProvider: true }), /explicit model/);
  await assert.rejects(client('openai').complete([], { ...request('openai'), maxTokens: 0 }), /positive integer/);
  await assert.rejects(client('openai').complete([], { ...request('openai'), timeoutMs: 0 }), /timeout/);
  assert.equal(fetch.mock.callCount(), 0);
});

function withFixtureKey(t) {
  const prior = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = 'fixture-only';
  t.after(() => {
    if (prior === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = prior;
  });
}

test('HTTP error identity survives the execution manager without recording the error body', async t => {
  withFixtureKey(t);
  const fetch = t.mock.method(global, 'fetch', async () => new Response('secret echoed by provider', {
    status: 429, headers: { 'x-request-id': 'failed-request-fixture' }
  }));
  const manager = new ProviderExecutionManager({ backend: 'direct-llm', allowMockFallback: true });
  await assert.rejects(manager.execute('Test', { agent: 'tester' }, request('openai')), error => {
    assert.equal(error.providerEvidence.requestId, 'failed-request-fixture');
    assert.equal(error.providerEvidence.httpStatus, 429);
    assert.equal(error.providerEvidence.usageSource, 'unavailable');
    assert.equal(error.providerEvidence.failureKind, 'http');
    assert.doesNotMatch(JSON.stringify(error), /secret echoed/);
    assert.doesNotMatch(error.message, /secret echoed/);
    return true;
  });
  assert.equal(fetch.mock.callCount(), 1);
});

test('manager does not turn a cancelled request into successful mock fallback', async t => {
  withFixtureKey(t);
  const controller = new AbortController();
  t.mock.method(global, 'fetch', async () => {
    controller.abort();
    throw controller.signal.reason;
  });
  const manager = new ProviderExecutionManager({ backend: 'direct-llm', allowMockFallback: true });
  t.mock.method(manager, 'generateMockContent', () => assert.fail('cancelled work must not fall back'));
  await assert.rejects(manager.execute('Test', { agent: 'tester' }, {
    provider: 'openai', abortSignal: controller.signal, maxProviderAttempts: 1
  }), { name: 'AbortError' });
});

test('successful direct fallback carries the same provenance fields as primary dispatch', async t => {
  const manager = new ProviderExecutionManager({ backend: 'codex', allowMockFallback: false });
  t.mock.method(manager, 'tryBackend', async backend => backend === 'codex'
    ? { success: false, error: 'fixture unavailable' }
    : { success: true, provider: 'openai', model: 'fixed-model', content: 'complete', requestId: 'request-fixture',
      completionId: 'completion-fixture', finishReason: 'stop', refused: false,
      usage: { promptTokens: 10, completionTokens: 4, totalTokens: 14 }, usageSource: 'provider-reported',
      usageDetails: { reasoningTokens: 2 }, accountingSupported: true });
  const response = await manager.execute('Test', { agent: 'tester' });
  assert.equal(response.requestedBackend, 'codex');
  assert.equal(response.actualBackend, 'direct-llm');
  assert.equal(response.requestId, 'request-fixture');
  assert.equal(response.completionId, 'completion-fixture');
  assert.equal(response.finishReason, 'stop');
  assert.equal(response.usageSource, 'provider-reported');
  assert.equal(response.usageDetails.reasoningTokens, 2);
});
