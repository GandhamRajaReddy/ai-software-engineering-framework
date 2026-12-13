const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { AutonomousOrchestrator, PIPELINE_STATES } = require('../engine/orchestrator/pipeline-manager');
const { canonicalJson, authenticateEnvelope, recordEvidence, computeSourceTreeHash, getValidEvidence } = require('../cli/evidence-registry');
const { getIsolatedInputManifest } = require('../engine/runtime/isolated-test-runner');
const { PROFILE, REPORTER, executeRequirementTraceability, getRequirementTraceabilityEvidence } = require('../engine/verification/requirement-traceability');

const IMAGE = `node@sha256:${'a'.repeat(64)}`;
const KEY = 'b'.repeat(64);
const linux = { skip: process.platform !== 'linux' };
const digest = value => crypto.createHash('sha256').update(value).digest('hex');

// These are signed authority fixtures for freshness/control-flow tests. They do
// not execute a product or qualify Docker. Real execution has its own CI suite.
function persistPassingAuthority(f, timestamp = Date.now()) {
  const sourceTreeHash = computeSourceTreeHash(f.projectDir);
  const contractDigest = digest(canonicalJson(f.contract));
  const snapshotTreeHash = digest(JSON.stringify(getIsolatedInputManifest(f.projectDir)));
  const report = { version: 1, profile: PROFILE, reporter: REPORTER, attemptId: crypto.randomUUID(),
    sourceTreeHash, snapshotTreeHash, contractDigest, runnerImage: IMAGE, startedAt: timestamp - 10,
    finishedAt: timestamp, completed: true, tests: [{ requirementId: 'REQ-001', caseId: 'AC-GREETING', testId: 'TEST-GREETING',
      executionId: crypto.randomUUID(), command: ['node', '/workspace/greet.cjs'], startedAt: timestamp - 9,
      finishedAt: timestamp - 1, status: 'passed', observed: { completed: true, ...f.contract.cases[0].expected } }] };
  const receipt = { authorityVersion: 2, type: 'REQUIREMENT_TRACEABILITY_RECEIPT', profile: PROFILE, reporter: REPORTER,
    attemptId: report.attemptId, sourceTreeHash, snapshotTreeHash, contractDigest, runnerImage: IMAGE,
    isMock: false, reportDigest: digest(canonicalJson(report)), timestamp: new Date(timestamp).toISOString() };
  receipt.authorityHmac = authenticateEnvelope(receipt, KEY);
  recordEvidence(f.projectDir, { type: 'REQUIREMENT_TRACEABILITY', passed: true, exitCode: 0,
    rawReport: canonicalJson(report), artifactDigest: sourceTreeHash, details: { traceability: { report, receipt } } });
  const anchor = { authorityVersion: 2, type: 'REQUIREMENT_TRACEABILITY_ATTEMPT', state: 'passed',
    attemptId: receipt.attemptId, sourceTreeHash, contractDigest, runnerImage: IMAGE,
    receiptDigest: digest(canonicalJson(receipt)) };
  anchor.authorityHmac = authenticateEnvelope(anchor, KEY);
  fs.writeFileSync(`${f.contractPath}.latest.json`, canonicalJson(anchor), { mode: 0o600 });
}

