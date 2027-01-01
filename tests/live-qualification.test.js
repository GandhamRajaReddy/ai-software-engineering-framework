const { assertProductionCapabilities } = require('../engine/planning/production-capability-admission');
const { HTTP_ONLY, fixtureCapabilityDeclaration } = require('./helpers/http-capability-fixture');
const { witness } = require('./helpers/checkpoint-witness-fixture');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test, before, after } = require('node:test');
const { canonicalJson } = require('../cli/evidence-registry');
const { qualifyLive, validateConfiguration, cleanEnvironment, captureInvocations, captureEvidence, runCommand,
  handleLiveQualification } = require('../engine/qualification/live-qualification');

const hash = value => crypto.createHash('sha256').update(value).digest('hex');
const image = 'node@sha256:' + 'a'.repeat(64);
const artifact = 'sha256:' + 'b'.repeat(64);
const packageRoot = path.resolve(__dirname, '..');
let packageArchive;
let archiveDirectory;
let checkpointFixture;
const witnessCleanup = [];

before(async () => {
  checkpointFixture = await witness({ after: fn => witnessCleanup.push(fn) });
  archiveDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'asef-qualification-package-'));
  const packed = await runCommand('npm', ['pack', '--ignore-scripts', '--json', '--pack-destination', archiveDirectory], {
    cwd: packageRoot, env: { ...process.env, NODE_OPTIONS: '' }, timeoutMs: 60000
  });
  assert.equal(packed.exitCode, 0, packed.stderr);
  packageArchive = path.join(archiveDirectory, JSON.parse(packed.stdout)[0].filename);
});
after(async () => {
  for (const cleanup of witnessCleanup.reverse()) await cleanup();
  fs.rmSync(archiveDirectory, { recursive: true, force: true });
});

function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'asef-qualification-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workspace = path.join(root, 'hello');
  const controllerDir = path.join(root, 'controller');
  const outputDir = path.join(root, 'evidence');
  fs.mkdirSync(workspace);
  fs.mkdirSync(controllerDir, { mode: 0o700 });
  fs.writeFileSync(path.join(controllerDir, 'evidence.key'), 'a'.repeat(64), { mode: 0o600 });
  fs.writeFileSync(path.join(controllerDir, 'approval.key'), 'b'.repeat(64), { mode: 0o600 });
  const contract = { profile: 'node-http-single-host-v1', projectId: 'hello', workspace,
    environment: 'disposable-qualification', baseImage: image, files: ['server.js'],
    requirements: [{ id: 'REQ-001', description: 'Return a greeting and health.' }],
    operators: { alice: { role: 'release-director', publicKey: 'fixture-only-public-key' } },
    cases: [{ id: 'AC-GREET', requirementId: 'REQ-001', method: 'GET', path: '/', status: 200, expectedBody: 'hello' }] };
  contract.capabilityDeclaration = fixtureCapabilityDeclaration({ contract, problemStatement: 'Build a stateless Node HTTP greeting API.',
    reviewedBy: 'alice', capabilities: HTTP_ONLY, requirementCapabilities: { 'REQ-001': ['http-request-response'] } });
  fs.writeFileSync(path.join(controllerDir, 'contract.json'), JSON.stringify(contract));
  const config = { schemaVersion: 1, packageTarball: packageArchive, packageSha256: hash(fs.readFileSync(packageArchive)),
    budgetCheckpointConfig: checkpointFixture.configFile, workspace, controllerDir, outputDir, runnerImage: image, problemStatement: 'Build a stateless Node HTTP greeting API.',
    provider: { provider: 'openai', model: 'fixture-model', pricing: { version: 'fixture-rates-v1', provider: 'openai',
      model: 'fixture-model', inputUsdPerMillion: 1, outputUsdPerMillion: 1 } },
    budgets: { tokenBudget: 20000, costBudgetUsd: 1, maxReworkCycles: 1, requestTimeoutMs: 1000, wallClockMs: 60000 } };
  return { root, config, contract };
}

