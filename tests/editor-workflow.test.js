const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const frameworkRoot = path.resolve(__dirname, '..');
const load = () => require('../engine/editor/workflow');

function fixture(t, { reviewed = false } = {}) {
  const projectDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'asef-editor-workflow-')));
  t.after(() => fs.rmSync(projectDir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(projectDir, '.asef', 'editor'), { recursive: true });
  const installer = require('../engine/editor/installer');
  t.mock.method(installer, 'verifyEditorInstallation', () => ({ projectDir, frameworkRoot,
    frameworkDigest: '1'.repeat(64), manifest: { schemaVersion: 1 } }));
  const observations = require('../engine/editor/observations');
  const records = [];
  // Trusted recorder API fixtures test workflow decisions. Actual host command
  // execution, receipt validation and installed-package behavior are tested separately.
  t.mock.method(observations, 'readEditorObservations', () => records);
  const api = load();
  let contract, contractFile;
  if (reviewed) {
    const reviewer = fs.mkdtempSync(path.join(os.tmpdir(), 'asef-editor-reviewer-'));
    t.after(() => fs.rmSync(reviewer, { recursive: true, force: true }));
    contractFile = path.join(reviewer, 'acceptance.json');
    contract = {
      schemaVersion: 1, profile: 'static-site-v1', buildDirectory: 'dist', runnerImage: `node@sha256:${'a'.repeat(64)}`,
      requirementIds: ['REQ-001', 'REQ-002'], cases: [
        { id: 'AC-GREETING', requirementId: 'REQ-001', file: 'index.html', assertion: 'contains', text: '<h1>Reviewed greeting</h1>' },
        { id: 'AC-MENU', requirementId: 'REQ-002', file: 'index.html', assertion: 'contains', text: 'aria-label="Menu"' },
        { id: 'AC-PRIVATE', requirementId: 'REQ-002', file: 'private.txt', assertion: 'absent' }
      ]
    };
    if (reviewed === 'dynamic') contract = structuredClone(require('./dynamic/reviewer.json'));
    fs.writeFileSync(contractFile, JSON.stringify(contract));
    t.mock.method(require('../engine/editor/static-acceptance'), 'preflightStaticRunner', () => {});
  }
  api.startEditorWorkflow(projectDir, { problemStatement: 'Build a greeting website with a keyboard-operable menu.',
    maxReworkCycles: 2, acceptanceContractFile: contractFile });
  const artifactDir = path.join(projectDir, '.asef', 'editor', 'artifacts');
  const write = (name, value) => fs.writeFileSync(path.join(artifactDir, name),
    typeof value === 'string' ? value : JSON.stringify(value, null, 2));
  const plan = { schemaVersion: 1, requirements: ['REQ-001', 'REQ-002'], tasks: [
    { id: 'TASK-001', requirementIds: ['REQ-001'], dependsOn: [], files: ['site/index.html'],
      checks: ['node --test'], skills: ['frontend-design'], status: 'pending' },
    { id: 'TASK-002', requirementIds: ['REQ-002'], dependsOn: ['TASK-001'], files: ['site/menu.js'],
      checks: ['node --test'], skills: ['web-design-guidelines'], status: 'pending' }
  ] };
  const checkpoint = (stage, extra = {}) => api.checkpointEditorWorkflow(projectDir,
    { schemaVersion: 1, stage, summary: `Completed stage ${stage} with observed work.`, blockers: [], ...extra });
  const artifacts = stage => {
    for (const name of api.EDITOR_STAGES[stage].artifacts) write(name, `# Stage ${stage}\nConcrete project information for ${name}.\n`);
    if (stage === 1) write('01_requirements_spec.md', '# Requirements\nREQ-001: Show the greeting.\nREQ-002: Keyboard menu works.\n');
    if (stage === 2) write('architecture.json', { schemaVersion: 1, stack: 'static', profile: 'static-site-v1', capabilities: ['browser'],
      requiredStack: null, existingStack: null, rationale: 'All content is public and read only.', operations: 'Serve immutable files without a database.' });
    if (stage === 3) write('tasks.json', plan);
  };
  const advance = until => {
    for (let stage = api.getEditorStatus(projectDir).currentStage; stage < until; stage++) {
      artifacts(stage); checkpoint(stage);
    }
  };
  const completeTasks = () => {
    fs.mkdirSync(path.join(projectDir, 'site'), { recursive: true });
    fs.writeFileSync(path.join(projectDir, 'site', 'index.html'), '<h1>Hello</h1>');
    fs.writeFileSync(path.join(projectDir, 'site', 'menu.js'), 'export const open = true;\n');
    artifacts(4);
    return checkpoint(4, { tasks: plan.tasks.map(task => ({ id: task.id, status: 'completed', summary: 'Implemented the specified task.' })) });
  };
  const observe = () => {
    const formats = { build: 'build-files', test: 'node-test-tap', browser: 'playwright-json', accessibility: 'axe-json', security: 'npm-audit-json' };
    const started = Date.now() - 100;
    for (const kind of ['build', 'test', 'browser', 'accessibility', 'security']) records.push({
      schemaVersion: 1, id: `OBS-${crypto.randomUUID()}`, sequence: records.length + 1, kind, argv: ['node', '--test'], exitCode: 0,
      passed: true, sourceHash: observations.computeEditorSourceHash(projectDir), startedAt: new Date(started + records.length * 10).toISOString(),
      finishedAt: new Date(started + records.length * 10 + 1).toISOString(), authority: 'editor-host-observation', productionQualified: false,
      report: { format: formats[kind], summary: { passed: true, kind, cases: plan.requirements.map(id => ({ id: `case:${id}`, title: id, status: 'passed' })) } }
    });
    write('verification.json', { schemaVersion: 2,
      requirements: plan.requirements.map(id => ({ id, cases: [{ observationId: records.find(r => r.kind === 'test').id, caseId: `case:${id}` }] })),
      checks: records.map(r => ({ kind: r.kind, observationIds: [r.id] })) });
    write('05_verification_report.md', '# Verification\nCommands were observed by the editor recorder.\n');
  };
  return { api, projectDir, artifactDir, write, plan, records, checkpoint, artifacts, advance, completeTasks, observe, contract, contractFile };
}

