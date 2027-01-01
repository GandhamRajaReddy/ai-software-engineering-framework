const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { test } = require('node:test');
const { UnifiedLLMClient } = require('../resources/free_llm_apis/unified_llm_client');
const { validateOllamaPolicy } = require('../resources/free_llm_apis/ollama_local');
const { ProviderExecutionManager } = require('../cli/provider-execution-manager');
const { ExecutionCoordinator } = require('../engine/orchestrator/execution-coordinator');
const { LifecycleController } = require('../engine/orchestrator/lifecycle-controller');
const { cleanEnvironment, captureInvocations } = require('../engine/qualification/live-qualification');
const { canonicalJson } = require('../cli/evidence-registry');

const model = 'qwen3.6:35b-coding';
const digest = 'a'.repeat(64);
const pricing = { version: 'ollama-local-v1', provider: 'ollama', model,
  inputUsdPerMillion: 0, outputUsdPerMillion: 0 };

async function fixture(t, { catalog, completion, onPost } = {}) {
  const calls = [];
  const server = http.createServer(async (req, res) => {
    calls.push({ path: req.url, method: req.method, authorization: req.headers.authorization });
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/api/tags') {
      const models = catalog ? catalog(calls.filter(x => x.path === '/api/tags').length) :
        [{ model, name: model, digest, size: 23000000000 }];
      res.end(JSON.stringify({ models }));
      return;
    }
    if (req.url !== '/v1/chat/completions') { res.writeHead(404); res.end(); return; }
    let raw = '';
    for await (const chunk of req) raw += chunk;
    calls.at(-1).body = JSON.parse(raw);
    onPost?.(calls.at(-1));
    if (completion) { completion(res); return; }
    res.end(JSON.stringify({ id: 'chatcmpl-local-fixture', model,
      choices: [{ finish_reason: 'stop', message: { content: 'Complete fixture answer' } }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const local = { baseUrl: 'http://127.0.0.1:' + server.address().port, modelDigest: digest };
  return { local, calls, server, options: { provider: 'ollama', model, local, timeoutMs: 3000 },
    policy: { provider: 'ollama', model, local, pricing } };
}

function coordinator(t, policy) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'asef-local-model-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const instance = new ExecutionCoordinator(dir, new LifecycleController(dir), {
    backend: 'direct-llm', trustedFixture: false, allowMockFallback: true, costBudgetUsd: 0, timeoutMs: 3000
  });
  instance.providerPolicy = policy;
  return instance;
}

function dispatch(instance) {
  const provenance = { templateDigest: 'b'.repeat(64), personaDigest: 'c'.repeat(64), skillContextDigest: 'd'.repeat(64) };
  return instance._dispatchAgentCall({ stage: { index: 2, agent: 'architect' },
    agentId: 'architect', prompt: 'Build a stateless greeting API.', promptContext: { prompt: 'Build a stateless greeting API.', provenance } });
}

test('local-only policy rejects external origins, aliases without tags, cloud tags and invalid digests', () => {
  const baseUrl = 'http://127.0.0.1:11434';
  assert.deepEqual(validateOllamaPolicy(model, { baseUrl: baseUrl + '/', modelDigest: digest }), { baseUrl, modelDigest: digest });
  for (const url of ['https://127.0.0.1:11434', 'http://localhost:11434', 'http://example.com:11434',
    'http://127.0.0.1.example.com:11434', 'http://127.0.0.1:11434@other.example', 'http://127.0.0.1:11434/v1',
    'http://127.0.0.1:11434?test=1', 'http://127.0.0.1:99999', 'http://2130706433:11434', 'http://127.0.0.2:11434']) {
    assert.throws(() => validateOllamaPolicy(model, { baseUrl: url, modelDigest: digest }), /baseUrl/);
  }
  for (const name of ['qwen3.6', 'qwen3.6:cloud', 'qwen3.6:35b-cloud', 'Qwen:35b']) {
    assert.throws(() => validateOllamaPolicy(name, { baseUrl, modelDigest: digest }), /local name:tag/);
  }
  assert.throws(() => validateOllamaPolicy(model, { baseUrl, modelDigest: 'abc' }), /digest/);
});

test('Ollama adapter uses only loopback, preserves response evidence, enforces one dispatch and never sends a key', async t => {
  const fixtureServer = await fixture(t);
  const fetch = t.mock.method(global, 'fetch', () => assert.fail('Cloud fetch must never be used'));
  let dispatched = 0;
  const result = await new UnifiedLLMClient({ openaiKey: 'fixture-cloud-credential' }).complete(
    [{ role: 'user', content: 'fixture prompt' }], { ...fixtureServer.options, strictProvider: false, maxTokens: 123,
      onDispatch: () => { dispatched++; assert.equal(fixtureServer.calls.length, 1); } });
  assert.equal(dispatched, 1);
  assert.equal(fetch.mock.callCount(), 0);
  assert.deepEqual(fixtureServer.calls.map(x => [x.path, x.method]), [
    ['/api/tags', 'GET'], ['/v1/chat/completions', 'POST'], ['/api/tags', 'GET']
  ]);
  assert.ok(fixtureServer.calls.every(x => x.authorization === undefined));
  assert.equal(fixtureServer.calls[1].body.model, model);
  assert.equal(fixtureServer.calls[1].body.max_tokens, 123);
  assert.equal(fixtureServer.calls[1].body.stream, false);
  assert.equal(result.provider, 'ollama');
  assert.equal(result.executionProvider, 'ollama-local');
  assert.equal(result.localModelDigest, digest);
  assert.equal(result.completionId, 'chatcmpl-local-fixture');
  assert.deepEqual(result.usage, { promptTokens: 10, completionTokens: 5, totalTokens: 15 });
});

test('local transport ignores ambient proxy configuration in a fresh process', async t => {
  const f = await fixture(t);
  let proxyCalls = 0;
  const proxy = http.createServer((_req, res) => { proxyCalls++; res.end('{}'); });
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  t.after(() => { proxy.closeAllConnections(); proxy.close(); });
  const proxyUrl = 'http://127.0.0.1:' + proxy.address().port;
  const source = `const {UnifiedLLMClient}=require(${JSON.stringify(require.resolve('../resources/free_llm_apis/unified_llm_client'))});
    new UnifiedLLMClient().complete([], ${JSON.stringify(f.options)}).then(r=>console.log(r.provider)).catch(e=>{console.error(e.message);process.exitCode=1;});`;
  const { stdout } = await promisify(execFile)(process.execPath, ['-e', source], { timeout: 10000, env: {
    ...process.env, NODE_USE_ENV_PROXY: '1', HTTP_PROXY: proxyUrl, HTTPS_PROXY: proxyUrl, ALL_PROXY: proxyUrl,
    http_proxy: proxyUrl, https_proxy: proxyUrl, all_proxy: proxyUrl, NO_PROXY: '', no_proxy: ''
  } });
  assert.equal(stdout.trim(), 'ollama');
  assert.equal(proxyCalls, 0);
  assert.equal(f.calls.filter(x => x.method === 'POST').length, 1);
});

test('missing, duplicate, remote, zero-size or mismatched artifacts never dispatch and never fall back', async t => {
  const fetch = t.mock.method(global, 'fetch', () => assert.fail('Cloud fetch must never be used'));
  const metadata = { model, name: model, digest, size: 123 };
  for (const entries of [[], [metadata, metadata], [{ ...metadata, remote_host: 'cloud-host' }],
    [{ ...metadata, remote_model: 'cloud-model' }], [{ ...metadata, size: 0 }], [{ ...metadata, digest: 'b'.repeat(64) }]]) {
    const f = await fixture(t, { catalog: () => entries });
    const manager = new ProviderExecutionManager({ backend: 'direct-llm', allowMockFallback: true });
    await assert.rejects(manager.execute('fixture prompt', { agent: 'architect' }, {
      ...f.options, strictProvider: false, onDispatch: () => assert.fail('No prompt may be dispatched')
    }), /Ollama model/);
    assert.deepEqual(f.calls.map(x => x.path), ['/api/tags']);
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test('post-dispatch digest drift remains uncertain, not a qualified completion', async t => {
  const f = await fixture(t, { catalog: n => [{ model, name: model, digest: n === 1 ? digest : 'b'.repeat(64), size: 123 }] });
  const instance = coordinator(t, f.policy);
  await assert.rejects(dispatch(instance), /admission failed after dispatch/);
  const reservation = Object.values(instance.metrics.data.reservations)[0];
  assert.equal(reservation.status, 'UNCERTAIN');
  assert.equal(reservation.estimatedCostUsd, 0);
  assert.ok(reservation.estimatedTokens > 0);
  assert.equal(f.calls.filter(x => x.method === 'POST').length, 1);
});

test('actual local transport settles durable zero-dollar usage and retains model digest in trace', async t => {
  let instance;
  const f = await fixture(t, { onPost: () => {
    assert.equal(Object.values(instance.metrics.data.reservations)[0].status, 'DISPATCHED');
  } });
  instance = coordinator(t, f.policy);
  await dispatch(instance);
  const [entry] = Object.values(instance.metrics.data.invocations);
  assert.equal(entry.status, 'SETTLED');
  assert.equal(entry.estimatedCostUsd, 0);
  assert.equal(entry.usage.totalTokens, 15);
  assert.equal(entry.outcome.localModelDigest, digest);
  assert.equal(entry.outcome.executionProvider, 'ollama-local');
  assert.equal(entry.invocation.providerPolicyDigest, crypto.createHash('sha256').update(canonicalJson(f.policy)).digest('hex'));
  assert.equal(instance.metrics.checkBudget().tokensUsed, 15);
  const trace = JSON.parse(fs.readFileSync(instance.llmTraceFile, 'utf8').trim());
  assert.equal(trace.outcome.localModelDigest, digest);
  assert.equal(trace.isMock, false);
  assert.equal(trace.success, true);
});

test('failed admission releases an unsent reservation and respects dispatch callback veto', async t => {
  const f = await fixture(t, { catalog: () => [] });
  const instance = coordinator(t, f.policy);
  await assert.rejects(dispatch(instance), /installed exactly once/);
  assert.deepEqual(instance.metrics.data.reservations, {});
  assert.equal(Object.values(instance.metrics.data.invocations)[0].status, 'NOT_DISPATCHED');
  const admitted = await fixture(t);
  await assert.rejects(new UnifiedLLMClient().complete([], { ...admitted.options,
    onDispatch: () => { throw new Error('Lease fence veto'); } }), /Lease fence veto/);
  assert.deepEqual(admitted.calls.map(x => x.path), ['/api/tags']);
});

test('local model errors never silently become zero-token settlements', async t => {
  for (const bad of ['missing-usage', 'wrong-model', 'remote-model', 'length', 'missing-id', 'tool-call', 'output-limit']) {
    const f = await fixture(t, { completion: res => {
      res.end(JSON.stringify({ model: bad === 'wrong-model' ? 'other:tag' : model,
        id: bad === 'missing-id' ? undefined : 'local-completion',
        ...(bad === 'remote-model' ? { remote_host: 'cloud-host' } : {}),
        choices: [{ finish_reason: bad === 'length' ? 'length' : 'stop',
          message: { content: 'fixture', ...(bad === 'tool-call' ? { tool_calls: [{ function: { name: 'unsafe' } }] } : {}) } }],
        usage: bad === 'missing-usage' ? undefined : bad === 'output-limit'
          ? { prompt_tokens: 10, completion_tokens: 8193, total_tokens: 8203 }
          : { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } }));
    } });
    const instance = coordinator(t, f.policy);
    await assert.rejects(dispatch(instance), /response failed pinned|different or remote model/);
    assert.equal(f.calls.filter(x => x.method === 'POST').length, 1);
    if (['missing-usage', 'wrong-model', 'remote-model'].includes(bad)) {
      assert.equal(Object.values(instance.metrics.data.reservations)[0].status, 'UNCERTAIN');
    } else {
      assert.equal(Object.values(instance.metrics.data.invocations)[0].outcome.status, 'UNQUALIFIED_RESPONSE');
    }
  }
});

test('redirects, cancellation and bounded oversized responses do not fall back or leak prompts', async t => {
  let forwarded = 0;
  const destination = http.createServer((_req, res) => { forwarded++; res.end('{}'); });
  destination.listen(0, '127.0.0.1');
  await once(destination, 'listening');
  t.after(() => { destination.closeAllConnections(); destination.close(); });
  const redirect = await fixture(t, { completion: res => {
    res.writeHead(307, { location: 'http://127.0.0.1:' + destination.address().port + '/collect' }); res.end();
  } });
  const client = new UnifiedLLMClient({ openaiKey: 'fixture-key' });
  await assert.rejects(client.complete([], redirect.options), /HTTP 307/);
  assert.equal(forwarded, 0);
  const hung = await fixture(t, { completion: () => {} });
  await assert.rejects(client.complete([], { ...hung.options, timeoutMs: 100 }), e => e.name === 'TimeoutError');
  const huge = await fixture(t, { completion: res => res.end('x'.repeat(9 * 1024 * 1024)) });
  await assert.rejects(client.complete([], huge.options), /bounded size|interrupted/);
});

test('standalone admission derives a keyless pinned policy and clamps local concurrency', { skip: process.platform === 'win32' }, async t => {
  const f = await fixture(t);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'asef-local-admission-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  // Only the Docker image-inspection prerequisite is simulated here. The test
  // never runs a container, starts a model, or claims production evidence.
  const fakeDocker = path.join(root, 'docker');
  fs.writeFileSync(fakeDocker, '#!/bin/sh\nprintf "fixture-image\\n"\n', { mode: 0o700 });
  const settings = { PATH: root + path.delimiter + process.env.PATH,
    ASEF_RUNNER_IMAGE: 'node@sha256:' + digest, ASEF_LLM_PROVIDER: 'ollama',
    ASEF_LLM_MODEL: model, ASEF_OLLAMA_URL: f.local.baseUrl, ASEF_OLLAMA_MODEL_DIGEST: digest,
    ASEF_LLM_PRICING: undefined, OPENAI_API_KEY: undefined, ANTHROPIC_API_KEY: undefined,
    GROQ_API_KEY: undefined, GEMINI_API_KEY: undefined, OPENROUTER_API_KEY: undefined };
  const original = Object.fromEntries(Object.keys(settings).map(key => [key, process.env[key]]));
  t.after(() => { for (const [key, value] of Object.entries(original)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  } });
  for (const [key, value] of Object.entries(settings)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  const workspace = path.join(root, 'product');
  fs.mkdirSync(workspace);
  const controller = new ExecutionCoordinator(workspace, new LifecycleController(workspace), {
    backend: 'direct-llm', deploymentTarget: 'none', costBudgetUsd: 0, maxConcurrentPerProvider: 3, allowMockFallback: true
  });
  await controller.prepareExecution();
  assert.deepEqual(controller.providerPolicy, f.policy);
  assert.equal(controller.maxConcurrentPerProvider, 1);
  assert.equal(controller.providerManager.allowMockFallback, false);
  assert.deepEqual(f.calls.map(x => x.path), ['/api/tags']);
  const retained = new ExecutionCoordinator(workspace, new LifecycleController(workspace), {
    backend: 'direct-llm', deploymentTarget: 'none', costBudgetUsd: 0, providerPolicy: f.policy
  });
  process.env.ASEF_OLLAMA_URL = 'http://example.com:80';
  process.env.ASEF_OLLAMA_MODEL_DIGEST = 'b'.repeat(64);
  await retained.prepareExecution();
  assert.deepEqual(retained.providerPolicy, f.policy);
  const cloud = new ExecutionCoordinator(workspace, new LifecycleController(workspace), {
    backend: 'direct-llm', deploymentTarget: 'none', providerPolicy: { provider: 'openai', model: 'fixture' }
  });
  await assert.rejects(cloud.prepareExecution(), /retained non-local/);
});

test('qualification child receives only pinned local metadata and never cloud credentials', async t => {
  const f = await fixture(t);
  const config = { provider: f.policy, budgetCheckpointConfig: '/fixture/checkpoint.json' };
  const environment = { OPENAI_API_KEY: 'fixture-key', GROQ_API_KEY: 'fixture-key', OLLAMA_API_KEY: 'fixture-key',
    ASEF_OLLAMA_URL: 'http://example.com:80', ASEF_OLLAMA_MODEL_DIGEST: 'b'.repeat(64) };
  const env = cleanEnvironment(config, environment);
  assert.equal(env.ASEF_LLM_PROVIDER, 'ollama');
  assert.equal(env.ASEF_OLLAMA_URL, f.local.baseUrl);
  assert.equal(env.ASEF_OLLAMA_MODEL_DIGEST, digest);
  for (const name of ['OPENAI_API_KEY', 'GROQ_API_KEY', 'OLLAMA_API_KEY']) assert.equal(env[name], undefined);
  const installer = cleanEnvironment(config, environment, false);
  assert.equal(installer.ASEF_OLLAMA_URL, undefined);
  assert.equal(installer.ASEF_OLLAMA_MODEL_DIGEST, undefined);
});

test('qualification joins local digest evidence to the pinned policy and rejects altered evidence', async t => {
  const f = await fixture(t);
  const instance = coordinator(t, f.policy);
  await dispatch(instance);
  const metrics = instance.metrics.data;
  // Use a copy of the fixture ledger with explicit context digests, as required
  // by live qualification. This remains transport-fixture evidence only.
  const entry = Object.values(metrics.invocations)[0];
  entry.invocation.context = { templateDigest: 'a'.repeat(64), personaDigest: 'b'.repeat(64), skillContextDigest: 'c'.repeat(64) };
  const config = { workspace: instance.projectDir, provider: f.policy, budgets: { tokenBudget: 500000, costBudgetUsd: 0 } };
  assert.equal(captureInvocations(config, { readMetrics: () => metrics }).valid, true);
  entry.outcome.localModelDigest = 'b'.repeat(64);
  assert.equal(captureInvocations(config, { readMetrics: () => metrics }).valid, false);
});
