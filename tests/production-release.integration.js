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

test('public production flow stages an image, awaits approval, and preserves the prior release on failed acceptance', { timeout: 150000 }, async t => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'asef-production-work-'));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'asef-production-control-'));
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
  fs.writeFileSync(path.join(root, 'contract.json'), JSON.stringify({
    profile: 'node-http-single-host-v1', workspace: work, projectId: 'fixture', environment: 'test-production',
    port, baseImage: image, files: ['server.js', 'version.txt'], operators: { alice: 'release-director' },
    requirements: req,
    cases: [
      { id: 'AC-HEALTH', requirementId: 'REQ-001', path: '/healthz', method: 'GET', status: 200, expectedBody: '{"status":"ok"}' },
      { id: 'AC-READY', requirementId: 'REQ-001', path: '/readyz', method: 'GET', status: 200, expectedBody: '{"ready":true}' },
      { id: 'AC-AUTH', requirementId: 'REQ-002', path: '/admin', method: 'GET', status: 401, expectedBody: 'unauthorized' },
      { id: 'AC-PUBLIC', requirementId: 'REQ-003', path: '/', method: 'GET', status: 200, expectedBody: 'product' }
    ]
  }));
  const evidenceKey = crypto.randomBytes(32).toString('hex');
  fs.writeFileSync(path.join(root, 'approval.key'), crypto.randomBytes(32).toString('hex'), { mode: 0o600 });
  fs.writeFileSync(path.join(root, 'evidence.key'), evidenceKey, { mode: 0o600 });
  fs.writeFileSync(path.join(work, '01_requirements_spec.md'), req.map(r => `### ${r.id} ${r.description}`).join('\n'));
  const controller = new ProductionRelease(work, root);
  t.after(async () => {
    await controller.stop();
    for (const dir of [work, root]) fs.rmSync(dir, { recursive: true, force: true });
  });

  const writeCandidate = ({ permitsAnonymous = false, routeFailure = false, version = 'one' } = {}) => {
    fs.writeFileSync(path.join(work, 'version.txt'), version);
    fs.writeFileSync(path.join(work, 'server.js'), `
      const http = require('node:http');
      const fs = require('node:fs');
      if (process.env.NODE_ENV !== 'production' || fs.existsSync('/app/.asef')) process.exit(2);
      http.createServer((req, res) => {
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
  const { stdout: token } = await command('sign-approval', ['--approval-id', id, '--approver', 'alice']);
  await command('approve', ['--approval-id', id, '--approver', 'alice'], { ASEF_APPROVAL_TOKEN: token.trim() });
  await command('promote');
  assert.match((await command('status')).stdout, /ACTIVE \[production\]/);
  const live = await fetch(url);
  assert.equal(live.headers.get('x-asef-artifact'), artifact);
  assert.equal(live.headers.get('x-version'), 'one');
  const active = controller.readState().active;
  assert.equal(active.artifactDigest, artifact);
  assert.equal(verifyEnvelope(active, evidenceKey), true);
  assert.equal(verifyEnvelope({ ...active, url: url + '/modified' }, evidenceKey), false);

  writeCandidate({ permitsAnonymous: true, version: 'two' });
  assert.equal((await fetch(url)).headers.get('x-version'), 'one');
  await assert.rejects(command('promote'), /Independent stage acceptance failed: AC-AUTH/);
  assert.equal((await fetch(url)).headers.get('x-asef-artifact'), artifact);
  assert.equal(controller.readState().active.artifactDigest, artifact);

  const qualifyAndApprove = async () => {
    const { stdout } = await command('promote');
    const [, approvalId, candidateDigest] = stdout.match(/APPROVAL REQUIRED (APR-\S+) (sha256:[a-f0-9]{64})/);
    const signed = await command('sign-approval', ['--approval-id', approvalId, '--approver', 'alice']);
    await command('approve', ['--approval-id', approvalId, '--approver', 'alice'], { ASEF_APPROVAL_TOKEN: signed.stdout.trim() });
    return candidateDigest;
  };
  writeCandidate({ routeFailure: true, version: 'bad-cutover' });
  await qualifyAndApprove();
  await assert.rejects(command('promote'), /Production route failed case AC-READY/);
  assert.equal((await fetch(url)).headers.get('x-asef-artifact'), artifact);
  assert.equal(controller.readState().promotion, null);

  writeCandidate({ version: 'two' });
  const secondArtifact = await qualifyAndApprove();
  await command('promote');
  assert.equal((await fetch(url)).headers.get('x-asef-artifact'), secondArtifact);
  await command('rollback');
  assert.equal((await fetch(url)).headers.get('x-asef-artifact'), artifact);

  await command('stop');
  await assert.rejects(fetch(url));
  assert.equal(controller.readState().active, null);
});

test('the production orchestrator carries an approved problem contract through generation and promotion', { timeout: 120000 }, async t => {
  const { AutonomousOrchestrator } = require('../engine/orchestrator/pipeline-manager');
  const { DeploymentManager } = require('../engine/deployment/deployment-manager');
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'asef-factory-work-'));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'asef-factory-control-'));
  const previousDirectory = process.env.ASEF_RELEASE_DIR;
  process.env.ASEF_RELEASE_DIR = root;
  const port = await DeploymentManager.findFreePort();
  const projectId = path.basename(work);
  const cases = [
    { id: 'AC-HEALTH', requirementId: 'REQ-001', path: '/healthz', method: 'GET', status: 200, expectedBody: '{"status":"ok"}' },
    { id: 'AC-READY', requirementId: 'REQ-001', path: '/readyz', method: 'GET', status: 200, expectedBody: '{"ready":true}' },
    { id: 'AC-GREET', requirementId: 'REQ-002', path: '/', method: 'GET', status: 200, expectedBody: 'hello' }
  ];
  fs.writeFileSync(path.join(root, 'contract.json'), JSON.stringify({
    profile: 'node-http-single-host-v1', workspace: work, projectId, environment: 'test-factory',
    port, baseImage: process.env.ASEF_RUNNER_IMAGE, files: ['server.js'], operators: { alice: 'release-director' },
    requirements: [
      { id: 'REQ-001', description: 'The service reports liveness and readiness.' },
      { id: 'REQ-002', description: 'The root endpoint returns a greeting.' }
    ],
    cases
  }));
  for (const name of ['approval.key', 'evidence.key']) {
    fs.writeFileSync(path.join(root, name), crypto.randomBytes(32).toString('hex'), { mode: 0o600 });
  }
  const controller = new ProductionRelease(work, root);
  t.after(async () => {
    if (previousDirectory === undefined) delete process.env.ASEF_RELEASE_DIR;
    else process.env.ASEF_RELEASE_DIR = previousDirectory;
    await controller.stop();
    for (const dir of [work, root]) fs.rmSync(dir, { recursive: true, force: true });
  });

  const sources = {
    'package.json': '{"scripts":{"test":"node --test"}}',
    'server.js': `
      const http = require('node:http');
      const createServer = () => http.createServer((req, res) => {
        if (req.url === '/healthz') return res.end('{"status":"ok"}');
        if (req.url === '/readyz') return res.end('{"ready":true}');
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
  const execute = async ({ stage, prompt }) => {
    assert.match(prompt, /REQ-002/);
    const content = {
      2: '# Architecture\nUse the built-in Node HTTP server.',
      3: '- [ ] **[TASK-01] Implement greeting**\n  - Prerequisites: None\n  - Files: package.json, server.js, tests/hello.test.js\n  - Acceptance Cases: AC-HEALTH, AC-READY, AC-GREET',
      4: Object.entries(sources).map(([file, source]) => ['```filepath:' + file, source, '```'].join('\n')).join('\n'),
      6: 'FROM node:22-bookworm-slim\nUSER node\nEXPOSE 3000\n'
    }[stage.index];
    assert.ok(content, `Unexpected provider dispatch at stage ${stage.index}`);
    return { content, actualBackend: 'direct-llm', usage: { totalTokens: 80 } };
  };
  const options = { backend: 'direct-llm', trustedFixture: false, executorFn: execute, deploymentTarget: 'production' };
  const orchestrator = new AutonomousOrchestrator(work, options);
  const first = await orchestrator.run({ projectId, problemStatement: 'Build a Node.js greeting API without a database.' });
  assert.equal(first.awaitingApproval, true, first.error || JSON.stringify(first.state?.stageOutputs));
  assert.equal(controller.readState().active, null);
  const token = controller.issueToken(first.approvalId, 'alice');
  controller.approve(first.approvalId, 'alice', token);
  const resumed = await new AutonomousOrchestrator(work, options).resume({ deploymentTarget: 'production' });
  assert.equal(resumed.success, true, resumed.error);
  assert.equal(resumed.releaseStatus, 'APPROVED');
  assert.equal(await (await fetch(controller.url)).text(), 'hello');
  assert.equal(resumed.deployment.artifactDigest, controller.readState().active.artifactDigest);
});