test('editor start is idempotent and retains the original goal and rework limit', t => {
  const f = fixture(t);
  const prior = f.api.getEditorStatus(f.projectDir);
  const next = f.api.startEditorWorkflow(f.projectDir, { problemStatement: prior.goal, maxReworkCycles: 2 });
  assert.equal(next.goal, prior.goal);
  assert.equal(next.createdAt, prior.createdAt);
  assert.equal(next.productionReady, false);
  assert.throws(() => f.api.startEditorWorkflow(f.projectDir, { problemStatement: 'Replace the original goal.' }), /original|already|different/i);
  assert.equal(fs.existsSync(path.join(f.projectDir, '.asef', 'pipeline-state.json')), false);
});

test('context resolves full stage guidance and a bounded required skill closure', t => {
  const f = fixture(t); f.advance(2);
  const context = f.api.getEditorContext(f.projectDir);
  assert.equal(context.currentStage, 2);
  assert.ok(context.guidance.skills.some(skill => skill.id === 'frontend-design'));
  assert.ok(context.guidance.skills.some(skill => skill.id === 'web-design-guidelines'));
  assert.ok(context.guidance.skills.length < 12);
  for (const item of [...context.guidance.skills, ...context.guidance.personas, ...context.guidance.templates, context.guidance.lifecycle]) {
    assert.ok(fs.statSync(item.path).isFile());
    assert.match(item.sha256, /^[a-f0-9]{64}$/);
  }
  assert.throws(() => f.api.getEditorContext(f.projectDir, { additionalSkills: ['invented-skill'] }), /Missing skill|mandatory/i);
});

test('native-editor context scopes legacy guidance to the editor lifecycle through implementation and delivery', t => {
  const f = fixture(t); f.advance(4);
  const inspect = stage => {
    const context = f.api.getEditorContext(f.projectDir);
    assert.equal(context.currentStage, stage);
    assert.equal(context.guidance.lifecycle.path, path.join(frameworkRoot, 'lifecycle', 'EDITOR_WORKFLOW.md'));
    assert.equal(context.guidance.mode, 'native-editor');
    assert.equal(context.guidance.artifactDirectory, f.artifactDir);
    assert.equal(context.guidance.frameworkReadOnly, true);
    assert.match(context.guidance.precedence, /user.*native.*instructions.*remain/i);
    assert.match(context.guidance.precedence, /editor.*override.*standalone/i);
    assert.ok(context.guidance.optionalReferences.every(reference => reference.required === false));
    assert.match(context.guidance.executionPolicy, /editor context.*editor check.*editor checkpoint.*editor reopen/);
    assert.match(context.guidance.completionPolicy, /not.*production.*authority/i);
    assert.match(context.guidance.templatePolicy, /read.only.*examples/i);
    assert.ok(context.guidance.skills.length > 0 && context.guidance.skills.length < 12);
    for (const item of context.guidance.templates) assert.equal(item.readOnly, true);
    return context;
  };
  const implementation = inspect(4);
  assert.ok(implementation.guidance.skills.some(skill => skill.id === 'frontend-design'));
  assert.ok(implementation.guidance.skills.some(skill => skill.id === 'surgical-implementation-tdd'));
  f.completeTasks(); f.observe(); f.checkpoint(5);
  const deployment = inspect(6);
  assert.match(deployment.guidance.completionPolicy, /chosen.*target/i);
  assert.match(deployment.guidance.changePolicy, /reopen stage 4/i);
  f.artifacts(6); f.checkpoint(6);
  const delivery = inspect(7);
  assert.deepEqual(delivery.stage.artifacts, ['07_delivery_report.md']);
  assert.deepEqual(delivery.guidance.templates, []);
  assert.ok(delivery.guidance.optionalReferences.some(reference => reference.path.endsWith('07_RELEASE_GATE.md')));
});

