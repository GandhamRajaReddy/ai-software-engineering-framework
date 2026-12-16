const { HTTP_ONLY, fixtureCapabilityDeclaration } = require('./helpers/http-capability-fixture');
const { witness } = require('./helpers/checkpoint-witness-fixture');
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const run = promisify(execFile);
const { ProductionRelease } = require('../engine/deployment/production-release');
const { verifyEnvelope } = require('../cli/evidence-registry');

async function releaseFixture(t) {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'asef-production-work-'));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'asef-production-control-'));
  const operatorDir = fs.mkdtempSync(path.join(os.tmpdir(), 'asef-production-operator-'));
  const keys = crypto.generateKeyPairSync('ed25519');
  const privateKeyPath = path.join(operatorDir, 'alice.pem');
  fs.writeFileSync(privateKeyPath, keys.privateKey.export({ format: 'pem', type: 'pkcs8' }), { mode: 0o600 });
  const image = process.env.ASEF_RUNNER_IMAGE;
  assert.ok(image, 'Set ASEF_RUNNER_IMAGE to a locally installed, digest-pinned Node image.');

  const port = await new Promise(resolve => {
    const socket = net.createServer();
    socket.listen(0, '127.0.0.1', () => {
      const { port } = socket.address();
      socket.close(() => resolve(port));
    });
  });
  const url = `http://127.0.0.1:${port}`;
  const cli = process.env.ASEF_INSTALLED_CLI || path.resolve(__dirname, '../bin/asef.js');
  const command = (sub, args = [], extraEnv = {}) => run(process.execPath, [
    cli, 'deploy', sub, '--dir', work, ...args
  ], { env: { ...process.env, ASEF_RELEASE_DIR: root, ...extraEnv }, timeout: 70000 });

  const req = [
    { id: 'REQ-001', description: 'Health and readiness report the app is available.' },
    { id: 'REQ-002', description: 'Anonymous requests cannot access the administration endpoint.' },
    { id: 'REQ-003', description: 'The product provides its published public HTTP response.' }
  ];
  const contract = {
    profile: 'node-http-single-host-v1', workspace: work, projectId: 'fixture', environment: 'test-production',
    port, baseImage: image, files: ['server.js', 'version.txt'],
    operators: { alice: { role: 'release-director', publicKey: keys.publicKey.export({ format: 'pem', type: 'spki' }) } },
    requirements: req,
    cases: [
      { id: 'AC-HEALTH', requirementId: 'REQ-001', path: '/healthz', method: 'GET', status: 200, expectedBody: '{"status":"ok"}' },
      { id: 'AC-READY', requirementId: 'REQ-001', path: '/readyz', method: 'GET', status: 200, expectedBody: '{"ready":true}' },
      { id: 'AC-AUTH', requirementId: 'REQ-002', path: '/admin', method: 'GET', status: 401, expectedBody: 'unauthorized' },
      { id: 'AC-PUBLIC', requirementId: 'REQ-003', path: '/', method: 'GET', status: 200, expectedBody: 'product' }
    ]
  };
  contract.capabilityDeclaration = fixtureCapabilityDeclaration({ contract, problemStatement: 'Build a stateless Node HTTP product with a public response and a denied administration endpoint.',
    reviewedBy: 'alice', capabilities: HTTP_ONLY, requirementCapabilities: {
      'REQ-001': ['http-request-response'], 'REQ-002': ['http-request-response'], 'REQ-003': ['http-request-response']
    } });
  fs.writeFileSync(path.join(root, 'contract.json'), JSON.stringify(contract));
  const evidenceKey = crypto.randomBytes(32).toString('hex');
  fs.writeFileSync(path.join(root, 'approval.key'), crypto.randomBytes(32).toString('hex'), { mode: 0o600 });
  fs.writeFileSync(path.join(root, 'evidence.key'), evidenceKey, { mode: 0o600 });
  fs.writeFileSync(path.join(work, '01_requirements_spec.md'), req.map(r => `### ${r.id} ${r.description}`).join('\n'));
  const controller = new ProductionRelease(work, root);
  t.after(async () => {
    await controller.stop();
    for (const dir of [work, root, operatorDir]) fs.rmSync(dir, { recursive: true, force: true });
  });

  const signRequest = async approvalId => {
    const exported = await command('approval-request', ['--approval-id', approvalId]);
    const filename = path.join(operatorDir, approvalId + '.json');
    fs.writeFileSync(filename, exported.stdout);
    // This process cannot initialize the controller: only the public request and operator key are needed.
    return command('sign-approval', ['--request', filename, '--private-key', privateKeyPath, '--approver', 'alice'], { ASEF_RELEASE_DIR: '' });
  };

  const writeCandidate = ({ permitsAnonymous = false, routeFailure = false, version = 'one' } = {}) => {
    fs.writeFileSync(path.join(work, 'version.txt'), version);
    fs.writeFileSync(path.join(work, 'server.js'), `
      const http = require('node:http');
      const fs = require('node:fs');
      if (process.env.NODE_ENV !== 'production' || fs.existsSync('/app/.asef')) process.exit(2);
      http.createServer((req, res) => {
        if (fs.existsSync('/tmp/asef-test-unhealthy')) {
          res.statusCode = 503;
          return res.end('Injected runtime failure after successful promotion');
        }
        if (req.url === '/healthz') return res.end('{"status":"ok"}');
        if (req.url === '/readyz') {
          if (${routeFailure} && req.headers.host.startsWith('127.0.0.1:')) res.statusCode = 503;
          return res.end('{"ready":true}');
        }
        if (req.url === '/admin') {
          res.statusCode = ${permitsAnonymous ? 200 : 401};
          return res.end('unauthorized');
        }
        res.setHeader('x-version', fs.readFileSync('/app/version.txt', 'utf8'));
        res.end('product');
      }).listen(3000, '0.0.0.0');
    `);
  };

  const qualifyAndApprove = async () => {
    const { stdout } = await command('promote');
    const [, approvalId, candidateDigest] = stdout.match(/APPROVAL REQUIRED (APR-\S+) (sha256:[a-f0-9]{64})/);
    const signed = await signRequest(approvalId);
    await command('approve', ['--approval-id', approvalId, '--approver', 'alice'], { ASEF_APPROVAL_TOKEN: signed.stdout.trim() });
    return candidateDigest;
  };
  const supervisorConfig = path.join(operatorDir, 'operations.json');
  fs.writeFileSync(supervisorConfig, JSON.stringify({ schemaVersion: 1, workspace: work, controllerDir: root,
    mode: 'recover-approved', expectActive: true }), { mode: 0o600 });
  const supervise = (args = []) => run(process.execPath, [cli, 'supervise', '--config', supervisorConfig, ...args], { timeout: 70000 });
  const makeUnhealthy = release => controller.docker(['exec', release.container, 'node', '-e',
    "require('node:fs').writeFileSync('/tmp/asef-test-unhealthy', 'failed')"]);
  return { work, root, url, cli, command, controller, evidenceKey, writeCandidate,
    signRequest, qualifyAndApprove, supervise, makeUnhealthy };
}

