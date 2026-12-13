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