test('checkpoint cannot skip stages or complete a stage with missing artifacts', t => {
  const f = fixture(t);
  assert.throws(() => f.checkpoint(2), /current stage/i);
  assert.throws(() => f.checkpoint(0), /artifact|exist/i);
  f.checkpoint(0, { blockers: ['Hosting requirements need clarification.'] });
  const blocked = f.api.getEditorStatus(f.projectDir);
  assert.equal(blocked.status, 'BLOCKED');
  assert.equal(blocked.currentStage, 0);
  f.artifacts(0); f.checkpoint(0);
  assert.equal(f.api.getEditorStatus(f.projectDir).currentStage, 1);
});

for (const [name, mutate] of [
  ['orphan requirement', plan => { plan.tasks[1].requirementIds = ['REQ-001']; }],
  ['unknown dependency', plan => { plan.tasks[1].dependsOn = ['TASK-999']; }],
  ['cycle', plan => { plan.tasks[0].dependsOn = ['TASK-002']; }],
  ['escaped product path', plan => { plan.tasks[0].files = ['../outside.js']; }],
  ['case-aliased framework path', plan => { plan.tasks[0].files = ['.ASEF/editor/workflow.json']; }],
  ['case-aliased Git path', plan => { plan.tasks[0].files = ['.Git/config']; }],
  ['case-aliased dependency path', plan => { plan.tasks[0].files = ['NODE_MODULES/package.json']; }],
  ['trailing-dot path alias', plan => { plan.tasks[0].files = ['.asef./editor/workflow.json']; }],
  ['trailing-space path alias', plan => { plan.tasks[0].files = ['site /index.html']; }],
  ['Windows device name', plan => { plan.tasks[0].files = ['site/NUL.html']; }],
  ['missing required skill', plan => { plan.tasks[0].skills = ['invented-skill']; }],
  ['unordered shared output', plan => { plan.tasks[1].dependsOn = []; plan.tasks[1].files = ['site/index.html']; }],
  ['pre-completed planning claim', plan => { plan.tasks[0].status = 'completed'; }]
]) {
  test(`planning rejects ${name}`, t => {
    const f = fixture(t); f.advance(3); f.artifacts(3); mutate(f.plan); f.write('tasks.json', f.plan);
    assert.throws(() => f.checkpoint(3), /requirement|dependency|cycle|path|pending|completed|skill/i);
    assert.equal(f.api.getEditorStatus(f.projectDir).currentStage, 3);
  });
}

test('task completion validates outputs and dependencies while preserving partial progress', t => {
  const f = fixture(t); f.advance(4); f.artifacts(4);
  assert.equal(f.api.getEditorContext(f.projectDir).nextTask.id, 'TASK-001');
  assert.throws(() => f.checkpoint(4, { tasks: [{ id: 'TASK-002', status: 'completed', summary: 'Claimed.' }] }), /dependenc|prerequisite/i);
  assert.throws(() => f.checkpoint(4, { tasks: [{ id: 'TASK-001', status: 'completed', summary: 'Claimed.' }] }), /file|exist/i);
  fs.mkdirSync(path.join(f.projectDir, 'site'));
  fs.writeFileSync(path.join(f.projectDir, 'site', 'index.html'), '<h1>Hello</h1>');
  f.checkpoint(4, { tasks: [{ id: 'TASK-001', status: 'completed', summary: 'Greeting implemented.' }] });
  assert.equal(f.api.getEditorStatus(f.projectDir).currentStage, 4);
  assert.equal(f.api.getEditorContext(f.projectDir).nextTask.id, 'TASK-002');
  fs.writeFileSync(path.join(f.projectDir, 'site', 'index.html'), '<h1>Changed after completion</h1>');
  assert.equal(f.api.getEditorStatus(f.projectDir).status, 'REWORK_REQUIRED');
});

