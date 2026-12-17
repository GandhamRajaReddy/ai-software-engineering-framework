const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { installEditorProject } = require('../engine/editor/installer');
const { observeEditorCommand, readEditorObservations, computeEditorSourceHash } = require('../engine/editor/observations');

function project(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'asef editor checks '));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  installEditorProject(dir);
  fs.writeFileSync(path.join(dir, 'app.js'), 'module.exports = 42;\n');
  return dir;
}

test('editor checks require explicit host observation and cannot mint controller evidence', async t => {
  const dir = project(t);
  await assert.rejects(observeEditorCommand(dir, { kind: 'test', argv: ['node', '-e', 'process.exit(0)'] }), /host.observation/i);
  assert.equal(fs.existsSync(path.join(dir, '.asef/editor/observations')), false);
  const record = await observeEditorCommand(dir, { kind: 'test', hostObservation: true,
    argv: ['node', '--test', 'test.cjs'] });
  assert.equal(record.passed, false);
  assert.equal(record.authority, 'editor-host-observation');
  assert.equal(record.productionQualified, false);
  assert.equal(fs.existsSync(path.join(dir, '.asef/evidence-registry.json')), false);
  assert.equal(fs.existsSync(path.join(dir, '.asef/pipeline-state.json')), false);
});

test('actual passing output is captured shell-free and source changes stale the observation', async t => {
  const dir = project(t);
  const literal = 'quoted value; echo injected $(false)';
  const record = await observeEditorCommand(dir, { kind: 'test', hostObservation: true,
    argv: ['node', '-e', 'process.stdout.write(process.argv[1])', literal] });
  assert.equal(record.passed, true);
  assert.equal(record.exitCode, 0);
  assert.equal(fs.readFileSync(path.join(dir, record.stdoutPath), 'utf8'), literal);
  assert.equal(readEditorObservations(dir)[0].passed, true);
  fs.writeFileSync(path.join(dir, 'app.js'), 'module.exports = 43;\n');
  const stale = readEditorObservations(dir)[0];
  assert.equal(stale.stale, true);
  assert.equal(stale.passed, false);
  assert.equal(stale.recordedPassed, true);
});

test('a failed later attempt supersedes a previous pass for the same check', async t => {
  const dir = project(t);
  fs.writeFileSync(path.join(dir, 'check.cjs'),
    "process.exit(require('node:fs').existsSync('.asef/editor/fail') ? 1 : 0);\n");
  const options = { kind: 'test', hostObservation: true, argv: ['node', 'check.cjs'] };
  const first = await observeEditorCommand(dir, options);
  assert.equal(first.passed, true);
  fs.writeFileSync(path.join(dir, '.asef/editor/fail'), 'fail');
  const second = await observeEditorCommand(dir, options);
  assert.equal(second.passed, false);
  const records = readEditorObservations(dir);
  assert.equal(records.find(item => item.id === first.id).superseded, true);
  assert.equal(records.find(item => item.id === first.id).passed, false);
  assert.equal(records.find(item => item.id === second.id).exitCode, 1);
  fs.unlinkSync(path.join(dir, `.asef/editor/observations/${second.id}.json`));
  const removed = readEditorObservations(dir);
  assert.equal(removed.find(item => item.id === first.id).passed, false);
  assert.equal(removed.find(item => item.id === second.id).status, 'MISSING');
  fs.unlinkSync(path.join(dir, '.asef/editor/fail'));
  const retry = await observeEditorCommand(dir, options);
  assert.equal(retry.passed, true);
  assert.equal(readEditorObservations(dir).find(item => item.id === second.id).superseded, true);
});