function fixture(t) {
  const previousImage = process.env.ASEF_RUNNER_IMAGE;
  process.env.ASEF_RUNNER_IMAGE = IMAGE;
  t.after(() => {
    if (previousImage === undefined) delete process.env.ASEF_RUNNER_IMAGE;
    else process.env.ASEF_RUNNER_IMAGE = previousImage;
  });
  const projectDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'asef-trace-resume-')));
  const authorityDir = fs.mkdtempSync(path.join(os.tmpdir(), 'asef-trace-resume-authority-'));
  for (const dir of [projectDir, authorityDir]) t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.chmodSync(authorityDir, 0o700);
  fs.writeFileSync(path.join(projectDir, 'greet.cjs'), "console.log('hello');\n");
  fs.writeFileSync(path.join(projectDir, '01_requirements_spec.md'), 'REQ-001: Greeting.\nAcceptance criteria: greet the caller.\n');
  const plan = '# Plan\nTASK-001: Greeting\n';
  fs.writeFileSync(path.join(projectDir, '03_implementation_plan.md'), plan);
  const contract = { version: 1, profile: PROFILE, workspace: projectDir,
    requirements: [{ id: 'REQ-001', description: 'Greet the caller.' }],
    cases: [{ id: 'AC-GREETING', requirementId: 'REQ-001', testId: 'TEST-GREETING', entrypoint: 'greet.cjs',
      args: [], stdin: '', expected: { exitCode: 0, stdout: 'hello\n', stderr: '' } }] };
  const contractPath = path.join(authorityDir, 'traceability.json');
  fs.writeFileSync(contractPath, canonicalJson(contract), { mode: 0o600 });
  fs.writeFileSync(path.join(authorityDir, '.traceability-evidence.key'), KEY, { mode: 0o600 });
  const orchestrator = new AutonomousOrchestrator(projectDir, { backend: 'direct-llm' });
  const lifecycle = orchestrator.lifecycle;
  lifecycle.initializePipeline({ projectId: 'trace-resume', problemStatement: 'Build a Node greeting CLI.',
    proposedStack: 'modern-ts-fullstack', deploymentTarget: 'none', runPolicy: {
      backend: 'direct-llm', traceabilityContractPath: contractPath, requireRequirementCoverage: true,
      maxReworkCycles: 0, executionProfile: { runnerImage: IMAGE, traceabilityContractDigest: digest(canonicalJson(contract)) }
    } });
  lifecycle.transition(PIPELINE_STATES.ANALYZING);
  lifecycle.markStageCompleted(0);
  lifecycle.markStageCompleted(1);
  lifecycle.transition(PIPELINE_STATES.REQUIREMENTS_READY);
  lifecycle.transition(PIPELINE_STATES.ARCHITECTURE_READY);
  lifecycle.markStageCompleted(2);
  lifecycle.transition(PIPELINE_STATES.PLANNED);
  lifecycle.recordPlan(digest(plan), [{ id: 'TASK-001', name: 'Greeting', targetFiles: ['greet.cjs'] }]);
  lifecycle.markStageCompleted(3);
  lifecycle.transition(PIPELINE_STATES.EXECUTING);
  lifecycle.transition(PIPELINE_STATES.OUTPUT_GENERATED);
  lifecycle.markStageCompleted(4);
  lifecycle.transition(PIPELINE_STATES.VERIFYING);
  const f = { projectDir, contractPath, contract, orchestrator, lifecycle };
  recordEvidence(projectDir, { type: 'TEST_EXECUTION', passed: true, exitCode: 0, runnerIdentity: IMAGE,
    details: { testSummary: { total: 1, passed: 1 } } });
  persistPassingAuthority(f);
  const state = lifecycle.getState();
  state.verifiedSourceTreeHash = computeSourceTreeHash(projectDir);
  lifecycle.saveState(state);
  lifecycle.markStageCompleted(5);
  lifecycle.transition(PIPELINE_STATES.VERIFIED);
  lifecycle.transition(PIPELINE_STATES.PACKAGING);
  lifecycle.transition(PIPELINE_STATES.BLOCKED);
  return f;
}

async function abortLatest(f) {
  const registryPath = path.join(f.projectDir, '.asef', 'evidence-registry.json');
  const prior = fs.readFileSync(registryPath, 'utf8');
  const controller = new AbortController();
  controller.abort();
  const attempt = await executeRequirementTraceability(f.projectDir, {
    contractPath: f.contractPath, runnerImage: IMAGE, abortSignal: controller.signal
  });
  assert.equal(attempt.passed, false);
  // Restore the old local registry to isolate the external failed-latest fence.
  fs.writeFileSync(registryPath, prior);
}

test('freshness automatically enforces the persisted contract even when callers allow mock reuse', linux, async t => {
  const f = fixture(t);
  assert.equal(f.lifecycle.isVerificationFresh(false, IMAGE), true);
  assert.equal(f.lifecycle.isVerificationFresh(true), true);
  await abortLatest(f);
  assert.equal(getValidEvidence(f.projectDir, 'TEST_EXECUTION').valid, true);
  assert.equal(f.lifecycle.isVerificationFresh(false, IMAGE), false);
  assert.equal(f.lifecycle.isVerificationFresh(true), false, 'Omitting caller settings cannot drop the persisted acceptance obligation.');
});