function writeInvocation(config, { isMock = false, status = 'SETTLED', usageSource = 'provider-reported', trace = true,
  completionId = 'fixture-completion', requestId = 'fixture-request' } = {}) {
  const dir = path.join(config.workspace, '.asef');
  fs.mkdirSync(dir, { recursive: true });
  const invocation = { provider: 'openai', model: 'fixture-model', pricingVersion: 'fixture-rates-v1',
    pricing: config.provider.pricing, providerPolicyDigest: hash(canonicalJson(config.provider)),
    promptHash: 'c'.repeat(64), context: { personaDigest: 'd'.repeat(64), templateDigest: 'e'.repeat(64), skillContextDigest: 'f'.repeat(64) } };
  const usage = { promptTokens: 7, completionTokens: 3, totalTokens: 10 };
  const outcome = { status: 'COMPLETED', usageSource, model: 'fixture-model', requestId, completionId,
    finishReason: 'stop', accountingSupported: true };
  const entry = { invocation, status, usage, outcome, estimatedCostUsd: 0.00001 };
  const metrics = { invocations: { 'fixture-invocation': entry }, reservations: {},
    tokens: usage, estimatedCostUsd: 0.00001, reworkCycles: 0, totalRetries: 0, tasksFailed: 0, humanInterventions: 0 };
  fs.writeFileSync(path.join(dir, 'metrics.json'), JSON.stringify(metrics));
  const lines = trace ? [{ invocationId: 'fixture-invocation', provider: 'openai', model: 'fixture-model',
    promptHash: invocation.promptHash, outcome, usage, isMock, success: true, costUsd: 0.00001 }] : [];
  fs.writeFileSync(path.join(dir, 'llm-trace.jsonl'), lines.map(item => JSON.stringify(item)).join('\n'));
  return metrics;
}

function fixtureRuntime(config, contract, state) {
  const capability = assertProductionCapabilities({ contract });
  const acceptance = { type: 'CANDIDATE_ACCEPTANCE', profile: contract.profile, target: 'production', projectId: contract.projectId,
    environment: contract.environment, configDigest: 'fixture-config', contractDigest: 'fixture-contract', policyDigest: 'fixture-policy',
    sourceHash: 'fixture-source', runnerIdentity: contract.baseImage, artifactDigest: artifact, authorityHmac: 'fixture-auth',
    capabilityDeclarationDigest: capability.declarationDigest, productionProfileDigest: capability.profileDigest, capabilitySchemaDigest: capability.schemaDigest,
    results: [{ id: 'AC-GREET', requirementId: 'REQ-001', status: 200, passed: true }] };
  const request = { approvalId: 'APR-fixture', artifactDigest: artifact };
  const controller = {
    evidenceKey: 'a'.repeat(64), contract, contractDigest: 'fixture-contract', configDigest: 'fixture-config', policyDigest: 'fixture-policy',
    readState: () => state.complete ? { pending: acceptance, active: state.active || null } : {},
    docker: async args => args[0] === 'container' ? JSON.stringify({ Image: artifact, Id: 'fixture-container-id', State: { Running: true } }) : artifact,
    approvals: { listPending: () => [{ id: 'APR-fixture', operation: 'DEPLOY_PRODUCTION', summary: { artifactDigest: artifact } }] },
    approvalRequest: () => request,
    validateRelease: () => { assert.ok(state.active); },
    status: async () => state.active,
    probeRoute: async () => acceptance.results
  };
  return { controller, registry: { verifyEnvelope: () => state.authenticated !== false,
    computeSourceTreeHash: () => 'fixture-source', getValidEvidence: (_dir, kind) => ({ valid: state.validTests !== false,
      record: { id: kind, sourceHash: 'fixture-source', details: { runnerIdentity: image } } }) },
    events: { verifyIntegrity: () => ({ valid: true, eventCount: 3 }), readVerified: () => [] },
    requestOnce: async () => ({ statusCode: 200, body: 'hello', headers: { 'x-asef-artifact': artifact } }), acceptance };
}

function runner(config, state, { fail = false } = {}) {
  return async (executable, args, settings) => {
    if (args.includes('create')) {
      assert.equal(executable, process.execPath);
      assert.ok(args[0].endsWith(path.join('node_modules', '@gandhamrajareddy', 'ai-software-engineering-framework', 'bin', 'asef.js')));
      assert.equal(args[args.indexOf('--max-rework-cycles') + 1], '1');
      assert.equal(args[args.indexOf('--timeout-ms') + 1], '1000');
      assert.equal(args[args.indexOf('--task-retries') + 1], '1');
      const wallClock = Number(args[args.indexOf('--wall-clock-ms') + 1]);
      assert.ok(wallClock > 0 && wallClock <= config.budgets.wallClockMs);
      assert.equal(settings.env.OPENAI_API_KEY, 'fixture-credential-value');
      assert.equal(settings.env.ANTHROPIC_API_KEY, undefined);
      writeInvocation(config);
      state.complete = true;
      return { exitCode: fail ? 1 : 0, stdout: fail ? '' : 'RELEASE STATUS: APPROVAL_REQUIRED',
        stderr: fail ? 'Provider refused fixture-credential-value' : '' };
    }
    assert.equal(settings.env.OPENAI_API_KEY, undefined, 'npm never receives provider credentials');
    return runCommand(executable, args, settings);
  };
}