test('a planned dependent task can extend a completed task file without invalidating ordinary implementation', t => {
  const f = fixture(t); f.advance(3);
  f.plan.tasks[1].files = ['site/index.html', 'site/menu.js'];
  f.artifacts(3); f.checkpoint(3); f.artifacts(4);
  fs.mkdirSync(path.join(f.projectDir, 'site'));
  fs.writeFileSync(path.join(f.projectDir, 'site', 'index.html'), '<h1>Hello</h1>');
  f.checkpoint(4, { tasks: [{ id: 'TASK-001', status: 'completed', summary: 'Greeting scaffold.' }] });
  fs.writeFileSync(path.join(f.projectDir, 'site', 'index.html'), '<h1>Hello</h1><button>Menu</button>');
  fs.writeFileSync(path.join(f.projectDir, 'site', 'menu.js'), 'export const open = true;');
  assert.equal(f.api.getEditorStatus(f.projectDir).status, 'ACTIVE');
  assert.equal(f.api.getEditorContext(f.projectDir).nextTask.id, 'TASK-002');
  f.checkpoint(4, { tasks: [{ id: 'TASK-002', status: 'completed', summary: 'Keyboard menu extends greeting.' }] });
  assert.equal(f.api.getEditorStatus(f.projectDir).currentStage, 5);
  assert.equal(f.api.getEditorStatus(f.projectDir).status, 'ACTIVE');
  fs.writeFileSync(path.join(f.projectDir, 'site', 'index.html'), '<h1>Unplanned change</h1>');
  assert.equal(f.api.getEditorStatus(f.projectDir).status, 'REWORK_REQUIRED');
});

test('changed upstream artifacts invalidate downstream completion and bounded reopen retains original limits', t => {
  const f = fixture(t); f.advance(4);
  f.write('01_requirements_spec.md', 'REQ-001: Changed meaning.\nREQ-002: Keyboard menu works.\n');
  const stale = f.api.getEditorStatus(f.projectDir);
  assert.equal(stale.status, 'REWORK_REQUIRED');
  assert.equal(stale.stale[0].stage, 1);
  assert.throws(() => f.checkpoint(4), /stale|changed|reopen/i);
  f.api.reopenEditorWorkflow(f.projectDir, { stage: 1, reason: 'Review changed requirement meaning.' });
  assert.equal(f.api.getEditorStatus(f.projectDir).currentStage, 1);
  assert.equal(f.api.getEditorStatus(f.projectDir).reworkCycles, 1);
  f.api.reopenEditorWorkflow(f.projectDir, { stage: 1, reason: 'Second bounded correction.' });
  assert.throws(() => f.api.reopenEditorWorkflow(f.projectDir, { stage: 1, reason: 'Cannot recreate allowance.' }), /rework.*limit|allowance/i);
  assert.equal(f.api.getEditorStatus(f.projectDir).limits.maxReworkCycles, 2);
});

test('verification cannot accept fabricated IDs, missing checks or stale successful records', t => {
  const f = fixture(t); f.advance(4); f.completeTasks(); f.observe();
  const record = JSON.parse(fs.readFileSync(path.join(f.artifactDir, 'verification.json')));
  record.requirements[0].cases[0].observationId = 'OBS-invented'; f.write('verification.json', record);
  assert.throws(() => f.checkpoint(5), /observation|evidence/i);
  record.requirements[0].cases[0].observationId = f.records[1].id; record.checks.pop(); f.write('verification.json', record);
  assert.throws(() => f.checkpoint(5), /security|check/i);
  record.checks.push({ kind: 'security', observationIds: [f.records[4].id] }); f.write('verification.json', record);
  f.records[0].passed = false; f.records[0].stale = true;
  assert.throws(() => f.checkpoint(5), /fresh|observation|passed/i);
});

test('a complete editor journey retains observed checks without granting production readiness', t => {
  const f = fixture(t); f.advance(4); f.completeTasks(); f.observe(); f.checkpoint(5);
  assert.equal(f.api.getEditorStatus(f.projectDir).verificationStatus, 'EDITOR_CHECKS_PASSED');
  f.artifacts(6); f.checkpoint(6);
  assert.equal(f.api.getEditorStatus(f.projectDir).deploymentStatus, 'DEPLOYMENT_PREPARED');
  f.artifacts(7); f.checkpoint(7);
  const result = f.api.getEditorStatus(f.projectDir);
  assert.equal(result.status, 'DELIVERY_RECORDED');
  assert.equal(result.productionReady, false);
  assert.equal(result.authority, 'editor-progress');
  assert.equal(fs.existsSync(path.join(f.projectDir, '.asef', 'evidence-registry.json')), false);
  fs.writeFileSync(path.join(f.projectDir, 'site', 'menu.js'), 'export const open = false;');
  assert.equal(f.api.getEditorStatus(f.projectDir).status, 'REWORK_REQUIRED');
});

