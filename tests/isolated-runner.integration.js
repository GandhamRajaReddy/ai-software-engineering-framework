const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { createIsolatedTestRunner } = require('../engine/runtime/isolated-test-runner');

test('isolated Node tests get a read-only source snapshot and disposable runtime data', async t => {
  const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'asef-isolation-test-'));
  t.after(() => fs.rmSync(projectDir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(projectDir, '.asef'));
  fs.writeFileSync(path.join(projectDir, '.asef', 'controller-sentinel'), 'controller data');
  fs.writeFileSync(path.join(projectDir, 'project.test.js'), `
    const fs = require('node:fs');
    const test = require('node:test');
    const assert = require('node:assert/strict');
    test('worker boundary', () => {
      assert.equal(process.getuid(), 65534);
      assert.equal(fs.existsSync('/workspace/.asef/controller-sentinel'), false);
      assert.throws(() => fs.writeFileSync('/workspace/marker', 'worker data'));
      fs.writeFileSync('/workspace/.data/scratch', 'worker data');
      assert.equal(fs.existsSync('/var/run/docker.sock'), false);
      assert.deepEqual(Object.keys(require('node:os').networkInterfaces()), ['lo']);
    });
  `);
  const result = await createIsolatedTestRunner()('npm test', { projectDir });
  assert.equal(result.passed, true, result.stderr || result.stdout || result.error);
  assert.match(result.stdout, /^# pass 1$/m);
  assert.equal(fs.existsSync(path.join(projectDir, '.data')), false);
});

test('mock CLI completes its isolated workflow without claiming deployment', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'asef-isolation-cli-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cli = path.resolve(__dirname, '../bin/asef.js');
  const run = spawnSync(process.execPath, [
    cli, 'create', '--dir', dir, '--problem', 'Build a minimal Node.js HTTP JSON API with health checks',
    '--backend', 'mock', '--target', 'none'
  ], { encoding: 'utf8', timeout: 120000 });
  assert.equal(run.status, 0, [run.stdout, run.stderr, run.error?.message].filter(Boolean).join('\n'));
  assert.match(run.stdout, /DEPLOYMENT STATUS: NOT DEPLOYED/);
  assert.match(run.stdout, /RELEASE STATUS: SIMULATION COMPLETE/);

  const promotion = spawnSync(process.execPath, [
    cli, 'pipeline', 'resume', '--dir', dir, '--backend', 'mock', '--target', 'production'
  ], { encoding: 'utf8', timeout: 30000 });
  assert.equal(promotion.status, 1);
  assert.match(promotion.stdout, /DEPLOYMENT STATUS: NOT DEPLOYED/);
  assert.match(promotion.stderr, /Resume cannot change the original deploymentTarget/);
});

test('installed editor CLI preflights a reviewed static profile and records actual isolated Node tests', t => {
  const boundary = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'asef-editor-isolated-')));
  t.after(() => fs.rmSync(boundary, { recursive: true, force: true }));
  const project = path.join(boundary, 'product');
  fs.mkdirSync(project);
  const marker = path.join(boundary, 'outside.txt');
  fs.writeFileSync(marker, 'reviewer-only test value');
  const sourceCli = path.resolve(__dirname, '../bin/asef.js');
  const cli = path.join(project, '.asef/framework/bin/asef.js');
  function run(bin, args, env = process.env) {
    const result = spawnSync(process.execPath, [bin, ...args], { cwd: project, env, encoding: 'utf8', timeout: 25000 });
    assert.ifError(result.error);
    return result;
  }
  assert.equal(run(sourceCli, ['init', '.', '--editor']).status, 0);
  const contract = path.join(boundary, 'reviewer.json');
  fs.writeFileSync(contract, JSON.stringify({
    schemaVersion: 1, profile: 'static-site-v1', buildDirectory: 'dist',
    runnerImage: process.env.ASEF_RUNNER_IMAGE, requirementIds: ['REQ-001'], cases: [
      { id: 'AC-TITLE', requirementId: 'REQ-001', file: 'index.html', assertion: 'contains', text: '<h1>Greetings</h1>' },
      { id: 'AC-PRIVATE', requirementId: 'REQ-001', file: 'private.txt', assertion: 'absent' }
    ]
  }));
  const args = ['editor', 'start', '--problem', 'A standalone static greeting', '--acceptance-contract', contract];
  const rejected = run(cli, args, { ...process.env, ASEF_RUNNER_IMAGE: '' });
  assert.equal(rejected.status, 1);
  assert.match(rejected.stderr, /image pinned in the reviewer contract/);
  assert.equal(fs.existsSync(path.join(project, '.asef/editor/workflow.json')), false);
  const started = run(cli, args);
  assert.equal(started.status, 0, started.stderr);
  assert.equal(JSON.parse(started.stdout).acceptancePolicy.profile, 'static-site-v1');

  fs.writeFileSync(path.join(project, '.env.local'), 'FIXTURE=private');
  fs.writeFileSync(path.join(project, 'boundary.test.cjs'), `
    const { test } = require('node:test');
    const assert = require('node:assert/strict');
    const fs = require('node:fs');
    test('sandbox hides reviewer and private inputs', () => {
      assert.equal(process.getuid(), 65534);
      assert.equal(fs.existsSync(${JSON.stringify(marker)}), false);
      assert.equal(fs.existsSync('/workspace/.env.local'), false);
      assert.equal(fs.existsSync('/workspace/.asef'), false);
      assert.equal(fs.existsSync('/var/run/docker.sock'), false);
      assert.throws(() => fs.writeFileSync('/workspace/check-output.txt', 'synthetic'));
      assert.deepEqual(Object.keys(require('node:os').networkInterfaces()), ['lo']);
    });
  `);
  const base = ['editor', 'check', '--kind', 'test', '--isolated', '--report-format', 'node-test-tap'];
  const observed = run(cli, [...base, '--', 'node', '--test', 'boundary.test.cjs']);
  assert.equal(observed.status, 0, observed.stderr || observed.stdout);
  const evidence = JSON.parse(observed.stdout);
  assert.equal(evidence.authority, 'editor-isolated-node-observation');
  assert.equal(evidence.runnerImage, process.env.ASEF_RUNNER_IMAGE);
  assert.match(evidence.snapshotTreeHash, /^[a-f0-9]{64}$/);
  assert.equal(evidence.productionQualified, false);
  assert.equal(evidence.report.summary.cases[0].status, 'passed');
  const unsupported = run(cli, [...base, '--', 'npm', 'install']);
  assert.equal(unsupported.status, 1);
  assert.match(unsupported.stderr, /only Node built-in tests/);
});