test('qualification config rejects unbounded budgets and overlapping ownership paths', t => {
  const { config } = setup(t);
  assert.equal(validateConfiguration(config).schemaVersion, 1);
  const reordered = { ...config, provider: { model: 'fixture-model', pricing: { outputUsdPerMillion: 1, model: 'fixture-model',
    inputUsdPerMillion: 1, provider: 'openai', version: 'fixture-rates-v1' }, provider: 'openai' } };
  assert.deepEqual(validateConfiguration(reordered).provider, config.provider);
  writeInvocation(config);
  assert.equal(captureInvocations(reordered).valid, true, 'Equivalent policy key order preserves canonical provenance');
  assert.throws(() => validateConfiguration({ ...config, budgets: { ...config.budgets, costBudgetUsd: Infinity } }), /explicit finite/);
  assert.throws(() => validateConfiguration({ ...config, budgets: { ...config.budgets, maxReworkCycles: 100 } }), /explicit finite/);
  assert.throws(() => validateConfiguration({ ...config, budgets: { ...config.budgets, taskRetries: -1 } }), /explicit finite/);
  assert.throws(() => validateConfiguration({ ...config, outputDir: path.join(config.workspace, 'reports') }), /non-overlapping/);
  assert.throws(() => validateConfiguration({ ...config, provider: { ...config.provider, model: 'unpinned-model' } }), /exact provider/);
});

test('live child environment has only the selected credential and fixed policy', t => {
  const { config } = setup(t);
  const env = cleanEnvironment(config, { PATH: '/bin', OPENAI_API_KEY: 'selected', ANTHROPIC_API_KEY: 'unrelated',
    NODE_OPTIONS: '--require=fixture', NODE_PATH: '/unsafe', ASEF_ALLOW_MOCK: 'true', ASEF_FAULT_INJECT_STAGE: '2',
    HTTPS_PROXY: 'http://proxy', ASEF_APPROVAL_TOKEN: 'operator-token' });
  assert.equal(env.OPENAI_API_KEY, 'selected');
  assert.equal(env.ASEF_LLM_MODEL, 'fixture-model');
  for (const name of ['ANTHROPIC_API_KEY', 'NODE_OPTIONS', 'NODE_PATH', 'ASEF_ALLOW_MOCK', 'ASEF_FAULT_INJECT_STAGE', 'HTTPS_PROXY', 'ASEF_APPROVAL_TOKEN']) {
    assert.equal(env[name], undefined);
  }
});

test('preflight makes no filesystem changes or model calls and rejects injected loaders or changed archives', async t => {
  const { config, root } = setup(t);
  const beforeFiles = fs.readdirSync(root);
  const commands = [];
  const command = async (exe, args, options) => { commands.push([exe, args]); assert.equal(options.env.OPENAI_API_KEY, undefined); return { exitCode: 0 }; };
  const options = { mode: 'preflight', platform: 'linux', environment: { OPENAI_API_KEY: 'fixture-key' }, command };
  const result = await qualifyLive(config, options);
  assert.equal(result.status, 'PREFLIGHT_PASSED');
  assert.equal(result.liveModelQualified, false);
  assert.deepEqual(commands.map(item => item[0]), ['docker', 'flock']);
  assert.deepEqual(fs.readdirSync(root), beforeFiles);
  await assert.rejects(qualifyLive(config, { ...options, environment: { OPENAI_API_KEY: 'fixture-key', NODE_OPTIONS: '--require=fixture' } }), /injected loaders/);
  await assert.rejects(qualifyLive({ ...config, packageSha256: '0'.repeat(64) }, options), /approved SHA-256/);
  await assert.rejects(qualifyLive(config, { ...options, platform: 'win32' }), /supported Linux/);
  await assert.rejects(qualifyLive(config, { ...options, environment: { OPENAI_API_KEY: 'fixture-key', ASEF_EVENT_HMAC_KEY: 'global-key' } }), /global ASEF_EVENT_HMAC_KEY/);
});

