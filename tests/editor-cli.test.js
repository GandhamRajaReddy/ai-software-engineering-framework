const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { execFile, spawnSync } = require('node:child_process');
const { promisify } = require('node:util');
const runAsync = promisify(execFile);

const sourceCli = path.resolve(__dirname, '../bin/asef.js');

function run(cli, cwd, args, expectedCode = 0) {
  const result = spawnSync(process.execPath, [cli, ...args], {
    cwd, encoding: 'utf8', timeout: 60_000, maxBuffer: 2 * 1024 * 1024
  });
  assert.ifError(result.error);
  assert.equal(result.status, expectedCode, `${args.join(' ')}\n${result.stdout}\n${result.stderr}`);
  return result;
}

function json(cli, cwd, args, expectedCode = 0) {
  return JSON.parse(run(cli, cwd, args, expectedCode).stdout);
}

test('public editor CLI rejects ambiguous arguments before changing a project', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'asef editor arguments '));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  assert.match(run(sourceCli, root, ['editor', '--help']).stdout, /host.*permissions|caller's/s);
  for (const args of [
    ['init', '.', '--editor', '--editor'],
    ['editor', 'start', '--problem', 'one', '--problem-file', 'two'],
    ['editor', 'start', '--problem', 'one', '--problem', 'two'],
    ['editor', 'start', '--unknown', 'one'],
    ['editor', 'check', '--kind', 'test', '--host-observation'],
    ['editor', 'status', '--', 'node'],
    ['editor', 'reopen', '--stage', '8', '--reason', 'invalid']
  ]) run(sourceCli, root, args, 1);
  assert.deepEqual(fs.readdirSync(root), []);
});

