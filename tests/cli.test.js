const test = require('node:test');
const assert = require('node:assert/strict');
const { checkReleaseGate } = require('../cli/release-gate-checker');
const path = require('path');
const fs = require('node:fs');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
const { LifecycleController, PIPELINE_STATES } = require('../engine/orchestrator/lifecycle-controller');

const cli = path.resolve(__dirname, '../bin/asef.js');

function workspace(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'asef-cli-routing-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function run(dir, args) {
  const result = spawnSync(process.execPath, [cli, ...args, '--dir', dir], {
    cwd: dir, encoding: 'utf8', timeout: 15000, windowsHide: true
  });
  assert.equal(result.error, undefined);
  return result;
}

function contents(dir) {
  const files = {};
  function visit(current) {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const filename = path.join(current, entry.name);
      if (entry.isDirectory()) visit(filename);
      else files[path.relative(dir, filename)] = fs.readFileSync(filename).toString('base64');
    }
  }
  visit(dir);
  return files;
}

test('checkReleaseGate evaluates framework root successfully', () => {
  const rootDir = path.resolve(__dirname, '..');
  const gateResult = checkReleaseGate(rootDir, {
    testsPassed: true,
    requirementsPassed: true,
    reviewPassed: true,
    deployReady: true,
    manifestPassed: true
  });

  assert.equal(gateResult.isProductionReady, true);
  assert.equal(gateResult.totalScore, 100);
});

test('checkReleaseGate blocks production when test evidence is missing', () => {
  const rootDir = path.resolve(__dirname, '..');
  const gateResult = checkReleaseGate(rootDir, {
    testsPassed: false
  });

  assert.equal(gateResult.isProductionReady, false);
  assert.equal(gateResult.verdict, 'BLOCKED_BY_RELEASE_GATE');
});

test('retired template-stage mutations cannot create or overwrite pipeline state', t => {
  const dir = workspace(t);
  fs.mkdirSync(path.join(dir, '.asef'));
  fs.writeFileSync(path.join(dir, '.asef/pipeline-state.json'), '{"interrupted":');
  fs.writeFileSync(path.join(dir, '00_problem_statement.md'), 'Existing user requirements.\n');
  const before = contents(dir);
  for (const alias of ['pipeline', 'orchestrate']) {
    for (const command of ['start', 'advance', 'next', 'rollback', 'execute', 'run-stage', 'images', 'generate-images']) {
      const result = run(dir, [alias, command, '--problem', 'Do not replace this project']);
      assert.notEqual(result.status, 0, `${alias} ${command}`);
      assert.match(result.stderr, /retired.*editor|editor.*retired/is);
      assert.deepEqual(contents(dir), before, `${alias} ${command} must preserve all existing bytes`);
    }
  }
});

test('controller and compatibility status do not initialize an empty directory', t => {
  const dir = workspace(t);
  for (const command of ['controller', 'pipeline', 'orchestrate']) {
    const result = run(dir, [command, 'status']);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /No standalone controller run|No retained standalone controller/i);
    assert.deepEqual(fs.readdirSync(dir), []);
  }
});

test('controller status directs an editor workspace to the editor commands without modifying it', t => {
  const dir = workspace(t);
  fs.mkdirSync(path.join(dir, '.asef/editor'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.asef/editor/workflow.json'), '{"authority":"editor-progress"}');
  const before = contents(dir);
  const result = run(dir, ['controller', 'status']);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /editor status/);
  assert.deepEqual(contents(dir), before);
});

test('controller status reads the standalone snapshot without a legacy engine or dashboard mutation', t => {
  const dir = workspace(t);
  const lifecycle = new LifecycleController(dir);
  lifecycle.initializePipeline({ projectId: 'routing', problemStatement: 'Inspect a retained controller run.' });
  lifecycle.transition(PIPELINE_STATES.ANALYZING, 'Begin analysis', 0);
  const before = contents(dir);
  for (const command of ['controller', 'pipeline']) {
    const result = run(dir, [command, 'status']);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Standalone Controller Status/);
    assert.match(result.stdout, /ANALYZING/);
    assert.doesNotMatch(result.stdout, /dashboard updated/i);
    assert.deepEqual(contents(dir), before);
  }
});