for (const [name, stale] of [
  ['expired receipt', f => persistPassingAuthority(f, Date.now() - 3_600_001)],
  ['removed authority', f => fs.unlinkSync(`${f.contractPath}.latest.json`)],
  ['removed acceptance record', f => {
    const file = path.join(f.projectDir, '.asef', 'evidence-registry.json');
    const registry = JSON.parse(fs.readFileSync(file, 'utf8'));
    registry.records = registry.records.filter(item => item.type !== 'REQUIREMENT_TRACEABILITY');
    fs.writeFileSync(file, JSON.stringify(registry));
  }],
  ['newly accepted changed contract', f => {
    f.contract.requirements[0].description = 'Changed after original admission.';
    fs.writeFileSync(f.contractPath, canonicalJson(f.contract));
    persistPassingAuthority(f);
    assert.equal(getRequirementTraceabilityEvidence(f.projectDir, { contractPath: f.contractPath, runnerImage: IMAGE }).valid, true);
  }]
]) {
  test(`${name} invalidates Stage 5 reuse while ordinary test evidence stays fresh`, linux, t => {
    const f = fixture(t);
    assert.equal(f.lifecycle.isVerificationFresh(false, IMAGE), true);
    stale(f);
    assert.equal(getValidEvidence(f.projectDir, 'TEST_EXECUTION').valid, true);
    assert.equal(f.lifecycle.isVerificationFresh(false, IMAGE), false);
  });
}

function admittedControlFixture(t, f, { claimVerificationSuccess = false } = {}) {
  const calls = { verification: 0, packaging: 0 };
  const coordinator = { isFixture: false, archPlanner: { planArchitecture: () => ({ selectedStack: 'modern-ts-fullstack' }) },
    metrics: { finalize: () => ({}), reworkCount: () => 0 },
    runImplementationAndVerification: async () => {
      calls.verification++;
      return { success: claimVerificationSuccess, error: 'Current acceptance must be executed again.' };
    },
    runPackagingDeploymentAndRelease: async () => {
      calls.packaging++;
      return { success: true, releaseStatus: 'CONTROL_FLOW_FIXTURE' };
    }
  };
  // Replace host/provider admission only. Resume policy, freshness checks,
  // invalidation events and the implementation/packaging decision remain real.
  t.mock.method(f.orchestrator, '_admit', async () => ({ coordinator }));
  return calls;
}

test('public resume reuses current passing acceptance without rerunning verification', linux, async t => {
  const f = fixture(t);
  const calls = admittedControlFixture(t, f);
  const result = await f.orchestrator.resume();
  assert.equal(result.success, true, result.error);
  assert.deepEqual(calls, { verification: 0, packaging: 1 });
});

for (const [name, invalidate] of [
  ['latest aborted attempt', abortLatest],
  ['expired receipt', f => persistPassingAuthority(f, Date.now() - 3_600_001)]
]) {
  test(`public resume requeues verification after ${name} and cannot reach packaging`, linux, async t => {
    const f = fixture(t);
    await invalidate(f);
    const calls = admittedControlFixture(t, f);
    const result = await f.orchestrator.resume();
    assert.equal(result.success, false);
    assert.deepEqual(calls, { verification: 1, packaging: 0 });
    assert.equal(f.lifecycle.getState().stages[5].status, 'PENDING');
    assert.ok(f.lifecycle.eventStore.readVerified().some(event => event.type === 'STALE_VERIFICATION_DETECTED'));
  });
}

test('a success return without restored current acceptance cannot authorize packaging', linux, async t => {
  const f = fixture(t);
  await abortLatest(f);
  const calls = admittedControlFixture(t, f, { claimVerificationSuccess: true });
  const result = await f.orchestrator.resume();
  assert.equal(result.success, false);
  assert.deepEqual(calls, { verification: 1, packaging: 0 });
  assert.match(result.error, /verification|acceptance|traceability/i);
});