test('local qualification admits only a pinned installed model and zero-rate policy without any API key', async t => {
  const { config, root } = setup(t);
  const model = 'qwen3.6:35b-coding';
  const digest = 'a'.repeat(64);
  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push([req.method, req.url]);
    res.end(JSON.stringify({ models: [{ name: model, model, digest, size: 123 }] }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  config.provider = { provider: 'ollama', model, local: { baseUrl: 'http://127.0.0.1:' + server.address().port, modelDigest: digest },
    pricing: { version: 'ollama-local-v1', provider: 'ollama', model, inputUsdPerMillion: 0, outputUsdPerMillion: 0 } };
  config.budgets.costBudgetUsd = 0;
  assert.deepEqual(validateConfiguration(config).provider, config.provider);
  assert.throws(() => validateConfiguration({ ...config, provider: { ...config.provider,
    pricing: { ...config.provider.pricing, inputUsdPerMillion: 1 } } }), /zero API pricing/);
  const beforeFiles = fs.readdirSync(root);
  const commands = [];
  const options = { mode: 'preflight', platform: 'linux', environment: {},
    command: async (exe, _args, settings) => { commands.push(exe); assert.equal(settings.env.ASEF_OLLAMA_URL, undefined); return { exitCode: 0 }; } };
  const result = await qualifyLive(config, options);
  assert.equal(result.status, 'PREFLIGHT_PASSED');
  assert.equal(result.liveModelQualified, false);
  assert.deepEqual(requests, [['GET', '/api/tags']]);
  assert.deepEqual(commands, ['docker', 'flock']);
  assert.deepEqual(fs.readdirSync(root), beforeFiles);
  const changed = { ...config, provider: { ...config.provider, local: { ...config.provider.local, modelDigest: 'b'.repeat(64) } } };
  await assert.rejects(qualifyLive(changed, options), /digest changed/);
  assert.deepEqual(commands, ['docker', 'flock']);
});

test('preflight honors operator cancellation before continuing to another prerequisite', async t => {
  const { config } = setup(t);
  let calls = 0;
  await assert.rejects(qualifyLive(config, {
    mode: 'preflight', platform: 'linux', environment: { OPENAI_API_KEY: 'fixture-only' },
    command: async () => { calls++; process.emit('SIGTERM'); return { exitCode: 0 }; }
  }), /interrupted by operator/);
  assert.equal(calls, 1);
  assert.equal(fs.existsSync(config.outputDir), false);
});

test('preflight shares one deadline across prerequisites and checks it before success', async t => {
  const { config } = setup(t);
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  config.budgets.wallClockMs = 1000;
  let calls = 0;
  const limits = [];
  await assert.rejects(qualifyLive(config, {
    mode: 'preflight', platform: 'linux', environment: { OPENAI_API_KEY: 'fixture-only' },
    command: async (_executable, _args, settings) => {
      calls++;
      limits.push(settings.timeoutMs);
      now += 600;
      return { exitCode: 0 };
    }
  }), /wall-clock budget/);
  assert.equal(calls, 2);
  assert.ok(limits[0] <= 1000);
  assert.ok(limits[1] < limits[0]);
  assert.equal(fs.existsSync(config.outputDir), false);
});

test('live evidence requires a joined complete ledger and retains failed or uncertain attempts', t => {
  const { config } = setup(t);
  writeInvocation(config);
  assert.equal(captureInvocations(config).valid, true);
  writeInvocation(config, { requestId: null, completionId: 'provider-response-only' });
  assert.equal(captureInvocations(config).valid, true, 'Provider response IDs are retained without fabricating transport IDs');
  for (const mutation of [{ isMock: true }, { usageSource: 'estimated' }, { trace: false }, { requestId: null, completionId: null }]) {
    writeInvocation(config, mutation);
    assert.equal(captureInvocations(config).valid, false, JSON.stringify(mutation));
  }
  const metrics = writeInvocation(config);
  metrics.reservations.uncertain = { status: 'UNCERTAIN', estimatedTokens: 100 };
  fs.writeFileSync(path.join(config.workspace, '.asef', 'metrics.json'), JSON.stringify(metrics));
  const evidence = captureInvocations(config);
  assert.equal(evidence.valid, false);
  assert.equal(evidence.unresolved[0].status, 'UNCERTAIN');
  assert.equal(evidence.invocations.length, 1);
  const notSent = { invocations: { unsent: { status: 'NOT_DISPATCHED' } }, reservations: {}, tokens: { totalTokens: 0 }, estimatedCostUsd: 0 };
  fs.writeFileSync(path.join(config.workspace, '.asef', 'metrics.json'), JSON.stringify(notSent));
  fs.writeFileSync(path.join(config.workspace, '.asef', 'llm-trace.jsonl'), '');
  assert.equal(captureInvocations(config).valid, false, 'No dispatched provider call cannot qualify as live generation');
});

test('candidate qualification refuses unauthenticated acceptance and wrong isolated evidence', async t => {
  const { config, contract } = setup(t);
  writeInvocation(config);
  const state = { complete: true };
  const runtime = fixtureRuntime(config, contract, state);
  assert.equal((await captureEvidence(config, runtime)).valid, true);
  state.authenticated = false;
  assert.equal((await captureEvidence(config, runtime)).valid, false);
  state.authenticated = true;
  state.validTests = false;
  assert.equal((await captureEvidence(config, runtime)).valid, false);
});

test('qualification refuses incomplete release restoration or unavailable destinations', async t => {
  const { config, contract } = setup(t);
  writeInvocation(config);
  const runtime = fixtureRuntime(config, contract, { complete: true });
  const settled = runtime.controller.readState();
  for (const incomplete of [
    { restoration: { requestedAt: new Date().toISOString(), cutoverStarted: true } },
    { runtimeRecoveries: [{ container: 'retained', artifactDigest: artifact, previousContainerId: 'previous-id', network: 'network' }] },
    { unavailable: { checkedAt: new Date().toISOString(), failures: [{ artifactDigest: artifact, reason: 'readiness failed' }] } }
  ]) {
    runtime.controller.readState = () => ({ ...settled, ...incomplete });
    const evidence = await captureEvidence(config, runtime, { collect: true });
    assert.equal(evidence.valid, false);
    assert.equal(evidence.transitionIncomplete, true);
    assert.equal(evidence.active, null);
    assert.ok(evidence.issues.some(issue => /recovery|unavailable/.test(issue)));
  }
  runtime.controller.readState = () => ({ ...settled, restoration: null, unavailable: null, runtimeRecoveries: [] });
  assert.equal((await captureEvidence(config, runtime)).valid, true);
});

test('offline package trial preserves identity, stops at approval, and cannot label fixture generation live', { timeout: 180000 }, async t => {
  const { config, contract } = setup(t);
  // This happy path performs a real npm install. Deadline and cancellation
  // enforcement have dedicated short-budget regressions below.
  config.budgets.wallClockMs = 120000;
  const state = {};
  const runtime = fixtureRuntime(config, contract, state);
  const options = { platform: 'linux', environment: { PATH: process.env.PATH, OPENAI_API_KEY: 'fixture-credential-value' },
    command: runner(config, state), runtimeFactory: () => runtime };
  const report = await qualifyLive(config, options);
  assert.equal(report.status, 'FIXTURE_VALIDATED', report.error || JSON.stringify(report.evidence?.issues));
  assert.equal(report.liveModelQualified, false);
  assert.equal(report.releaseObserved, false);
  assert.equal(report.packageSha256, config.packageSha256);
  assert.equal(report.evidence.acceptance.artifactDigest, artifact);
  assert.equal(report.pendingApproval.approvalId, 'APR-fixture');
  assert.ok(report.installedPackage.files.length > 50);
  const original = fs.readFileSync(report.reportFile, 'utf8');
  await assert.rejects(qualifyLive(config, options), /fresh empty workspace/);
  assert.equal(fs.readFileSync(report.reportFile, 'utf8'), original);

  state.active = { ...runtime.acceptance, acceptance: runtime.acceptance, approvalId: 'APR-fixture',
    url: 'http://127.0.0.1:3100', container: 'fixture-container', containerId: 'fixture-container-id', operatorApproval: { token: 'not-to-be-exported' } };
  const collected = await qualifyLive(config, { ...options, mode: 'collect', environment: { PATH: process.env.PATH } });
  assert.equal(collected.status, 'FIXTURE_VALIDATED', collected.error);
  assert.equal(collected.liveModelQualified, false);
  assert.equal(collected.evidence.active.artifactDigest, artifact);
  assert.notEqual(collected.reportFile, report.reportFile);
  assert.equal(fs.readFileSync(report.reportFile, 'utf8'), original);
  assert.equal(fs.readFileSync(collected.reportFile, 'utf8').includes('not-to-be-exported'), false);

  const metrics = JSON.parse(fs.readFileSync(path.join(config.workspace, '.asef', 'metrics.json'), 'utf8'));
  metrics.invocations['fixture-invocation'].outcome.responseHash = 'changed';
  fs.writeFileSync(path.join(config.workspace, '.asef', 'metrics.json'), JSON.stringify(metrics));
  const changed = await qualifyLive(config, { ...options, mode: 'collect', environment: { PATH: process.env.PATH } });
  assert.equal(changed.status, 'FAILED');
  assert.match(changed.error, /original qualified image and invocation history/);
  assert.equal(fs.readFileSync(report.reportFile, 'utf8'), original);
});

test('collection enforces abort, absolute deadline, and a fresh operator contract', async t => {
  const { config, contract } = setup(t);
  writeInvocation(config);
  const state = { complete: true };
  const runtime = fixtureRuntime(config, contract, state);
  state.active = { ...runtime.acceptance, acceptance: runtime.acceptance, approvalId: 'APR-fixture',
    url: 'http://127.0.0.1:3100', container: 'fixture-container', containerId: 'fixture-container-id', operatorApproval: {} };
  const abort = new AbortController();
  abort.abort(new Error('Test cancellation'));
  await assert.rejects(captureEvidence(config, runtime, { collect: true, signal: abort.signal }), /Test cancellation/);
  runtime.requestOnce = async (_url, options) => {
    assert.ok(options.timeoutMs <= 20);
    await new Promise(resolve => setTimeout(resolve, 30));
    return { statusCode: 200, body: 'hello', headers: { 'x-asef-artifact': artifact } };
  };
  await assert.rejects(captureEvidence(config, runtime, { collect: true, deadline: Date.now() + 20 }), /wall-clock budget/);
  fs.writeFileSync(path.join(config.controllerDir, 'contract.json'), JSON.stringify({ ...contract, environment: 'changed' }));
  await assert.rejects(captureEvidence(config, runtime), /operator contract changed/);
});

test('an archive without the budget protocol is rejected before provider dispatch', { timeout: 120000 }, async t => {
  const { config, contract } = setup(t);
  let createCalls = 0;
  const command = async (exe, args, settings) => {
    if (args.includes('create')) { createCalls++; throw new Error('No create is allowed'); }
    const result = await runCommand(exe, args, settings);
    const metadata = path.join(config.outputDir, 'install', 'node_modules', '@gandhamrajareddy', 'ai-software-engineering-framework', 'package.json');
    const item = JSON.parse(fs.readFileSync(metadata, 'utf8'));
    delete item.asef;
    fs.writeFileSync(metadata, JSON.stringify(item));
    return result;
  };
  const report = await qualifyLive(config, { platform: 'linux', environment: { PATH: process.env.PATH, OPENAI_API_KEY: 'fixture-only' },
    command, runtimeFactory: () => fixtureRuntime(config, contract, {}) });
  assert.equal(report.status, 'FAILED');
  assert.match(report.error, /qualification protocol v3/);
  assert.equal(createCalls, 0);
});

test('failed installed trial retains all observed usage, redacts credentials and cannot be collected as a success', { timeout: 120000 }, async t => {
  const { config, contract } = setup(t);
  const state = {};
  const options = { platform: 'linux', environment: { PATH: process.env.PATH, OPENAI_API_KEY: 'fixture-credential-value' },
    command: runner(config, state, { fail: true }), runtimeFactory: () => fixtureRuntime(config, contract, state) };
  const report = await qualifyLive(config, options);
  assert.equal(report.status, 'UNQUALIFIED', report.error);
  assert.equal(report.liveModelQualified, false);
  assert.equal(report.evidence.generation.invocations.length, 1);
  assert.equal(report.evidence.generation.tokens.totalTokens, 10);
  const original = fs.readFileSync(report.reportFile, 'utf8');
  assert.equal(original.includes('fixture-credential-value'), false);
  await assert.rejects(qualifyLive(config, { ...options, mode: 'collect' }), /failed trials remain in the denominator/);
  assert.equal(fs.readFileSync(report.reportFile, 'utf8'), original);
});

test('qualification help does not require provider settings, Docker, or a controller', async () => {
  const result = await handleLiveQualification(['--help']);
  assert.equal(result.help, true);
});