test('controller status rejects a malformed snapshot without resetting recoverable history', t => {
  const dir = workspace(t);
  const lifecycle = new LifecycleController(dir);
  lifecycle.initializePipeline({ projectId: 'corrupt-snapshot' });
  fs.writeFileSync(lifecycle.pipelineRepo.stateFile, '{"version":');
  const before = contents(dir);
  const result = run(dir, ['controller', 'status']);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /snapshot.*(unreadable|malformed)|malformed.*snapshot/i);
  assert.deepEqual(contents(dir), before);
});

test('controller status requires a verified creation journal and does not upgrade a legacy snapshot', t => {
  const dir = workspace(t);
  fs.mkdirSync(path.join(dir, '.asef'));
  fs.writeFileSync(path.join(dir, '.asef/pipeline-state.json'), JSON.stringify({
    version: '1.0.0', projectName: 'legacy', currentStageIndex: 7, status: 'COMPLETED', stages: []
  }));
  const before = contents(dir);
  const result = run(dir, ['controller', 'status']);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /No standalone controller run|No retained standalone controller/i);
  assert.deepEqual(contents(dir), before);
});

test('invalid control commands and corrupt provenance never fall back to a fresh status', t => {
  const dir = workspace(t);
  const unknown = run(dir, ['pipeline', 'misspelled-command']);
  assert.notEqual(unknown.status, 0);
  assert.match(unknown.stderr, /Unknown standalone controller operation/);
  assert.deepEqual(fs.readdirSync(dir), []);

  const lifecycle = new LifecycleController(dir);
  lifecycle.initializePipeline({ projectId: 'bad-journal' });
  fs.appendFileSync(path.join(dir, '.asef/events.jsonl'), '{"broken":\n');
  const before = contents(dir);
  for (const command of ['status', 'resume', 'pause']) {
    const result = run(dir, ['controller', command]);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /corrupt/i);
    assert.deepEqual(contents(dir), before);
  }
});

test('controller resume and its compatibility alias route to the genuine standalone orchestrator', t => {
  const dir = workspace(t);
  new LifecycleController(dir).initializePipeline({ projectId: 'resume-routing' });
  const script = `
    const { AutonomousOrchestrator } = require(process.argv[1]);
    AutonomousOrchestrator.prototype.resume = async function(options) {
      console.log('GENUINE_RESUME:' + JSON.stringify({ directory: this.projectDir, options }));
      return { success: true, projectStatus: 'ROUTING_FIXTURE', lifecycleState: 'PAUSED' };
    };
    process.argv = [process.argv[0], process.argv[2], process.argv[3], 'resume', '--dir', process.argv[4], '--backend', 'mock'];
    require(process.argv[1]);
  `;
  const before = contents(dir);
  for (const command of ['controller', 'pipeline']) {
    const result = spawnSync(process.execPath, ['-e', script,
      require.resolve('../engine/orchestrator/pipeline-manager'), cli, command, dir],
    { cwd: dir, encoding: 'utf8', timeout: 15000, windowsHide: true });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /GENUINE_RESUME:/);
    assert.match(result.stdout, /"backend":"mock"/);
    assert.deepEqual(contents(dir), before);
  }
});

test('public help advertises editor and genuine controller workflows without template advancement', t => {
  const dir = workspace(t);
  const result = run(dir, ['--help']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /editor start\|context\|status/);
  assert.match(result.stdout, /controller status/);
  assert.match(result.stdout, /controller resume/);
  assert.doesNotMatch(result.stdout, /^\s*(?:\$ asef )?pipeline (?:start|advance|rollback)/m);
});