test('exit-only observations and invented passing cases cannot satisfy editor verification v2', t => {
  const f = fixture(t); f.advance(4); f.completeTasks(); f.observe();
  const mapping = JSON.parse(fs.readFileSync(path.join(f.artifactDir, 'verification.json')));
  mapping.schemaVersion = 1; f.write('verification.json', mapping);
  assert.throws(() => f.checkpoint(5), /schemaVersion 2|exit.only/i);
  mapping.schemaVersion = 2;
  mapping.requirements[0].cases[0].caseId = 'case:invented'; f.write('verification.json', mapping);
  assert.throws(() => f.checkpoint(5), /actually executed/i);
  mapping.requirements[0].cases[0].caseId = 'case:REQ-001'; f.write('verification.json', mapping);
  delete f.records.find(record => record.kind === 'browser').report;
  assert.throws(() => f.checkpoint(5), /parsed tool report|exit code/i);
});

test('rebuilding outputs requires new acceptance after every build attempt, including exit-only commands', t => {
  const f = fixture(t); f.advance(4); f.completeTasks(); f.observe();
  const mapping = JSON.parse(fs.readFileSync(path.join(f.artifactDir, 'verification.json')));
  const build = f.records[0];
  const newer = { ...build, id: `OBS-${crypto.randomUUID()}`, sequence: 6,
    startedAt: new Date().toISOString(), finishedAt: new Date(Date.now() + 1).toISOString() };
  f.records.push(newer);
  assert.throws(() => f.checkpoint(5), /latest build/i);
  mapping.checks[0].observationIds = [newer.id]; f.write('verification.json', mapping);
  assert.throws(() => f.checkpoint(5), /after.*build|rebuild/i);
  // Earlier source-current acceptance cannot authorize a later ordinary build.
  delete newer.report;
  mapping.checks[0].observationIds = [build.id]; f.write('verification.json', mapping);
  assert.throws(() => f.checkpoint(5), /latest build/i);
});

test('a check started during a build cannot satisfy acceptance even when its sequence is later', t => {
  const f = fixture(t); f.advance(4); f.completeTasks(); f.observe();
  f.records[1].startedAt = f.records[0].startedAt;
  assert.throws(() => f.checkpoint(5), /overlapping|after.*build/i);
});

test('removed observations and new failing commands invalidate already accepted editor verification', t => {
  const f = fixture(t); f.advance(4); f.completeTasks(); f.observe(); f.checkpoint(5);
  const saved = f.records.pop();
  assert.equal(f.api.getEditorStatus(f.projectDir).status, 'REWORK_REQUIRED');
  f.records.push(saved, { ...saved, id: `OBS-${crypto.randomUUID()}`, argv: ['node', 'different-security-check.js'],
    passed: false, exitCode: 1, superseded: false });
  assert.equal(f.api.getEditorStatus(f.projectDir).status, 'REWORK_REQUIRED');
  f.artifacts(6);
  assert.throws(() => f.checkpoint(6), /reopen stage 5/i);
});

test('earlier planning recovery can replace a corrupt downstream task plan', t => {
  const f = fixture(t); f.advance(4);
  f.write('tasks.json', '{interrupted editor write');
  assert.equal(f.api.getEditorStatus(f.projectDir).status, 'REWORK_REQUIRED');
  const reopened = f.api.reopenEditorWorkflow(f.projectDir, { stage: 3, reason: 'Rebuild the damaged plan from retained requirements.' });
  assert.equal(reopened.currentStage, 3);
  assert.equal(reopened.reworkCycles, 1);
  assert.equal(fs.readFileSync(path.join(f.artifactDir, 'tasks.json'), 'utf8'), '{interrupted editor write');
});

test('symlinked workflow state or artifacts are refused without writing their targets', { skip: process.platform === 'win32' }, t => {
  const f = fixture(t);
  const outside = path.join(os.tmpdir(), `asef-editor-outside-${crypto.randomUUID()}.json`);
  fs.writeFileSync(outside, 'retained'); t.after(() => fs.rmSync(outside, { force: true }));
  fs.symlinkSync(outside, path.join(f.artifactDir, '00_problem_statement.md'));
  assert.throws(() => f.checkpoint(0), /symlink|regular/i);
  assert.equal(fs.readFileSync(outside, 'utf8'), 'retained');
});