test('installed production CLI authenticates operators and recovers immutable releases across interrupted transitions', { timeout: 300000 }, async t => {
  const { work, root, url, cli, command, controller, evidenceKey, writeCandidate,
    signRequest, qualifyAndApprove, supervise, makeUnhealthy } = await releaseFixture(t);

  writeCandidate();
  fs.mkdirSync(path.join(work, '.asef'));
  fs.writeFileSync(path.join(work, '.asef', 'controller-sentinel'), 'fixture');
  const trace = path.join(work, '.asef', 'llm-trace.jsonl');
  fs.writeFileSync(trace, JSON.stringify({ backendActual: 'mock', isMock: true }) + '\n');
  await assert.rejects(command('promote'), /Mock-generated workspaces cannot be promoted/);
  fs.unlinkSync(trace);
  const qualification = await command('promote');
  const [, id, artifact] = qualification.stdout.match(/APPROVAL REQUIRED (APR-\S+) (sha256:[a-f0-9]{64})/);
  assert.equal(controller.readState().active, null);
  await assert.rejects(fetch(url));
  await assert.rejects(command('approve', ['--approval-id', id, '--approver', 'alice'], { ASEF_APPROVAL_TOKEN: 'invalid' }));
  await assert.rejects(command('sign-approval', ['--approval-id', id, '--approver', 'alice']), /private-key|request/);
  const { stdout: token } = await signRequest(id);
  await command('approve', ['--approval-id', id, '--approver', 'alice'], { ASEF_APPROVAL_TOKEN: token.trim() });
  await assert.rejects(command('approve', ['--approval-id', id, '--approver', 'alice'], { ASEF_APPROVAL_TOKEN: token.trim() }), /pending|resolved|replay/);
  await command('promote');
  assert.match((await command('status')).stdout, /ACTIVE \[production\]/);
  const live = await fetch(url);
  assert.equal(live.headers.get('x-asef-artifact'), artifact);
  assert.equal(live.headers.get('x-version'), 'one');
  const active = controller.readState().active;
  assert.equal(active.artifactDigest, artifact);
  assert.equal(verifyEnvelope(active, evidenceKey), true);
  assert.equal(verifyEnvelope({ ...active, url: url + '/modified' }, evidenceKey), false);

  assert.equal(JSON.parse((await supervise(['--check-only'])).stdout).status, 'HEALTHY');
  await controller.removeContainer(controller.gateway);
  const supervision = JSON.parse((await supervise()).stdout);
  assert.equal(supervision.status, 'HEALTHY');
  assert.equal(supervision.recoveryAttempted, true);
  assert.equal(supervision.artifactDigest, artifact);

  writeCandidate({ permitsAnonymous: true, version: 'two' });
  assert.equal((await fetch(url)).headers.get('x-version'), 'one');
  await assert.rejects(command('promote'), /Independent stage acceptance failed: AC-AUTH/);
  assert.equal((await fetch(url)).headers.get('x-asef-artifact'), artifact);
  assert.equal(controller.readState().active.artifactDigest, artifact);

  writeCandidate({ routeFailure: true, version: 'bad-cutover' });
  await qualifyAndApprove();
  // Rebuilding the gateway must reconnect the retained active network before rollback is needed.
  await controller.removeContainer(controller.gateway);
  await assert.rejects(command('promote'), /Production route failed case AC-READY/);
  assert.equal((await fetch(url)).headers.get('x-asef-artifact'), artifact);
  assert.equal(controller.readState().promotion, null);

  writeCandidate({ version: 'two' });
  const secondArtifact = await qualifyAndApprove();
  const modulePath = path.resolve(path.dirname(fs.realpathSync(cli)), '../engine/deployment/production-release.js');
  const interrupted = `
    const { ProductionRelease } = require(process.argv[1]);
    const release = new ProductionRelease(process.argv[2]);
    const switchRoute = release.switchRoute.bind(release);
    release.switchRoute = value => {
      switchRoute(value);
      if (value?.artifactDigest !== process.argv[3]) return;
      // Freeze this controller at cutover while another installed CLI attempts promotion.
      const contender = require('node:child_process').spawnSync(process.execPath,
        [process.argv[4], 'deploy', 'promote', '--dir', process.argv[2]],
        { encoding: 'utf8', timeout: 15000 });
      if (contender.error || !contender.status || !/Production lock is unavailable/.test(contender.stderr)) {
        throw new Error('Competing CLI did not report lock contention');
      }
      process.kill(process.pid, 'SIGKILL');
    };
    release.release().catch(error => { console.error(error.message); process.exitCode = 1; });
  `;
  await assert.rejects(run(process.execPath, ['-e', interrupted, modulePath, work, secondArtifact, cli], {
    env: { ...process.env, ASEF_RELEASE_DIR: root }, timeout: 70000
  }), error => error.signal === 'SIGKILL');
  assert.ok(controller.readState().promotion, 'Interrupted cutover must remain recoverable in durable state.');
  await assert.rejects(command('status'), /transition is incomplete/);
  await command('recover');
  assert.equal((await fetch(url)).headers.get('x-asef-artifact'), artifact);
  assert.equal(controller.readState().promotion, null);
  await command('promote');
  assert.equal((await fetch(url)).headers.get('x-asef-artifact'), secondArtifact);

  const committed = controller.readState().active;
  await command('promote');
  assert.equal(controller.readState().active.containerId, committed.containerId);
  const events = fs.readFileSync(path.join(root, 'release-events.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  const activations = events.filter(event => event.type === 'RELEASE_ACTIVE' && event.artifactDigest === secondArtifact);
  assert.equal(activations.length, 1);
  assert.equal(verifyEnvelope(activations[0], evidenceKey), true);
  assert.equal(activations[0].evidenceHmac, committed.authorityHmac);

  if (process.env.ASEF_TEST_DOCKER_RESTART === '1') {
    // Opt in only on the dedicated disposable CI host, never an ordinary developer Docker daemon.
    await run('sudo', ['systemctl', 'restart', 'docker'], { timeout: 60000 });
    await command('recover');
    assert.equal((await fetch(url)).headers.get('x-asef-artifact'), secondArtifact);
  }
  // Runtime health can degrade after a successful qualification. The outgoing
  // release must not have to recover before the healthy previous image is used.
  const secondActive = controller.readState().active;
  await makeUnhealthy(secondActive);
  assert.equal((await fetch(url + '/readyz')).status, 503);
  await command('rollback');
  assert.equal((await fetch(url)).headers.get('x-asef-artifact'), artifact);
  assert.equal((await fetch(url + '/readyz')).status, 200);

  // A third approved release retires only the no-longer-referenced image, keeping the rollback image.
  writeCandidate({ version: 'three' });
  const thirdArtifact = await qualifyAndApprove();
  await command('promote');
  assert.equal((await fetch(url)).headers.get('x-asef-artifact'), thirdArtifact);
  await assert.rejects(controller.docker(['image', 'inspect', secondArtifact]));
  assert.equal(await controller.docker(['image', 'inspect', '--format', '{{.Id}}', artifact]), artifact);
});

test('installed production CLI repairs an unavailable release and reports when rollback has no healthy target', { timeout: 300000 }, async t => {
  const { url, command, controller, writeCandidate, qualifyAndApprove, supervise, makeUnhealthy } = await releaseFixture(t);
  writeCandidate();
  const first = await qualifyAndApprove();
  await command('promote');
  assert.equal((await fetch(url)).headers.get('x-asef-artifact'), first);
  writeCandidate({ version: 'two' });
  const second = await qualifyAndApprove();
  await command('promote');
  assert.equal((await fetch(url)).headers.get('x-asef-artifact'), second);
  assert.equal(controller.readState().previous.artifactDigest, first);

  // A new authorized repair may replace an unavailable active release. An
  // outage is not permission to waive image acceptance or independent signing.
  const beforeRepair = controller.readState();
  await makeUnhealthy(beforeRepair.active);
  await makeUnhealthy(beforeRepair.previous);
  writeCandidate({ version: 'repair' });
  const repairArtifact = await qualifyAndApprove();
  assert.equal((await fetch(url)).status, 503);
  assert.ok(controller.readState().unavailable);
  await command('promote');
  assert.equal((await fetch(url)).headers.get('x-asef-artifact'), repairArtifact);
  assert.equal(controller.readState().unavailable, null);

  // If cutover fails and every retained approved release is now unhealthy,
  // keep the public endpoint unavailable instead of claiming a successful rollback.
  writeCandidate({ routeFailure: true, version: 'failed-repair-cutover' });
  await qualifyAndApprove();
  await makeUnhealthy(controller.readState().active);
  await assert.rejects(command('promote'), /No healthy approved release/);
  const failedResponse = await fetch(url);
  assert.equal(failedResponse.status, 503);
  assert.equal(failedResponse.headers.get('x-asef-artifact'), null);
  assert.equal(controller.readState().promotion, null);
  assert.ok(controller.readState().unavailable);
  await assert.rejects(command('status'), /No healthy approved release/);

  await command('stop');
  await assert.rejects(supervise(), error => {
    assert.equal(JSON.parse(error.stdout).status, 'UNAVAILABLE');
    return true;
  });
  assert.equal(controller.readState().active, null, 'Supervision cannot restart an explicitly stopped release');
  await assert.rejects(fetch(url));
  assert.equal(controller.readState().active, null);
});

test('native release lock loss fences the old callback while a fresh controller proceeds', { timeout: 10000 }, async t => {
  const { once } = require('node:events');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'asef-release-lock-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const fields = { root, stateFile: path.join(root, 'releases.json'), router: path.join(root, 'router'),
    evidenceKey: crypto.randomBytes(32).toString('hex'), configDigest: 'lock-test-config',
    contractDigest: 'lock-test-contract', contract: { projectId: 'lock-test', environment: 'isolated-test' } };
  const owner = Object.assign(Object.create(ProductionRelease.prototype), fields);
  const successor = Object.assign(Object.create(ProductionRelease.prototype), fields);
  const spawnBroker = owner._spawnLockBroker.bind(owner);
  let broker;
  owner._spawnLockBroker = () => { broker = spawnBroker(); return broker; };
  let entered, resume;
  const ready = new Promise(resolve => { entered = resolve; });
  const suspended = new Promise(resolve => { resume = resolve; });
  const first = owner.locked(async ({ signal }) => {
    entered();
    await suspended;
    assert.equal(signal.aborted, true);
    assert.throws(() => owner.switchRoute(null), /lock.*lost/i);
    assert.throws(() => owner.saveState({ active: null, previous: null, pending: null, cleanup: [] }), /lock.*lost/i);
    assert.throws(() => owner.audit('STALE_CALLBACK'), /lock.*lost/i);
  });
  const rejected = assert.rejects(first, /lock.*lost/i);
  await ready;
  const exited = once(broker, 'exit');
  broker.stdin.destroy();
  await exited;
  await successor.locked(async () => {
    successor.saveState({ active: null, previous: null, pending: null, cleanup: [], successor: true });
    successor.switchRoute(null);
    successor.audit('SUCCESSOR_OWNER');
  });
  resume();
  await rejected;
  assert.equal(successor.readState().successor, true);
  const events = fs.readFileSync(path.join(root, 'release-events.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(events.map(event => event.type), ['SUCCESSOR_OWNER']);
});

test('the installed CLI carries a problem contract through generation and promotion with a provider fixture', { timeout: 120000 }, async t => {
  const { DeploymentManager } = require('../engine/deployment/deployment-manager');
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'asef-factory-work-'));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'asef-factory-control-'));
  const operatorDir = fs.mkdtempSync(path.join(os.tmpdir(), 'asef-factory-operator-'));
  const keys = crypto.generateKeyPairSync('ed25519');
  const privateKeyPath = path.join(operatorDir, 'alice.pem');
  fs.writeFileSync(privateKeyPath, keys.privateKey.export({ format: 'pem', type: 'pkcs8' }), { mode: 0o600 });
  const port = await DeploymentManager.findFreePort();
  const projectId = path.basename(work);
  const cases = [
    { id: 'AC-HEALTH', requirementId: 'REQ-001', path: '/healthz', method: 'GET', status: 200, expectedBody: '{"status":"ok"}' },
    { id: 'AC-READY', requirementId: 'REQ-001', path: '/readyz', method: 'GET', status: 200, expectedBody: '{"ready":true}' },
    { id: 'AC-GREET', requirementId: 'REQ-002', path: '/', method: 'GET', status: 200, expectedBody: 'hello' },
    { id: 'AC-ECHO-TEXT', requirementId: 'REQ-003', path: '/echo', method: 'POST', status: 200,
      body: 'bonjour café', expectedBody: 'bonjour café' },
    { id: 'AC-ECHO-JSON', requirementId: 'REQ-003', path: '/echo', method: 'POST', status: 200,
      body: { greeting: 'hola' }, expectedBody: '{"greeting":"hola"}' }
  ];
  const problemStatement = 'Build a stateless Node.js greeting API without a database. Echo the exact POST body on /echo.';
  const contract = {
    profile: 'node-http-single-host-v1', workspace: work, projectId, environment: 'test-factory',
    port, baseImage: process.env.ASEF_RUNNER_IMAGE, files: ['server.js'],
    operators: { alice: { role: 'release-director', publicKey: keys.publicKey.export({ format: 'pem', type: 'spki' }) } },
    requirements: [
      { id: 'REQ-001', description: 'The service reports liveness and readiness.' },
      { id: 'REQ-002', description: 'The root endpoint returns a greeting.' },
      { id: 'REQ-003', description: 'POST /echo returns the exact request body.' }
    ],
    cases
  };
  contract.capabilityDeclaration = fixtureCapabilityDeclaration({ contract, problemStatement, reviewedBy: 'alice',
    capabilities: HTTP_ONLY, requirementCapabilities: {
      'REQ-001': ['http-request-response'], 'REQ-002': ['http-request-response'], 'REQ-003': ['http-request-response']
    } });
  fs.writeFileSync(path.join(root, 'contract.json'), JSON.stringify(contract));
  for (const name of ['approval.key', 'evidence.key']) {
    fs.writeFileSync(path.join(root, name), crypto.randomBytes(32).toString('hex'), { mode: 0o600 });
  }
  const controller = new ProductionRelease(work, root);
  t.after(async () => {
    await controller.stop();
    for (const dir of [work, root, operatorDir]) fs.rmSync(dir, { recursive: true, force: true });
  });

  const sources = {
    'package.json': '{"scripts":{"test":"node --test"}}',
    'server.js': `
      const http = require('node:http');
      const createServer = () => http.createServer((req, res) => {
        if (req.url === '/healthz') return res.end('{"status":"ok"}');
        if (req.url === '/readyz') return res.end('{"ready":true}');
        if (req.url === '/echo' && req.method === 'POST') return req.pipe(res);
        if (req.url === '/slow') {
          const heartbeat = setInterval(() => res.write('waiting'), 50);
          res.on('close', () => clearInterval(heartbeat));
          return;
        }
        return res.end('hello');
      });
      if (require.main === module) createServer().listen(+process.env.PORT, '0.0.0.0');
      module.exports = { createServer };
    `,
    'tests/hello.test.js': `
      const test = require('node:test');
      const assert = require('node:assert/strict');
      const { createServer } = require('../server.js');
      test('greeting', async () => {
        const app = createServer();
        await new Promise(resolve => app.listen(0, '127.0.0.1', resolve));
        try {
          assert.equal(await (await fetch('http://127.0.0.1:' + app.address().port)).text(), 'hello');
        } finally {
          await new Promise(resolve => app.close(resolve));
        }
      });
    `
  };
  const responses = {
    2: '# Architecture\nUse the built-in Node HTTP server.',
    3: '- [ ] **[TASK-01] Implement greeting**\n  - Prerequisites: None\n' +
      '  - Files: package.json, server.js, tests/hello.test.js\n' +
      '  - Acceptance Cases: AC-HEALTH, AC-READY, AC-GREET, AC-ECHO-TEXT, AC-ECHO-JSON',
    4: Object.entries(sources).map(([file, source]) => ['```filepath:' + file, source, '```'].join('\n')).join('\n')
  };
  const providerFixture = path.join(operatorDir, 'provider.cjs');
  fs.writeFileSync(providerFixture, `
    const assert = require('node:assert/strict');
    const responses = ${JSON.stringify(responses)};
    global.fetch = async (url, options) => {
      assert.equal(url, 'https://api.openai.com/v1/chat/completions');
      const request = JSON.parse(options.body);
      const prompt = request.messages.at(-1).content;
      assert.match(prompt, /REQ-003/);
      assert.match(prompt, /bonjour café/);
      assert.match(prompt, /Bundled persona guidance/);
      assert.match(prompt, /Stage template reference/);
      const stage = prompt.match(/Lifecycle Stage: Stage (\\d+)/)[1];
      assert.ok(responses[stage], 'Unexpected provider stage ' + stage);
      return new Response(JSON.stringify({
        model: request.model, id: 'fixture-' + stage, choices: [{ finish_reason: 'stop', message: { content: responses[stage] } }],
        usage: { prompt_tokens: 60, completion_tokens: 20, total_tokens: 80 }
      }), { headers: { 'x-request-id': 'fixture-request-' + stage } });
    };
  `);
  const cli = process.env.ASEF_INSTALLED_CLI || path.resolve(__dirname, '../bin/asef.js');
  const checkpoint = await witness(t, { moduleRoot: path.resolve(path.dirname(fs.realpathSync(cli)), '..') });
  const command = (args, withFixture = false) => run(process.execPath,
    [...(withFixture ? ['--require', providerFixture] : []), cli, ...args, '--dir', work], {
      env: { ...process.env, ASEF_RELEASE_DIR: root, ASEF_BUDGET_CHECKPOINT_CONFIG: checkpoint.configFile, OPENAI_API_KEY: 'fixture-only',
        ASEF_LLM_PROVIDER: 'openai', ASEF_LLM_MODEL: 'fixture-model',
        ASEF_LLM_PRICING: JSON.stringify({ version: 'fixture-v1', provider: 'openai', model: 'fixture-model',
          inputUsdPerMillion: 1, outputUsdPerMillion: 2 }) }, timeout: 110000
    });
  const first = await command(['create', '--target', 'production', '--problem',
    problemStatement], true);
  assert.match(first.stdout, /APPROVAL_REQUIRED/);
  const state = controller.readState();
  assert.equal(state.active, null);
  const acceptance = state.pending;
  assert.ok(acceptance?.results.every(result => result.passed));
  const entry = controller.approvals.listPending().find(item => item.operation === 'DEPLOY_PRODUCTION');
  assert.ok(entry);
  const token = controller.issueToken(entry.id, 'alice', privateKeyPath);
  const tokenFile = path.join(operatorDir, 'approval.txt');
  fs.writeFileSync(tokenFile, token, { mode: 0o600 });
  await command(['deploy', 'approve', '--approval-id', entry.id, '--approver', 'alice', '--token-file', tokenFile]);
  // Resume uses the durable policy and the approved image without contacting the model.
  const resumed = await command(['pipeline', 'resume'], true);
  assert.match(resumed.stdout, /RELEASE STATUS: APPROVED/);
  const repeated = await command(['pipeline', 'resume'], true);
  assert.match(repeated.stdout, /RELEASE STATUS: COMPLETED/);
  assert.equal(await (await fetch(controller.url)).text(), 'hello');
  assert.equal(await (await fetch(controller.url + '/echo', { method: 'POST', body: 'bonjour café' })).text(), 'bonjour café');
  const active = controller.readState().active;
  assert.equal(acceptance.artifactDigest, active.artifactDigest);

  const abort = new AbortController();
  const probe = assert.rejects(controller.stagedProbe(active, [
    { id: 'AC-SLOW', requirementId: 'REQ-001', method: 'GET', path: '/slow', status: 200, expectedBody: '' }
  ], { signal: abort.signal }), { code: 'ABORT_ERR' });
  const probeName = active.container + '-probe';
  try {
    const deadline = Date.now() + 5000;
    while (!(await controller.inspect(probeName))?.State?.Running) {
      assert.ok(Date.now() < deadline, 'The named Docker probe did not start.');
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  } finally {
    abort.abort();
    await probe;
  }
  assert.equal(await controller.inspect(probeName), null);

  const metrics = JSON.parse(fs.readFileSync(path.join(work, '.asef', 'metrics.json'), 'utf8'));
  const attempts = Object.values(metrics.invocations);
  assert.ok(attempts.length > 0);
  assert.ok(attempts.every(item => item.status === 'SETTLED' && item.outcome.requestId && item.invocation.context.templateDigest));

  // Exercise the live qualifier's evidence checks on the installed journey while
  // keeping this transport-fixture test explicitly separate from live API proof.
  const { captureEvidence } = require('../engine/qualification/live-qualification');
  const { EventStore } = require('../engine/persistence/event-store');
  const { MetricsCollector } = require('../engine/observability/metrics-collector');
  const registry = require('../cli/evidence-registry');
  const { requestOnce } = require('../engine/deployment/health-checker');
  fs.unlinkSync(path.join(work, '.asef', 'metrics.json'));
  const observed = await captureEvidence({
    workspace: work, controllerDir: root, runnerImage: process.env.ASEF_RUNNER_IMAGE,
    provider: { provider: 'openai', model: 'fixture-model', pricing: {
      version: 'fixture-v1', provider: 'openai', model: 'fixture-model', inputUsdPerMillion: 1, outputUsdPerMillion: 2
    } },
    budgets: { tokenBudget: 500000, costBudgetUsd: 10 }
  }, { controller, registry, events: new EventStore(work), requestOnce,
    readMetrics: () => MetricsCollector.readAuthority(work, { budgetCheckpoint: checkpoint.configFile, requireBudgetCheckpoint: true }) }, { collect: true });
  assert.equal(observed.valid, true, JSON.stringify(observed.issues));
  assert.equal(observed.acceptance.artifactDigest, active.artifactDigest);
  assert.equal(observed.active.artifactDigest, active.artifactDigest);
  assert.ok(observed.verification.securityEvidenceId);
  assert.equal(fs.existsSync(path.join(work, '.asef', 'metrics.json')), false, 'Collection reads authority without recreating a cache');
});
