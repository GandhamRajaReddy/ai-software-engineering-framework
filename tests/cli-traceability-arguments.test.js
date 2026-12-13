const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const cli = path.resolve(__dirname, '../bin/asef.js');
const malformed = [
  ['missing value', ['--traceability-contract']],
  ['empty value', ['--traceability-contract', '']],
  ['blank value', ['--traceability-contract', '   ']],
  ['next option as value', ['--traceability-contract', '--require-requirement-coverage']],
  ['duplicate option', ['--traceability-contract', 'first.json', '--traceability-contract', 'second.json']],
  ['unsupported inline syntax', ['--traceability-contract=contract.json']]
];

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'asef-cli-traceability-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const projectDir = path.join(root, 'project');
  fs.mkdirSync(projectDir);
  fs.writeFileSync(path.join(projectDir, 'harmless.cjs'),
    "require('node:fs').writeFileSync('command-ran', 'executed');\n");
  const env = { ...process.env, NODE_ENV: 'test', ASEF_ALLOW_HOST_VERIFIER: 'true' };
  delete env.ASEF_RUNNER_IMAGE;
  const run = args => spawnSync(process.execPath, [cli, ...args], {
    cwd: root, env, encoding: 'utf8', timeout: 15000, windowsHide: true
  });
  return { root, projectDir, run };
}

for (const command of ['verify', 'create', 'gate-check']) {
  for (const [name, flags] of malformed) {
    test(`${command} rejects traceability ${name} before executing work`, t => {
      const { root, projectDir, run } = fixture(t);
      const output = path.join(root, 'new-workspace');
      const base = command === 'verify'
        ? ['verify', 'node harmless.cjs', '--dir', projectDir, '--host-fixture']
        : command === 'create'
          ? ['create', '--problem', 'Build a greeting program', '--dir', output,
            '--backend', 'not-a-backend', '--target', 'none']
          : ['gate-check', projectDir];
      const result = run([...base, ...flags]);
      assert.equal(result.error, undefined);
      assert.notEqual(result.status, 0, result.stdout);
      assert.match(result.stderr, /--traceability-contract.*(?:non-empty path|only once|separate path)/);
      assert.equal(fs.existsSync(path.join(projectDir, 'command-ran')), false,
        'A malformed acceptance option must not fall through to ordinary verification.');
      assert.equal(fs.existsSync(output), false,
        'Invalid acceptance arguments must be rejected before workspace initialization.');
      assert.doesNotMatch(result.stdout, /Evaluating 7 Production Readiness Release Gates/);
    });
  }
}

test('an omitted acceptance option preserves explicit trusted fixture verification', t => {
  const { projectDir, run } = fixture(t);
  const result = run(['verify', 'node harmless.cjs', '--dir', projectDir, '--host-fixture']);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.readFileSync(path.join(projectDir, 'command-ran'), 'utf8'), 'executed');
});

test('a supplied acceptance contract still rejects trusted host fixture execution', t => {
  const { projectDir, run } = fixture(t);
  const result = run(['verify', 'node harmless.cjs', '--dir', projectDir,
    '--host-fixture', '--traceability-contract', 'contract.json']);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /traceability cannot use a host fixture/);
  assert.equal(fs.existsSync(path.join(projectDir, 'command-ran')), false);
});