test('approved static workflow requires the pinned runner and rejects semantically incorrect output even with passing reports', t => {
  const f = fixture(t, { reviewed: true });
  f.advance(1);
  f.write('01_requirements_spec.md', 'REQ-001 is present but the second approved requirement is missing.');
  assert.throws(() => f.checkpoint(1), /exactly cover/);
  f.advance(4); f.completeTasks(); f.observe();
  assert.equal(f.api.getEditorContext(f.projectDir).acceptanceProfile.profile, 'static-site-v1');
  assert.throws(() => f.checkpoint(5), /pinned isolated runner/);
  Object.assign(f.records[1], { authority: 'editor-isolated-node-observation', runnerImage: f.contract.runnerImage });
  const reportPath = '.asef/editor/observations/build.report';
  fs.mkdirSync(path.dirname(path.join(f.projectDir, reportPath)), { recursive: true });
  fs.mkdirSync(path.join(f.projectDir, 'dist'));
  const build = (html, extra = {}) => {
    const files = { 'index.html': html, ...extra };
    for (const [name, bytes] of Object.entries(files)) fs.writeFileSync(path.join(f.projectDir, 'dist', name), bytes);
    const manifest = JSON.stringify({ schemaVersion: 1, outputDirectory: 'dist',
      files: Object.entries(files).map(([name, value]) => ({
        path: 'dist/' + name, bytes: Buffer.byteLength(value), sha256: crypto.createHash('sha256').update(value).digest('hex')
      })) });
    fs.writeFileSync(path.join(f.projectDir, reportPath), manifest);
    Object.assign(f.records[0].report, {
      format: 'build-files', path: reportPath, sha256: crypto.createHash('sha256').update(manifest).digest('hex')
    });
  };
  build('<h1>Placeholder</h1><nav aria-label="Menu"></nav>', { 'private.txt': 'synthetic unpublished data' });
  assert.throws(() => f.checkpoint(5), /AC-GREETING, AC-PRIVATE/);
  const failed = f.api.getEditorStatus(f.projectDir);
  assert.equal(failed.currentStage, 5);
  assert.deepEqual(failed.stages[5].staticAcceptance.results.filter(result => !result.passed).map(result => result.id),
    ['AC-GREETING', 'AC-PRIVATE']);
  assert.ok(failed.history.some(event => event.type === 'STATIC_ACCEPTANCE_FAILED'));

  fs.unlinkSync(path.join(f.projectDir, 'dist', 'private.txt'));
  build('<h1>Reviewed greeting</h1><nav aria-label="Menu"></nav>');
  const verified = f.checkpoint(5);
  assert.equal(verified.verificationStatus, 'EDITOR_CHECKS_PASSED');
  assert.deepEqual(verified.stages[5].staticAcceptance.results.map(result => result.passed), [true, true, true]);
  assert.equal(verified.stages[5].staticAcceptance.buildDigest, f.records[0].report.sha256);
  assert.equal(verified.productionReady, false);
  f.contract.cases[0].text = 'A relaxed assertion';
  fs.writeFileSync(f.contractFile, JSON.stringify(f.contract));
  const stale = f.api.getEditorStatus(f.projectDir);
  assert.equal(stale.status, 'REWORK_REQUIRED');
  assert.match(stale.stale[0].reason, /predeclared reviewer contract changed/);
});

test('static profile rejects unsupported runtime and missing independent coverage before starting', t => {
  const f = fixture(t, { reviewed: true });
  const { loadStaticContract } = require('../engine/editor/static-acceptance');
  const original = structuredClone(f.contract);
  for (const [update, reason] of [
    [{ profile: 'nextjs-ssr' }, /Only static-site-v1/],
    [{ buildDirectory: '.next' }, /Only static-site-v1/],
    [{ cases: [] }, /case list/],
    [{ cases: original.cases.slice(1) }, /Each requirement/],
    [{ cases: original.cases.slice(0, -1) }, /negative assertion/]
  ]) {
    fs.writeFileSync(f.contractFile, JSON.stringify({ ...original, ...update }));
    assert.throws(() => loadStaticContract(f.projectDir, f.contractFile), reason);
  }
  const inside = path.join(f.projectDir, '.asef/editor/reviewer.json');
  fs.writeFileSync(inside, JSON.stringify(original));
  assert.throws(() => loadStaticContract(f.projectDir, inside), /outside the product workspace/);
});

test('reviewed dynamic workflow pins the requirement set and journey across rework', t => {
  const f = fixture(t, { reviewed: 'dynamic' });
  const architecture = require('./dynamic/architecture.json');
  f.advance(1);
  f.artifacts(1);
  assert.throws(() => f.checkpoint(1), /exactly cover/);
  f.write('01_requirements_spec.md', 'REQ-001: Persist the authenticated cart.');
  f.checkpoint(1);
  f.artifacts(2);
  for (const patch of [
    { profile: 'development-only' },
    { journeys: [], browserOnly: ['REQ-001'] },
    { journeys: [{ ...architecture.journeys[0], api: '/api/fake/' }] }
  ]) {
    f.write('architecture.json', { ...architecture, ...patch });
    assert.throws(() => f.checkpoint(2), /predeclared reviewer journeys/);
  }
  f.write('architecture.json', architecture);
  f.checkpoint(2);
  f.api.reopenEditorWorkflow(f.projectDir, { stage: 2, reason: 'Change the architecture' });
  f.write('architecture.json', { ...architecture, journeys: [] });
  assert.throws(() => f.checkpoint(2), /predeclared reviewer journeys/);
  f.contract.journeys[0].table = 'alternate';
  fs.writeFileSync(f.contractFile, JSON.stringify(f.contract));
  const status = f.api.getEditorStatus(f.projectDir);
  assert.equal(status.status, 'REWORK_REQUIRED');
  assert.equal(status.stale[0].stage, 0);
  assert.match(status.stale[0].reason, /predeclared reviewer contract changed/);
});

