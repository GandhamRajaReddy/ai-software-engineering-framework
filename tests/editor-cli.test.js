const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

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

test('installed editor CLI preserves instructions and completes a resumable observed workflow', { timeout: 240_000 }, t => {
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

  const goal = 'Build an accessible static greeting page without a backend or external integration.';
  fs.writeFileSync(path.join(root, 'problem.md'), goal);
  fs.writeFileSync(path.join(root, 'index.html'), '<!doctype html><html lang="en"><title>Greeting</title><main><h1>Hello</h1></main></html>\n');
  // These executable fixtures exercise observation routing and workflow gates.
  // They deliberately do not claim to qualify a browser or accessibility tool.
  fs.writeFileSync(path.join(root, 'check.cjs'), [
    "const fs = require('node:fs'); const assert = require('node:assert/strict');",
    "const kind = process.argv[2];",
    "assert.ok(['build', 'test', 'browser', 'accessibility', 'security'].includes(kind));",
    "assert.match(fs.readFileSync('index.html', 'utf8'), /<h1>Hello<\\/h1>/);",
    "if (fs.existsSync('.asef/editor/fail-' + kind)) process.exit(1);",
    "if (kind === 'build') { fs.mkdirSync('dist', {recursive:true}); fs.copyFileSync('index.html', 'dist/index.html'); }",
    "console.log('Protocol fixture assertions passed: ' + kind);"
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
    if (stage === 3) writeArtifact('tasks.json', { schemaVersion: 1, requirements: ['REQ-001'], tasks: [{
      id: 'TASK-001', requirementIds: ['REQ-001'], dependsOn: [], files: ['index.html', 'check.cjs'],
      checks: ['node check.cjs test'], skills: ['frontend-design'], status: 'pending'
    }] });
    assert.equal(checkpoint(stage).currentStage, stage + 1);
  }
  assert.equal(context().nextTask.id, 'TASK-001');
  writeArtifact('04_patch_contract.md', '# Implemented static fixture\nThe test verifies the workflow, not a model-generated product.\n');
  assert.equal(checkpoint(4, { tasks: [{ id: 'TASK-001', status: 'completed', summary: 'Created the fixture site and check command.' }] }).currentStage, 5);
  const check = (kind, expectedCode = 0) => json(cli, root, ['editor', 'check', '--kind', kind,
    '--host-observation', '--', 'node', 'check.cjs', kind], expectedCode);
  const observations = { build: check('build'), test: check('test') };
  writeArtifact('05_verification_report.md', '# Protocol fixture observations\nBrowser-category records below exercise routing only.\n');
  const mapChecks = () => ({ schemaVersion: 1,
    requirements: [{ id: 'REQ-001', observationIds: [observations.test.id] }],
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

  // A later real failure cannot be hidden by the previously accepted mapping.
  fs.writeFileSync(path.join(root, '.asef/editor/fail-test'), 'fail');
  assert.equal(check('test', 1).passed, false);
  assert.equal(json(cli, root, ['editor', 'status']).status, 'REWORK_REQUIRED');
  assert.equal(json(cli, root, ['editor', 'reopen', '--stage', '5', '--reason', 'Rerun the failed fixture check.']).reworkCycles, 1);
  assert.match(run(cli, root, ['editor', 'reopen', '--stage', '5', '--reason', 'Cannot recreate the allowance.'], 1).stderr, /exhausted/);
  assert.match(run(cli, root, ['editor', 'start', '--problem', 'Replacement goal'], 1).stderr, /original goal/);
  assert.equal(json(cli, root, ['editor', 'status']).goal, goal);
  for (const name of ['pipeline-state.json', 'evidence-registry.json', 'execution-budget.jsonl', '.controller-evidence.key']) {
    assert.equal(fs.existsSync(path.join(root, '.asef', name)), false);
  }
});