test('installed editor CLI preserves instructions and completes a resumable observed workflow', { timeout: 240_000 }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'asef editor CLI website '));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const userRules = '# Existing product rules\nPreserve the site content.\n';
  fs.writeFileSync(path.join(root, 'AGENTS.md'), userRules);
  fs.writeFileSync(path.join(root, 'CLAUDE.md'), '# Existing Claude instructions\n');
  const installed = json(sourceCli, root, ['init', '.', '--editor']);
  assert.equal(installed.mode, 'editor');
  assert.equal(installed.productionQualified, false);
  assert.ok(fs.readFileSync(path.join(root, 'AGENTS.md'), 'utf8').startsWith(userRules));
  const cli = path.join(root, '.asef/framework/bin/asef.js');
  assert.equal(json(cli, root, ['init', '.', '--editor']).frameworkDigest, installed.frameworkDigest);
  const registry = json(cli, root, ['editor', 'capabilities']);
  assert.deepEqual(registry, require('../engine/registries/editor-capabilities').registry);
  run(cli, root, ['editor', 'capabilities', '--profile', 'custom'], 1);

  const goal = 'Build an accessible static greeting page without a backend or external integration.';
  fs.writeFileSync(path.join(root, 'problem.md'), goal);
  fs.writeFileSync(path.join(root, 'index.html'), '<!doctype html><html lang="en"><title>Greeting</title><main><h1>Hello</h1></main></html>\n');
  // These executable fixtures exercise report parsing and workflow gates. The
  // functional case runs Node's real test runner; browser/axe/audit JSON below
  // are explicitly format fixtures, not tool or generated-product qualification.
  fs.writeFileSync(path.join(root, 'check.cjs'), [
    "const fs = require('node:fs'); const assert = require('node:assert/strict');",
    "const kind = process.argv[2];",
    "assert.ok(['build', 'test', 'browser', 'accessibility', 'security'].includes(kind));",
    "assert.match(fs.readFileSync('index.html', 'utf8'), /<h1>Hello<\\/h1>/);",
    "if (fs.existsSync('.asef/editor/fail-' + kind)) process.exit(1);",
    "if (kind === 'build') { fs.mkdirSync('dist', {recursive:true}); fs.copyFileSync('index.html', 'dist/index.html'); }",
    "const timestamp = new Date().toISOString();",
    "if (kind === 'browser') console.log(JSON.stringify({ config:{projects:[{id:'chromium',name:'chromium'}]}, errors:[], stats:{startTime:timestamp,duration:1,expected:1,skipped:0,unexpected:0,flaky:0}, suites:[{title:'fixture',specs:[{id:'fixture-browser',title:'Protocol only',ok:true,tests:[{projectId:'chromium',expectedStatus:'passed',status:'expected',results:[{status:'passed',retry:0,duration:1,startTime:timestamp,errors:[]}]}]}]}] }));",
    "if (kind === 'accessibility') console.log(JSON.stringify({testEngine:{name:'axe-core',version:'4.10.3'},url:'http://127.0.0.1/',timestamp,passes:[{id:'document-title',nodes:[{target:['html']}]}],violations:[],incomplete:[],inapplicable:[]}));",
    "if (kind === 'security') console.log(JSON.stringify({auditReportVersion:2,vulnerabilities:{},metadata:{dependencies:{total:0},vulnerabilities:{info:0,low:0,moderate:0,high:0,critical:0,total:0}}}));"
  ].join('\n'));
  fs.writeFileSync(path.join(root, 'behavior.test.cjs'), [
    "const test=require('node:test'), assert=require('node:assert/strict'), fs=require('node:fs');",
    "test('TEST-001 greeting',()=>{assert.match(fs.readFileSync('index.html','utf8'),/<h1>Hello<\\/h1>/);assert.equal(fs.existsSync('.asef/editor/fail-test'),false);});"
  ].join('\n'));
  const start = json(cli, root, ['editor', 'start', '--problem-file', 'problem.md', '--max-rework-cycles', '1']);
  assert.equal(start.goal, goal);
  assert.equal(start.authority, 'editor-progress');
  assert.equal(start.currentStage, 0);
  const context = () => json(cli, root, ['editor', 'context']);
  const initial = context();
  assert.equal(initial.goal, goal);
  assert.ok(initial.guidance.skills.length > 0);
  assert.ok(initial.guidance.skills.every(skill => fs.existsSync(skill.path) && skill.path.startsWith(path.join(root, '.asef/framework'))));
  assert.equal(initial.handoff.productionReady, false);

  const artifactDir = path.join(root, '.asef/editor/artifacts');
  const writeArtifact = (name, value) => fs.writeFileSync(path.join(artifactDir, name), typeof value === 'string' ? value : JSON.stringify(value, null, 2));
  const checkpointFile = path.join(root, '.asef/editor/checkpoint.json');
  const checkpoint = (stage, additions = {}, expectedCode = 0) => {
    fs.writeFileSync(checkpointFile, JSON.stringify({ schemaVersion: 1, stage,
      summary: `Protocol fixture stage ${stage}`, blockers: [], ...additions }));
    const output = run(cli, root, ['editor', 'checkpoint', '--record', checkpointFile], expectedCode);
    return expectedCode === 0 ? JSON.parse(output.stdout) : output;
  };
  for (let stage = 0; stage <= 3; stage++) {
    const current = context();
    assert.equal(current.currentStage, stage);
    for (const { name } of current.artifacts) {
      if (name === 'tasks.json') continue;
      writeArtifact(name, `# Protocol fixture stage ${stage}\nREQ-001: The static page greets the visitor.\n`);
    }
    if (stage === 2) writeArtifact('architecture.json', { schemaVersion: 1, stack: 'static', profile: 'static-site-v1', capabilities: ['browser'],
      requiredStack: null, existingStack: null, rationale: 'A greeting needs only static HTML.', operations: 'Serve the page from static hosting.' });
    if (stage === 3) writeArtifact('tasks.json', { schemaVersion: 1, requirements: ['REQ-001'], tasks: [{
      id: 'TASK-001', requirementIds: ['REQ-001'], dependsOn: [], files: ['index.html', 'check.cjs', 'behavior.test.cjs'],
      checks: ['node --test --test-reporter=tap behavior.test.cjs'], skills: ['frontend-design'], status: 'pending'
    }] });
    assert.equal(checkpoint(stage).currentStage, stage + 1);
  }
  assert.equal(context().nextTask.id, 'TASK-001');
  writeArtifact('04_patch_contract.md', '# Implemented static fixture\nThe test verifies the workflow, not a model-generated product.\n');
  assert.equal(checkpoint(4, { tasks: [{ id: 'TASK-001', status: 'completed', summary: 'Created the fixture site and check command.' }] }).currentStage, 5);
  const formats = { build: 'build-files', test: 'node-test-tap', browser: 'playwright-json', accessibility: 'axe-json', security: 'npm-audit-json' };
  const check = (kind, expectedCode = 0) => json(cli, root, ['editor', 'check', '--kind', kind,
    '--host-observation', '--report-format', formats[kind], '--report', kind === 'build' ? 'dist' : 'stdout', '--', 'node',
    ...(kind === 'test' ? ['--test', '--test-reporter=tap', 'behavior.test.cjs'] : ['check.cjs', kind])], expectedCode);
  const observations = { build: check('build'), test: check('test') };
  writeArtifact('05_verification_report.md', '# Protocol fixture observations\nBrowser-category records below exercise routing only.\n');
  const mapChecks = () => ({ schemaVersion: 2,
    requirements: [{ id: 'REQ-001', cases: [{ observationId: observations.test.id, caseId: observations.test.report.summary.cases[0].id }] }],
    checks: Object.entries(observations).map(([kind, record]) => ({ kind, observationIds: [record.id] }))
  });
  writeArtifact('verification.json', mapChecks());
  assert.match(checkpoint(5, {}, 1).stderr, /five website checks/);
  assert.equal(json(cli, root, ['editor', 'status']).currentStage, 5);
  assert.equal(checkpoint(5, { blockers: ['Real browser qualification is unavailable in this protocol fixture.'] }).status, 'BLOCKED');

  for (const kind of ['browser', 'accessibility', 'security']) observations[kind] = check(kind);
  writeArtifact('verification.json', mapChecks());
  assert.equal(checkpoint(5).currentStage, 6);
  writeArtifact('06_deployment_plan.md', '# Prepared only\nServe dist using the chosen static host. No deployment was performed.\n');
  assert.equal(checkpoint(6).currentStage, 7);
  writeArtifact('07_delivery_report.md', '# Fixture delivery\nObserved protocol checks passed. No IDE or deployment qualification is claimed.\n');
  const delivery = checkpoint(7);
  assert.equal(delivery.status, 'DELIVERY_RECORDED');
  assert.equal(delivery.verificationStatus, 'EDITOR_CHECKS_PASSED');
  assert.equal(delivery.deploymentStatus, 'DEPLOYMENT_PREPARED');
  assert.equal(delivery.productionReady, false);
  assert.equal(context().handoff.goal, goal);

  assert.equal(delivery.deploymentObservationStatus, 'NOT_DEPLOYED');
  let responseMode = 'valid';
  let pauseWelcome;
  const welcomeHeld = new Promise(resolve => { pauseWelcome = resolve; });
  const server = http.createServer((req, res) => {
    if (responseMode === 'redirect') {
      res.writeHead(302, { Location: '/index.html' }).end();
      return;
    }
    res.setHeader('Content-Type', responseMode === 'wrong-mime' ? 'text/plain' : 'text/html; charset=utf-8');
    if (req.url === '/') {
      res.end(responseMode === 'broken-business-route' ? '<h1>Maintenance</h1>' : fs.readFileSync(path.join(root, 'dist/index.html')));
    } else if (req.url === '/welcome') {
      if (responseMode === 'hold-journey') {
        pauseWelcome(() => res.end('<h1>Welcome to the directory</h1>'));
        return;
      }
      res.end(responseMode === 'broken-journey' ? '<h1>Maintenance</h1>' : '<h1>Welcome to the directory</h1>');
    } else if (req.url === '/index.html') {
      res.end(responseMode === 'wrong-build' ? '<h1>Other release</h1>' : fs.readFileSync(path.join(root, 'dist/index.html')));
    } else {
      res.writeHead(404).end();
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const reviewer = fs.mkdtempSync(path.join(os.tmpdir(), 'asef-review-contract-'));
  t.after(() => fs.rmSync(reviewer, { recursive: true, force: true }));
  const contract = path.join(reviewer, 'deployment.json');
  const value = {
    schemaVersion: 1, target: 'local-staging', origin: `http://127.0.0.1:${server.address().port}`,
    requirementIds: ['REQ-001'], cases: [
      { id: 'AC-GREETING', requirementId: 'REQ-001', path: '/', status: 200, bodyIncludes: '<h1>Hello</h1>' },
      { id: 'AC-WELCOME', requirementId: 'REQ-001', path: '/welcome', status: 200, bodyIncludes: '<h1>Welcome to the directory</h1>' },
      { id: 'AC-NOT-FOUND', requirementId: 'REQ-001', path: '/missing', status: 404 }
    ]
  };
  fs.writeFileSync(contract, JSON.stringify(value));
  const observe = async () => {
    const args = [cli, 'editor', 'observe-deployment', '--contract', contract];
    try {
      const result = await runAsync(process.execPath, args, { cwd: root, timeout: 15000 });
      return { code: 0, receipt: JSON.parse(result.stdout) };
    } catch (error) {
      return { code: error.code, receipt: JSON.parse(error.stdout) };
    }
  };
  const inside = path.join(root, '.asef/editor/unreviewed.json');
  fs.writeFileSync(inside, JSON.stringify(value));
  assert.match(run(cli, root, ['editor', 'observe-deployment', '--contract', inside], 1).stderr, /outside the product workspace/);

  const passing = await observe();
  assert.equal(passing.code, 0);
  assert.equal(passing.receipt.checks.length, 5);
  assert.equal(passing.receipt.productionQualified, false);
  const observed = json(cli, root, ['editor', 'status']);
  assert.equal(observed.deploymentStatus, 'DEPLOYED_OBSERVED');
  assert.equal(observed.deploymentObservation.artifactDigest, passing.receipt.artifactDigest);
  assert.equal(observed.productionReady, false);

  const evidencePath = path.join(root, '.asef/editor/deployment-observation.json');
  const originalReceipt = fs.readFileSync(evidencePath, 'utf8');
  fs.writeFileSync(evidencePath, JSON.stringify({ ...passing.receipt, finishedAt: new Date(Date.now() - 16 * 60000).toISOString() }));
  assert.equal(json(cli, root, ['editor', 'status']).deploymentObservationStatus, 'NOT_DEPLOYED');
  fs.writeFileSync(evidencePath, originalReceipt);
  for (const mode of ['broken-business-route', 'broken-journey', 'wrong-build', 'wrong-mime', 'redirect']) {
    responseMode = mode;
    const failure = await observe();
    assert.equal(failure.code, 1, mode);
    assert.equal(failure.receipt.passed, false, mode);
    assert.equal(json(cli, root, ['editor', 'status']).deploymentObservationStatus, 'NOT_DEPLOYED', mode);
  }
  responseMode = 'hold-journey';
  const earlier = assert.rejects(runAsync(process.execPath,
    [cli, 'editor', 'observe-deployment', '--contract', contract], { cwd: root, timeout: 15000 }),
  /newer deployment observation superseded/);
  const releaseHeldResponse = await welcomeHeld;
  try {
    responseMode = 'broken-journey';
    assert.equal((await observe()).code, 1);
  } finally {
    releaseHeldResponse();
  }
  await earlier;
  assert.equal(json(cli, root, ['editor', 'status']).deploymentObservationStatus, 'NOT_DEPLOYED');
  responseMode = 'valid';
  assert.equal((await observe()).code, 0);

  // A later real failure cannot be hidden by the previously accepted mapping.
  fs.writeFileSync(path.join(root, '.asef/editor/fail-test'), 'fail');
  assert.equal(check('test', 1).passed, false);
  const stale = json(cli, root, ['editor', 'status']);
  assert.equal(stale.status, 'REWORK_REQUIRED');
  assert.equal(stale.deploymentObservationStatus, 'NOT_DEPLOYED');
  assert.equal(json(cli, root, ['editor', 'reopen', '--stage', '5', '--reason', 'Rerun the failed fixture check.']).reworkCycles, 1);
  assert.match(run(cli, root, ['editor', 'reopen', '--stage', '5', '--reason', 'Cannot recreate the allowance.'], 1).stderr, /exhausted/);
  assert.match(run(cli, root, ['editor', 'start', '--problem', 'Replacement goal'], 1).stderr, /original goal/);
  assert.equal(json(cli, root, ['editor', 'status']).goal, goal);
  for (const name of ['pipeline-state.json', 'evidence-registry.json', 'execution-budget.jsonl', '.controller-evidence.key']) {
    assert.equal(fs.existsSync(path.join(root, '.asef', name)), false);
  }
});

test('installed history audit detects deleted binary credentials on other branches without disclosing matches', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'asef-history-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const git = (...args) => {
    const result = spawnSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
      '-c', 'commit.gpgsign=false', ...args], { cwd: root });
    assert.equal(result.status, 0);
  };
  json(sourceCli, root, ['init', '.', '--editor']);
  const cli = path.join(root, '.asef/framework/bin/asef.js');
  const audit = ['editor', 'audit-history'];
  assert.match(run(cli, root, audit, 1).stderr, /Incomplete/);
  git('init', '-b', 'main');
  git('commit', '--allow-empty', '-m', 'clean');
  assert.equal(json(cli, root, audit).passed, true);
  git('switch', '-c', 'old');
  const marker = 'ghp_' + 'q'.repeat(32);
  const filename = 'private-name.bin';
  fs.writeFileSync(path.join(root, filename), '\0' + marker);
  git('add', '-f', filename);
  git('commit', '-m', 'binary fixture');
  git('rm', filename);
  git('commit', '-m', 'remove fixture');
  git('switch', 'main');
  const result = run(cli, root, audit, 1);
  assert.equal(JSON.parse(result.stdout).matchingObjects, 1);
  for (const text of [marker, filename]) assert.ok(!(result.stderr + result.stdout).includes(text));
  git('clone', '--depth=1', '--no-local', '.', 'shallow');
  assert.match(run(cli, root, [...audit, '--dir', 'shallow'], 1).stderr, /Incomplete/);
});