test('a checkpointed required service cannot be omitted by a static architecture', t => {
  const f = fixture(t);
  f.advance(1);
  f.write('01_requirements_spec.md', 'REQ-001: Show greeting.\nRequired services: redis');
  f.checkpoint(1);
  f.artifacts(2);
  assert.throws(() => f.checkpoint(2), /unsupported/);
  assert.equal(f.api.getEditorStatus(f.projectDir).currentStage, 2);
});

test('isolated batch proposals match the serial fallback without completing tasks', async t => {
  const f = fixture(t);
  f.plan.tasks[1].dependsOn = [];
  f.advance(4);
  let active = 0, peak = 0;
  const run = async ({ lease, binding, task, files, contract }) => {
    assert.match(contract, /architecture_spec/);
    assert.match(task.skillBundle, /^[a-f0-9]{64}$/);
    assert.deepEqual(Object.keys(files), task.files);
    peak = Math.max(peak, ++active);
    await new Promise(resolve => setTimeout(resolve, 15));
    active--;
    files[task.files[0]] = task.id;
    return { lease, binding, id: task.id, files };
  };
  const serial = await f.api.dispatchEditorBatch(f.projectDir, { client: { parallel: true }, run });
  assert.equal(peak, 1);
  const parallel = await f.api.dispatchEditorBatch(f.projectDir, { client: { parallel: true, isolatedWorkspaces: true }, run });
  assert.equal(peak, 2);
  assert.deepEqual(parallel.files, serial.files);
  assert.equal(parallel.digest, serial.digest);
  assert.equal(f.api.getEditorContext(f.projectDir).readyBatch.length, 2);
  assert.equal(fs.existsSync(path.join(f.projectDir, 'site')), false);
});

test('dispatch rejects stale, conflicting and cross-owner proposals and records failures', async t => {
  const f = fixture(t);
  f.advance(4);
  const dispatch = run => f.api.dispatchEditorBatch(f.projectDir, { run });
  const output = ({ task, lease, binding }) => ({ id: task.id, lease, binding, files: { 'site/index.html': 'ok' } });
  await assert.rejects(dispatch(input => ({ ...output(input), lease: 'another' })), /rejected/);
  await assert.rejects(dispatch(input => ({ ...output(input), files: { 'site/menu.js': 'bad' } })), /rejected/);
  await assert.rejects(dispatch(async input => {
    await assert.rejects(dispatch(output), /Active/);
    fs.writeFileSync(path.join(f.projectDir, 'external.js'), 'change');
    return output(input);
  }), /Stale/);
  const dir = path.join(f.projectDir, '.asef/editor');
  const files = fs.readdirSync(dir).filter(name => name.startsWith('dispatch-'));
  assert.equal(files.length, 3);
  for (const file of files) assert.equal(JSON.parse(fs.readFileSync(path.join(dir, file))).outcome, 'rejected');
});

test('dispatch expires stalled work and excludes private files before sending tasks', async t => {
  const f = fixture(t);
  f.advance(4);
  let signal;
  await assert.rejects(f.api.dispatchEditorBatch(f.projectDir, { timeoutMs: 10, run(_, abort) {
    signal = abort;
    return new Promise(() => {});
  } }), /rejected/);
  assert.equal(signal.aborted, true);
  const other = fixture(t);
  other.plan.tasks[0].files = ['site/.env.production'];
  other.advance(4);
  let called = false;
  await assert.rejects(other.api.dispatchEditorBatch(other.projectDir, { run() { called = true; } }), /private/);
  assert.equal(called, false);
});