test('timeouts and incomplete output cannot count as passing editor checks', async t => {
  const dir = project(t);
  const timed = await observeEditorCommand(dir, { kind: 'browser', hostObservation: true, timeoutMs: 100,
    argv: ['node', '-e', 'setInterval(() => {}, 1000)'] });
  assert.equal(timed.passed, false);
  assert.equal(timed.exitCode, 124);
  const overflow = await observeEditorCommand(dir, { kind: 'test', hostObservation: true,
    argv: ['node', '-e', "process.stdout.write('x'.repeat(2 * 1024 * 1024))"] });
  assert.equal(overflow.passed, false);
  assert.equal(overflow.outputExceeded, true);
});

test('checks strip provider credentials and reject changing their own source inputs', async t => {
  const dir = project(t);
  const old = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = 'test-fixture-private-value';
  t.after(() => { if (old === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = old; });
  const clean = await observeEditorCommand(dir, { kind: 'test', hostObservation: true,
    argv: ['node', '-e', "process.stdout.write(process.env.OPENAI_API_KEY || 'absent')"] });
  assert.equal(fs.readFileSync(path.join(dir, clean.stdoutPath), 'utf8'), 'absent');
  const mutation = await observeEditorCommand(dir, { kind: 'test', hostObservation: true,
    argv: ['node', '-e', "require('node:fs').writeFileSync('app.js', 'changed')"] });
  assert.equal(mutation.passed, false);
  assert.equal(mutation.inputChanged, true);
});

test('credential arguments are rejected before dispatch or observation history is written', async t => {
  const dir = project(t);
  const synthetic = 'SYNTHETIC_AUDIT_VALUE';
  for (const args of [
    ['--api-key', synthetic], ['--token', synthetic], ['--password', synthetic],
    [`--api-key=${synthetic}`], [`--access-token=${synthetic}`],
    ['--authorization', synthetic], ['Authorization: Bearer ' + synthetic],
    ['Bearer ' + synthetic], ['https://fixture-user:' + synthetic + '@example.invalid']
  ]) {
    await assert.rejects(observeEditorCommand(dir, { kind: 'test', hostObservation: true,
      argv: ['node', '-e', 'process.exit(0)', '--', ...args] }), error => {
      assert.match(error.message, /arguments.*credentials/i);
      assert.equal(error.message.includes(synthetic), false);
      return true;
    });
  }
  assert.equal(fs.existsSync(path.join(dir, '.asef/editor/observations')), false);
  assert.equal(fs.existsSync(path.join(dir, '.asef/editor/observation-sequence.json')), false);
});

test('timeout settles when a detached descendant retains output pipes without claiming cleanup', {
  skip: process.platform === 'win32' ? 'Reproduces POSIX detached process-group pipe inheritance.' : false
}, async t => {
  const dir = project(t);
  const pidFile = path.join(dir, '.asef/editor/retained-pipe.pid');
  const cleanup = () => {
    if (fs.existsSync(pidFile)) {
      const pid = Number(fs.readFileSync(pidFile, 'utf8'));
      if (Number.isSafeInteger(pid) && pid > 0) {
        try { process.kill(-pid, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
      }
    }
  };
  t.after(cleanup);
  const code = "const cp=require('node:child_process');const fs=require('node:fs');" +
    "const child=cp.spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{detached:true,stdio:'inherit'});" +
    "fs.writeFileSync('.asef/editor/retained-pipe.pid',String(child.pid));child.unref();process.exit(0);";
  let guard;
  const deadline = new Promise((resolve, reject) => {
    guard = setTimeout(() => { cleanup(); reject(new Error('Observation did not settle within its bounded termination grace.')); }, 8000);
  });
  try {
    const record = await Promise.race([deadline, observeEditorCommand(dir, {
      kind: 'browser', hostObservation: true, timeoutMs: 3000, argv: ['node', '-e', code]
    })]);
    assert.equal(fs.existsSync(pidFile), true, 'detached child must actually have started');
    assert.equal(record.exitCode, 124);
    assert.equal(record.passed, false);
    assert.equal(record.cleanupUncertain, true);
    assert.equal(record.outputIncomplete, true);
    assert.equal(readEditorObservations(dir).find(item => item.id === record.id).passed, false);
  } finally { clearTimeout(guard); cleanup(); }
});

test('build output is distinct from source freshness and captured logs are validated', async t => {
  const dir = project(t);
  const before = computeEditorSourceHash(dir);
  const build = await observeEditorCommand(dir, { kind: 'build', hostObservation: true,
    argv: ['node', '-e', "const fs = require('node:fs'); fs.mkdirSync('dist'); fs.writeFileSync('dist/index.html', '<h1>Hello</h1>'); console.log('built')"] });
  assert.equal(build.passed, true);
  assert.equal(computeEditorSourceHash(dir), before);
  fs.writeFileSync(path.join(dir, build.stdoutPath), 'tampered');
  assert.throws(() => readEditorObservations(dir), /observation|digest|modified/i);
});

test('managed observation destinations reject symlink and hardlink substitution', async t => {
  const dir = project(t);
  const record = await observeEditorCommand(dir, { kind: 'test', hostObservation: true, argv: ['node', '-e', 'process.exit(0)'] });
  const original = path.join(dir, record.stdoutPath);
  const outside = path.join(dir, 'outside.log');
  fs.writeFileSync(outside, 'sentinel');
  fs.unlinkSync(original);
  fs.linkSync(outside, original);
  assert.throws(() => readEditorObservations(dir), /link|regular|private|observation/i);
  assert.equal(fs.readFileSync(outside, 'utf8'), 'sentinel');
});

test('a real Node test execution produces retained case IDs while a zero-test command cannot qualify', async t => {
  const dir = project(t);
  fs.writeFileSync(path.join(dir, 'behavior.test.cjs'), "const test = require('node:test'); const assert = require('node:assert/strict');\ntest('TEST-001 exported behavior', () => assert.equal(require('./app'),42));\n");
  const valid = await observeEditorCommand(dir, { kind: 'test', hostObservation: true,
    reportFormat: 'node-test-tap', report: 'stdout', argv: ['node', '--test', '--test-reporter=tap', 'behavior.test.cjs'] });
  assert.equal(valid.passed, true, valid.reportError);
  assert.equal(valid.report.summary.cases[0].id, 'node:TEST-001 exported behavior');
  assert.equal(readEditorObservations(dir).find(record => record.id === valid.id).passed, true);
  const noop = await observeEditorCommand(dir, { kind: 'test', hostObservation: true,
    reportFormat: 'node-test-tap', report: 'stdout', argv: ['node', '-e', 'process.exit(0)'] });
  assert.equal(noop.exitCode, 0);
  assert.equal(noop.passed, false);
  assert.match(noop.reportError, /report|TAP/i);
  fs.writeFileSync(path.join(dir, valid.report.path), 'modified');
  assert.throws(() => readEditorObservations(dir), /report.*digest|modified/i);
});

test('real nested Node test suites preserve unique hierarchical execution IDs', async t => {
  const dir = project(t);
  fs.writeFileSync(path.join(dir, 'nested.test.cjs'), "const {describe,it}=require('node:test'); const assert=require('node:assert/strict'); describe('Suite A',()=>{it('TEST-001 value',()=>assert.equal(42,42));});\n");
  const record = await observeEditorCommand(dir, { kind: 'test', hostObservation: true,
    reportFormat: 'node-test-tap', report: 'stdout', argv: ['node', '--test', '--test-reporter=tap', 'nested.test.cjs'] });
  assert.equal(record.passed, true, record.reportError);
  assert.deepEqual(record.report.summary.cases.map(item => item.id), ['node:Suite A > TEST-001 value']);
});

test('fresh tool reports are required and report category, unsafe paths and links fail closed', async t => {
  const dir = project(t);
  fs.mkdirSync(path.join(dir, 'test-results'));
  const raw = JSON.stringify({ auditReportVersion: 2, vulnerabilities: {}, metadata: {
    vulnerabilities: { info: 0, low: 0, moderate: 0, high: 0, critical: 0, total: 0 }, dependencies: { total: 0 }
  } });
  const filename = path.join(dir, 'test-results', 'audit.json'); fs.writeFileSync(filename, raw);
  const stale = await observeEditorCommand(dir, { kind: 'security', hostObservation: true,
    reportFormat: 'npm-audit-json', report: 'test-results/audit.json', argv: ['node', '-e', 'process.exit(0)'] });
  assert.equal(stale.passed, false);
  assert.match(stale.reportError, /fresh/i);
  await assert.rejects(observeEditorCommand(dir, { kind: 'browser', hostObservation: true,
    reportFormat: 'node-test-tap', report: 'stdout', argv: ['node', '-e', 'process.exit(0)'] }), /category/);
  await assert.rejects(observeEditorCommand(dir, { kind: 'security', hostObservation: true,
    reportFormat: 'npm-audit-json', report: '../outside.json', argv: ['node', '-e', 'process.exit(0)'] }), /reports|path/i);
  fs.linkSync(filename, path.join(dir, 'test-results', 'linked.json'));
  await assert.rejects(observeEditorCommand(dir, { kind: 'security', hostObservation: true,
    reportFormat: 'npm-audit-json', report: 'test-results/linked.json', argv: ['node', '-e', 'process.exit(0)'] }), /unlinked|regular|link/i);
});

for (const directory of ['dist', 'frontend/dist']) test(directory + ' build report binds actual newly produced outputs and later output changes invalidate it', async t => {
  const dir = project(t);
  const options = { kind: 'build', hostObservation: true, reportFormat: 'build-files', report: directory,
    argv: ['node', '-e', "const fs=require('node:fs'); fs.mkdirSync(process.argv[1],{recursive:true}); fs.writeFileSync(process.argv[1]+'/index.html','<h1>Hello</h1>');", directory] };
  const built = await observeEditorCommand(dir, options);
  assert.equal(built.passed, true, built.reportError);
  assert.equal(built.report.summary.cases[0].id, `build:${directory}/index.html`);
  assert.equal(readEditorObservations(dir)[0].passed, true);
  const noop = await observeEditorCommand(dir, { ...options, argv: ['node', '-e', 'process.exit(0)'] });
  assert.equal(noop.passed, false);
  assert.match(noop.reportError, /fresh output/i);
  fs.writeFileSync(path.join(dir, directory, 'index.html'), '<h1>unverified output</h1>');
  const changed = readEditorObservations(dir).find(record => record.id === built.id);
  assert.equal(changed.passed, false);
  assert.equal(changed.reportStale, true);
});

test('copied build outputs with preserved timestamps qualify only when the command produces an output', async t => {
  const dir = project(t);
  const source = path.join(dir, 'index.html');
  const oldTime = new Date('2000-01-01T00:00:00Z');
  fs.writeFileSync(source, '<h1>Copied build</h1>');
  fs.utimesSync(source, oldTime, oldTime);
  const options = { kind: 'build', hostObservation: true, reportFormat: 'build-files', report: 'dist' };
  const copied = await observeEditorCommand(dir, { ...options, argv: ['node', '-e',
    "const fs=require('node:fs'); const source=fs.statSync('index.html'); fs.mkdirSync('dist'); " +
    "fs.copyFileSync('index.html','dist/index.html'); fs.utimesSync('dist/index.html',source.atime,source.mtime);"
  ] });
  assert.equal(copied.exitCode, 0);
  assert.equal(fs.statSync(path.join(dir, 'dist/index.html')).mtimeMs, oldTime.getTime());
  assert.equal(copied.passed, true, copied.reportError);
  assert.equal(readEditorObservations(dir).find(record => record.id === copied.id).passed, true);
  const unchanged = await observeEditorCommand(dir, { ...options, argv: ['node', '-e', 'process.exit(0)'] });
  assert.equal(unchanged.passed, false);
  assert.match(unchanged.reportError, /fresh output/i);
});

test('deleting one preexisting output cannot qualify an unchanged remaining build', async t => {
  const dir = project(t);
  fs.mkdirSync(path.join(dir, 'dist'));
  fs.writeFileSync(path.join(dir, 'dist/index.html'), '<h1>Unchanged</h1>');
  fs.writeFileSync(path.join(dir, 'dist/obsolete.js'), 'obsolete');
  const deleted = await observeEditorCommand(dir, { kind: 'build', hostObservation: true,
    reportFormat: 'build-files', report: 'dist', argv: ['node', '-e', "require('node:fs').unlinkSync('dist/obsolete.js');"] });
  assert.equal(deleted.exitCode, 0);
  assert.equal(deleted.passed, false);
  assert.match(deleted.reportError, /fresh output/i);
});

test('a freshly copied old axe report and credential-bearing report cannot qualify', async t => {
  const dir = project(t);
  const value = { testEngine: { name: 'axe-core', version: '4.10.3' }, url: 'http://127.0.0.1/',
    timestamp: '2000-01-01T00:00:00Z', passes: [{ id: 'document-title', nodes: [{ target: ['html'] }] }],
    violations: [], incomplete: [], inapplicable: [] };
  fs.writeFileSync(path.join(dir, 'report.cjs'), `console.log(JSON.stringify(${JSON.stringify(value)}));\n`);
  const result = await observeEditorCommand(dir, { kind: 'accessibility', hostObservation: true,
    reportFormat: 'axe-json', report: 'stdout', argv: ['node', 'report.cjs'] });
  assert.equal(result.passed, false);
  assert.match(result.reportError, /timestamp.*outside/i);
  // A synthetic credential is emitted by the child, not exposed in argument history.
  fs.writeFileSync(path.join(dir, 'report.cjs'), "console.log('TAP version 13\\n# Subtest: secret\\nok 1 - secret\\n  ---\\n  type: test\\n  ...\\n1..1\\n# tests 1\\n# suites 0\\n# pass 1\\n# fail 0\\n# cancelled 0\\n# skipped 0\\n# todo 0\\n# duration_ms 1\\n# Authorization: Bearer SYNTHETIC_TEST_SECRET');\n");
  const secret = await observeEditorCommand(dir, { kind: 'test', hostObservation: true,
    reportFormat: 'node-test-tap', report: 'stdout', argv: ['node', 'report.cjs'] });
  assert.equal(secret.passed, false);
  assert.match(secret.reportError, /sensitive/i);
  assert.equal(secret.report, null);
  assert.equal(fs.readFileSync(path.join(dir, secret.stdoutPath), 'utf8').includes('SYNTHETIC_TEST_SECRET'), false);
});

test('additional files in an observed build invalidate its exact output manifest', async t => {
  const dir = project(t);
  const built = await observeEditorCommand(dir, { kind: 'build', hostObservation: true, reportFormat: 'build-files', report: 'dist',
    argv: ['node', '-e', "const fs=require('node:fs');fs.mkdirSync('dist');fs.writeFileSync('dist/index.html','Hello');"] });
  assert.equal(built.passed, true, built.reportError);
  fs.writeFileSync(path.join(dir, 'dist/extra.js'), 'unverified');
  assert.equal(readEditorObservations(dir)[0].reportStale, true);
});

test('build output traversal bounds empty-directory nesting and rejects private config files', async t => {
  const dir = project(t);
  fs.mkdirSync(path.join(dir, 'dist'));
  let directory = path.join(dir, 'dist');
  for (let index = 0; index < 34; index++) { directory = path.join(directory, 'd'); fs.mkdirSync(directory); }
  await assert.rejects(observeEditorCommand(dir, { kind: 'build', hostObservation: true, reportFormat: 'build-files', report: 'dist',
    argv: ['node', '-e', 'process.exit(0)'] }), /depth.*bound/i);
  fs.rmSync(path.join(dir, 'dist'), { recursive: true });
  const privateOutput = await observeEditorCommand(dir, { kind: 'build', hostObservation: true, reportFormat: 'build-files', report: 'dist',
    argv: ['node', '-e', "const fs=require('node:fs');fs.mkdirSync('dist');fs.writeFileSync('dist/.npmrc','registry=https://example.invalid');"] });
  assert.equal(privateOutput.passed, false);
  assert.match(privateOutput.reportError, /private|credential/i);
});

test('JUnit must bind the direct pytest output path and runtime probes must use the pinned invocation', async t => {
  const dir = project(t);
  const config = { kind: 'test', hostObservation: true, reportFormat: 'junit-xml', report: 'test-results/check.xml' };
  await assert.rejects(observeEditorCommand(dir, { ...config, argv: ['python', '-m', 'pytest', '--junitxml=test-results/other.xml'] }), /Bind/);
  await assert.rejects(observeEditorCommand(dir, { ...config, argv: ['node', 'convert.js'] }), /direct Python/);
  await assert.rejects(observeEditorCommand(dir, { ...config, reportFormat: 'django-runtime-json',
    argv: ['python', '-I', 'fake.py', '--runtime'] }), /direct Python/);
});

test('observation preflight waits for atomic lock publication but refuses persistent aliases', async t => {
  const dir = project(t);
  const lock = path.join(dir, '.asef/editor/observations.lock');
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  const temporary = lock + '.tmp.test';
  const owner = JSON.stringify({ pid: process.pid, token: 'test' });
  fs.writeFileSync(temporary, owner);
  const run = () => observeEditorCommand(dir, { kind: 'test', hostObservation: true,
    argv: ['node', '-e', 'process.exit(0)'] });
  fs.linkSync(temporary, lock);
  await assert.rejects(run(), /lock.*links/);
  assert.equal(fs.readFileSync(temporary, 'utf8'), owner);
  assert.equal(fs.statSync(lock).nlink, 2);
  // Finish publishing and releasing while a second check is waiting.
  const pending = run();
  fs.unlinkSync(temporary);
  fs.unlinkSync(lock);
  assert.equal((await pending).passed, true);
  assert.equal(readEditorObservations(dir).length, 1);
});

test('credential markers in logs, reports and binary build outputs block evidence without leaking', async t => {
  const dir = project(t);
  const marker = 'redis://user:' + 'synthetic-value@localhost';
  const run = args => observeEditorCommand(dir, { hostObservation: true, argv: ['node', 'probe.js'], ...args });
  fs.writeFileSync(path.join(dir, 'probe.js'), `console.error('${marker}'); console.log('${marker}');`);
  const record = await run({ kind: 'test', reportFormat: 'node-test-tap', report: 'stdout' });
  assert.equal(record.passed, false);
  assert.equal(record.error, 'sensitive-output');
  assert.match(record.reportError, /sensitive/);
  for (const file of [record.stdoutPath, record.stderrPath]) {
    assert.equal(fs.readFileSync(path.join(dir, file), 'utf8'), '[REDACTED]');
  }
  fs.writeFileSync(path.join(dir, 'probe.js'), `require('fs').mkdirSync('dist'); require('fs').writeFileSync('dist/data.bin', '\\0${marker}');`);
  const build = await run({ kind: 'build', reportFormat: 'build-files', report: 'dist' });
  assert.equal(build.passed, false);
  assert.match(build.reportError, /credential/);
  assert.ok(!JSON.stringify([record, build]).includes(marker));
});

test('nested builds reject unapproved roots and traversal before execution', async t => {
  const dir = project(t);
  for (const report of ['.asef/dist', 'node_modules/dist', 'frontend/src', 'frontend/../dist', 'frontend/dist/../src']) {
    await assert.rejects(observeEditorCommand(dir, {
      kind: 'build', hostObservation: true, reportFormat: 'build-files', report,
      argv: ['node', '-e', 'process.exit(0)']
    }), /supported generated output directory|Unsafe report path/);
  }
});