test('dispatch retains available client usage even when native editing fails', async t => {
  const f = fixture(t);
  f.advance(4);
  await assert.rejects(f.api.dispatchEditorBatch(f.projectDir, { run(payload, signal, report) {
    report({ client: 'claude-code', invocationId: 'sensitive-id', inputTokens: 41 });
    throw new Error('private-message');
  } }), /rejected/);
  const dir = path.join(f.projectDir, '.asef/editor');
  const raw = fs.readFileSync(path.join(dir, fs.readdirSync(dir).find(name => name.startsWith('dispatch-'))), 'utf8');
  assert.doesNotMatch(raw, /private-message|sensitive-id/);
  const [task] = JSON.parse(raw).tasks;
  assert.equal(task.outcome, 'rejected');
  assert.equal(task.usage.inputTokens, 41);
  assert.equal(task.usage.outputTokens, null);
  assert.equal(task.usage.costMicrosUsd, null);
});

test('dispatch exposes only task-bound screened skills and records actual retrieval separately', async t => {
  const f = fixture(t);
  f.plan.tasks[1].dependsOn = [];
  f.plan.tasks[0].skills.push('token-budget-optimization');
  f.advance(4);
  const id = 'token-budget-optimization';
  const expected = fs.readFileSync(path.join(frameworkRoot, 'skills', id, 'SKILL.md'), 'utf8');
  const hash = value => crypto.createHash('sha256').update(value).digest('hex');
  const readers = [];
  const result = await f.api.dispatchEditorBatch(f.projectDir, {
    client: { parallel: true, isolatedWorkspaces: true },
    run({ task, lease, binding }, signal, report, readSkill) {
      readers.push(readSkill);
      assert.equal(hash(JSON.stringify(task.skillManifest)), task.skillBundle);
      assert.throws(() => readSkill('../private'), /unavailable/);
      if (task.id === 'TASK-001') assert.equal(readSkill(id), expected);
      else {
        task.skillManifest.push({ dir: id, sha256: hash(expected) });
        assert.throws(() => readSkill(id), /unavailable/);
      }
      return { lease, binding, id: task.id, files: { [task.files[0]]: 'result' } };
    }
  });
  for (const read of readers) assert.throws(() => read('frontend-design'), /unavailable/);
  const record = JSON.parse(fs.readFileSync(path.join(f.projectDir, '.asef/editor', 'dispatch-' + result.lease + '.json')));
  assert.deepEqual(record.tasks.map(task => task.skillReads), [
    [{ id, sha256: hash(expected), bytes: Buffer.byteLength(expected) }], []
  ]);
});

test('failed dispatch retains bounded read receipts and revokes the reader', async t => {
  const f = fixture(t);
  f.advance(4);
  let reader;
  await assert.rejects(f.api.dispatchEditorBatch(f.projectDir, {
    run(payload, signal, report, readSkill) {
      reader = readSkill;
      for (let i = 0; i < 65; i++) readSkill('frontend-design');
    }
  }), /rejected/);
  assert.throws(() => reader('frontend-design'), /unavailable/);
  const dir = path.join(f.projectDir, '.asef/editor');
  const [task] = JSON.parse(fs.readFileSync(path.join(dir, fs.readdirSync(dir).find(n => n.startsWith('dispatch-'))))).tasks;
  assert.equal(task.outcome, 'rejected');
  assert.ok(task.skillReads.length > 0 && task.skillReads.length <= 64);
  const bytes = task.skillReads.reduce((sum, entry) => sum + entry.bytes, 0);
  assert.ok(bytes <= 1048576 && (task.skillReads.length === 64 || bytes + task.skillReads[0].bytes > 1048576));
});

for (const parallel of [false, true]) {
  test('dispatch rejects synchronous overruns before another ' + (parallel ? 'parallel' : 'serial') + ' task starts', async t => {
    const f = fixture(t);
    f.plan.tasks[1].dependsOn = [];
    f.advance(4);
    let now = 100;
    t.mock.method(require('node:perf_hooks').performance, 'now', () => now);
    const calls = [];
    await assert.rejects(f.api.dispatchEditorBatch(f.projectDir, {
      client: { parallel, isolatedWorkspaces: true }, timeoutMs: 5000,
      run({ lease, binding, task }, signal) {
        calls.push(signal);
        // Exhaust the budget without yielding to the timer queue.
        now += 5000;
        return { lease, binding, id: task.id, files: Object.fromEntries(task.files.map(name => [name, 'ok'])) };
      }
    }), /rejected|expired/);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].aborted, true);
    const dir = path.join(f.projectDir, '.asef/editor');
    const record = JSON.parse(fs.readFileSync(path.join(dir, fs.readdirSync(dir).find(n => n.startsWith('dispatch-')))));
    assert.equal(record.outcome, 'rejected');
    assert.equal(record.tasks[0].outcome, 'rejected');
    assert.equal(record.tasks[1].outcome, 'not-started');
    assert.equal(record.tasks[1].usage, undefined);
    assert.equal(record.digest, undefined);
    assert.equal(f.api.getEditorContext(f.projectDir).readyBatch.length, 2);
  });
}
