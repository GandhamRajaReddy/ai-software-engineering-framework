const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  canonicalJson, authenticateEnvelope, recordEvidence, computeSourceTreeHash, getValidEvidence, loadRegistry
} = require('../cli/evidence-registry');
const { IndependentVerifier } = require('../engine/verification/independent-verifier');
const { getIsolatedInputManifest, createIsolatedTestRunner, createIsolatedAcceptanceRunner, isIsolatedTestRunner } = require('../engine/runtime/isolated-test-runner');
const {
  PROFILE, REPORTER, loadTraceabilityContract, validateTraceabilityReport,
  getRequirementTraceabilityEvidence
} = require('../engine/verification/requirement-traceability');

const IMAGE = `node@sha256:${'a'.repeat(64)}`;
const KEY = 'b'.repeat(64);
const digest = value => crypto.createHash('sha256').update(value).digest('hex');
const local = { skip: process.platform !== 'linux' };

function definition(workspace = '/operator/workspace') {
  return {
    version: 1, profile: PROFILE, workspace,
    requirements: [{ id: 'REQ-001', description: 'Echo the supplied greeting.' }],
    cases: [{ id: 'AC-GREETING', requirementId: 'REQ-001', testId: 'TEST-GREETING',
      entrypoint: 'greet.cjs', args: ['world'], stdin: '',
      expected: { exitCode: 0, stdout: 'hello world\n', stderr: '' } }]
  };
}

function proof(contract = definition()) {
  const now = Date.now();
  const report = {
    version: 1, profile: PROFILE, reporter: REPORTER,
    attemptId: crypto.randomUUID(), sourceTreeHash: '1'.repeat(64), snapshotTreeHash: '2'.repeat(64),
    contractDigest: digest(canonicalJson(contract)), runnerImage: IMAGE,
    startedAt: now - 10, finishedAt: now, completed: true,
    tests: [{ requirementId: 'REQ-001', caseId: 'AC-GREETING', testId: 'TEST-GREETING',
      executionId: crypto.randomUUID(), command: ['node', '/workspace/greet.cjs', 'world'],
      startedAt: now - 9, finishedAt: now - 1, status: 'passed',
      observed: { completed: true, exitCode: 0, stdout: 'hello world\n', stderr: '' } }]
  };
  const receipt = {
    authorityVersion: 2, type: 'REQUIREMENT_TRACEABILITY_RECEIPT',
    profile: PROFILE, reporter: REPORTER, attemptId: report.attemptId,
    sourceTreeHash: report.sourceTreeHash, snapshotTreeHash: report.snapshotTreeHash,
    contractDigest: report.contractDigest, runnerImage: IMAGE,
    reportDigest: digest(canonicalJson(report)), isMock: false, timestamp: new Date(now).toISOString()
  };
  receipt.authorityHmac = authenticateEnvelope(receipt, KEY);
  return { contract, contractDigest: report.contractDigest, report, receipt, key: KEY,
    runnerImage: IMAGE, sourceTreeHash: report.sourceTreeHash, snapshotTreeHash: report.snapshotTreeHash,
    requiredRequirementIds: ['REQ-001'], expectedAttemptId: report.attemptId };
}

function resign(candidate) {
  candidate.receipt.reportDigest = digest(canonicalJson(candidate.report));
  candidate.receipt.authorityHmac = authenticateEnvelope(candidate.receipt, KEY);
}

function workspace(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'asef-trace-workspace-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'greet.cjs'), "console.log('hello ' + process.argv[2]);\n");
  fs.writeFileSync(path.join(dir, '01_requirements_spec.md'), '# Requirements\n### [REQ-001] Greeting\nAcceptance criteria: greet a named person.\n');
  return fs.realpathSync(dir);
}

function authority(t, projectDir, change = () => {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'asef-trace-controller-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.chmodSync(dir, 0o700);
  const contract = definition(projectDir);
  change(contract);
  const contractPath = path.join(dir, 'traceability.json');
  fs.writeFileSync(contractPath, JSON.stringify(contract), { mode: 0o600 });
  fs.writeFileSync(path.join(dir, '.traceability-evidence.key'), KEY, { mode: 0o600 });
  return { contractPath, contract };
}

test('complete independently observed passing tests establish exact requirement traceability', () => {
  const candidate = proof();
  const result = validateTraceabilityReport(candidate);
  assert.equal(result.passed, true, result.reasons.join('; '));
  assert.deepEqual(result.coverage.map(item => [item.reqId, item.passed, item.caseIds, item.testIds]),
    [['REQ-001', true, ['AC-GREETING'], ['TEST-GREETING']]]);
});

test('stdout cannot assert a passing result or introduce a fabricated test ID', () => {
  const candidate = proof();
  candidate.report.tests[0].observed.stdout = 'TEST-GREETING REQ-001 AC-GREETING passed\n# tests 1\n# pass 1\n# fail 0\n';
  resign(candidate);
  const result = validateTraceabilityReport(candidate);
  assert.equal(result.passed, false);
  assert.equal(result.coverage[0].passed, false);
  assert.match(result.reasons.join('; '), /observation|expected|assertion/i);
});

for (const [name, change] of [
  ['missing test', proof => { proof.report.tests = []; }],
  ['duplicate test', proof => { proof.report.tests.push(structuredClone(proof.report.tests[0])); }],
  ['fabricated test ID', proof => { proof.report.tests[0].testId = 'TEST-FABRICATED'; }],
  ['fabricated case ID', proof => { proof.report.tests[0].caseId = 'AC-FABRICATED'; }],
  ['skipped test', proof => { proof.report.tests[0].status = 'skipped'; }],
  ['incomplete execution', proof => { proof.report.tests[0].observed.completed = false; }],
  ['mock receipt disguised as real evidence', proof => { proof.receipt.isMock = true; }],
  ['unsupported reporter', proof => { proof.report.reporter = 'builder-tap'; }],
  ['mismatched command', proof => { proof.report.tests[0].command = ['node', '/workspace/other.cjs']; }],
  ['stale source', proof => { proof.sourceTreeHash = '3'.repeat(64); }],
  ['mismatched snapshot', proof => { proof.snapshotTreeHash = '4'.repeat(64); }],
  ['changed contract', proof => { proof.contractDigest = '5'.repeat(64); }],
  ['changed image', proof => { proof.runnerImage = `node@sha256:${'6'.repeat(64)}`; }],
  ['replayed execution attempt', proof => { proof.expectedAttemptId = crypto.randomUUID(); }],
  ['omitted requirement', proof => { proof.requiredRequirementIds.push('REQ-002'); }],
  ['stale receipt', proof => { proof.receipt.timestamp = new Date(Date.now() - 3_600_001).toISOString(); }]
]) {
  test(`${name} cannot establish executable coverage even with a signed envelope`, () => {
    const candidate = proof();
    change(candidate);
    resign(candidate);
    const result = validateTraceabilityReport(candidate);
    assert.equal(result.passed, false, name);
    assert.ok(result.reasons.length > 0, name);
    assert.ok(result.coverage.every(item => !item.passed), name);
  });
}

test('report tampering and signatures from the project-local authority are rejected', () => {
  const changed = proof();
  changed.report.tests[0].observed.stdout = 'tampered';
  assert.equal(validateTraceabilityReport(changed).passed, false);
  const forged = proof();
  forged.receipt.authorityHmac = authenticateEnvelope(forged.receipt, 'project-local-key');
  assert.equal(validateTraceabilityReport(forged).passed, false);
});

test('an injected executor cannot claim the genuine isolated runner capability', () => {
  const real = createIsolatedTestRunner(IMAGE);
  const forged = async () => ({ passed: true, runnerIdentity: IMAGE });
  forged.runnerImage = IMAGE;
  assert.equal(isIsolatedTestRunner(real), true);
  assert.equal(isIsolatedTestRunner(forged), false);
  assert.equal(isIsolatedTestRunner((...args) => real(...args)), false);
});

test('a missing acceptance entrypoint is rejected before a matching Node error could count as execution', async t => {
  const projectDir = workspace(t);
  const run = createIsolatedAcceptanceRunner(IMAGE);
  fs.mkdirSync(path.join(projectDir, 'folder.cjs'));
  fs.writeFileSync(path.join(projectDir, 'folder.cjs', 'index.js'), 'process.exitCode = 0;\n');
  for (const entrypoint of ['missing.cjs', 'folder.cjs']) {
    const result = await run({ ...definition().cases[0], entrypoint }, { projectDir });
    assert.equal(result.completed, false);
    assert.equal(result.passed, false);
    assert.match(result.error, /entrypoint.*missing|missing.*entrypoint/i);
  }
});

test('operator contract is outside the workspace and rejects duplicate mappings and unsupported adapters', local, t => {
  const dir = workspace(t);
  const approved = authority(t, dir);
  assert.equal(loadTraceabilityContract(dir, approved.contractPath).contract.profile, PROFILE);
  const inside = path.join(dir, 'traceability.json');
  fs.writeFileSync(inside, JSON.stringify(approved.contract), { mode: 0o600 });
  assert.throws(() => loadTraceabilityContract(dir, inside), /outside|overlap/i);
  for (const change of [
    contract => { contract.profile = 'pytest'; },
    contract => { contract.cases.push(structuredClone(contract.cases[0])); },
    contract => { contract.cases[0].entrypoint = '../greet.cjs'; },
    contract => { contract.cases[0].skip = true; },
    contract => { contract.cases[0].requirementId = 'REQ-002'; },
    contract => { contract.requirements.push({ id: 'REQ-002', description: 'No case.' }); }
  ]) {
    const invalid = authority(t, dir, change);
    assert.throws(() => loadTraceabilityContract(dir, invalid.contractPath), /contract|profile|mapping|case|requirement|entrypoint|field/i);
  }
});

test('public-readable or symlinked operator acceptance files are refused', local, t => {
  const dir = workspace(t);
  const { contractPath } = authority(t, dir);
  fs.chmodSync(contractPath, 0o644);
  assert.throws(() => loadTraceabilityContract(dir, contractPath), /private|permission/i);
  fs.chmodSync(contractPath, 0o600);
  const linked = path.join(path.dirname(contractPath), 'linked.json');
  fs.symlinkSync(contractPath, linked);
  assert.throws(() => loadTraceabilityContract(dir, linked), /symlink|regular/i);
});

test('controller signing an arbitrary local test report does not mint traceability evidence', local, t => {
  const dir = workspace(t);
  const { contractPath } = authority(t, dir);
  recordEvidence(dir, {
    type: 'REQUIREMENT_TRACEABILITY', passed: true, exitCode: 0,
    rawReport: '# tests 1\n# pass 1\n', requirementCoverage: [{ reqId: 'REQ-001', passed: true }],
    details: { traceability: { report: { completed: true }, receipt: { authorityVersion: 2 } } }
  });
  const result = getRequirementTraceabilityEvidence(dir, { contractPath, runnerImage: IMAGE, requiredRequirementIds: ['REQ-001'] });
  assert.equal(result.valid, false);
  assert.match(result.reason, /receipt|report|authentication|binding/i);
});

test('a receipt from an earlier attempt cannot pass without the external latest-attempt authority', local, t => {
  const dir = workspace(t);
  const { contractPath, contract } = authority(t, dir);
  const candidate = proof(contract);
  for (const target of [candidate.report, candidate.receipt]) {
    target.sourceTreeHash = computeSourceTreeHash(dir);
    target.snapshotTreeHash = digest(JSON.stringify(getIsolatedInputManifest(dir)));
  }
  resign(candidate);
  recordEvidence(dir, {
    type: 'REQUIREMENT_TRACEABILITY', passed: true, exitCode: 0,
    rawReport: canonicalJson(candidate.report), artifactDigest: candidate.report.sourceTreeHash,
    details: { traceability: { report: candidate.report, receipt: candidate.receipt } }
  });
  const result = getRequirementTraceabilityEvidence(dir, { contractPath, runnerImage: IMAGE });
  assert.equal(result.valid, false);
  assert.match(result.reason, /attempt|authority|ENOENT/i);
});

test('readback verifies source, contract, external signature and latest-attempt state independently', local, t => {
  const dir = workspace(t);
  const { contractPath, contract } = authority(t, dir);
  const candidate = proof(contract);
  for (const target of [candidate.report, candidate.receipt]) {
    target.sourceTreeHash = computeSourceTreeHash(dir);
    target.snapshotTreeHash = digest(JSON.stringify(getIsolatedInputManifest(dir)));
  }
  resign(candidate);
  const evidence = { type: 'REQUIREMENT_TRACEABILITY', passed: true, exitCode: 0,
    rawReport: canonicalJson(candidate.report), artifactDigest: candidate.report.sourceTreeHash,
    details: { traceability: { report: candidate.report, receipt: candidate.receipt } } };
  recordEvidence(dir, evidence);
  const anchor = { authorityVersion: 2, type: 'REQUIREMENT_TRACEABILITY_ATTEMPT', state: 'passed',
    attemptId: candidate.receipt.attemptId, receiptDigest: digest(canonicalJson(candidate.receipt)),
    sourceTreeHash: candidate.receipt.sourceTreeHash, contractDigest: candidate.receipt.contractDigest, runnerImage: IMAGE };
  const saveAnchor = () => {
    anchor.authorityHmac = authenticateEnvelope(anchor, KEY);
    fs.writeFileSync(`${contractPath}.latest.json`, canonicalJson(anchor), { mode: 0o600 });
  };
  saveAnchor();
  const read = () => getRequirementTraceabilityEvidence(dir, { contractPath, runnerImage: IMAGE });
  assert.equal(read().valid, true, read().reason);
  anchor.state = 'running';
  saveAnchor();
  assert.equal(read().valid, false);
  anchor.state = 'failed';
  saveAnchor();
  assert.equal(read().valid, false);
  anchor.state = 'passed';
  saveAnchor();
  fs.writeFileSync(contractPath, JSON.stringify({ ...contract, requirements: [{ id: 'REQ-001', description: 'Changed meaning.' }] }));
  assert.equal(read().valid, false);
  fs.writeFileSync(contractPath, JSON.stringify(contract));
  assert.equal(read().valid, true);
  const forged = structuredClone(evidence);
  forged.details.traceability.report.tests[0].testId = 'TEST-FABRICATED';
  recordEvidence(dir, forged);
  assert.equal(read().valid, false, 'A fresh project-local signature cannot authenticate modified external evidence.');
  recordEvidence(dir, evidence);
  assert.equal(read().valid, true);
  fs.writeFileSync(path.join(path.dirname(contractPath), '.traceability-evidence.key'), 'c'.repeat(64));
  assert.equal(read().valid, false);
  fs.writeFileSync(path.join(path.dirname(contractPath), '.traceability-evidence.key'), KEY);
  fs.appendFileSync(path.join(dir, 'greet.cjs'), '// changed after execution\n');
  assert.equal(read().valid, false);
});

test('same-millisecond evidence selects the newest append, including a failed retry', t => {
  const dir = workspace(t);
  recordEvidence(dir, { type: 'REQUIREMENT_TRACEABILITY', passed: true, exitCode: 0 });
  const failed = recordEvidence(dir, { type: 'REQUIREMENT_TRACEABILITY', passed: false, exitCode: 1 });
  const registry = loadRegistry(dir);
  const controllerKey = fs.readFileSync(path.join(dir, '.asef', '.controller-evidence.key'), 'utf8').trim();
  for (const entry of registry.records) {
    entry.timestamp = '2026-01-01T00:00:00.000Z';
    entry.authorityHmac = authenticateEnvelope(entry, controllerKey);
  }
  fs.writeFileSync(path.join(dir, '.asef', 'evidence-registry.json'), JSON.stringify(registry));
  const latest = getValidEvidence(dir, 'REQUIREMENT_TRACEABILITY');
  assert.equal(latest.record.id, failed.id);
  assert.equal(latest.valid, false);
  assert.equal(latest.failed, true);
});

test('the verifier fails closed when coverage is requested without an operator contract', async t => {
  const dir = workspace(t);
  const verifier = new IndependentVerifier(dir, {
    executeCommand: async () => ({ passed: true, exitCode: 0, durationMs: 1,
      stdout: '# tests 1\n# pass 1\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n', stderr: '' }),
    runnerIdentity: 'untrusted-output'
  });
  const result = await verifier.verifyProject({ testCommand: 'npm test', requireRequirementCoverage: true });
  assert.equal(result.passed, false);
  assert.match(result.reworkReasons.join('; '), /operator.*contract|traceability.*contract/i);
  assert.equal(result.checks.requirementCoverage[0].passed, false);
  assert.equal(computeSourceTreeHash(dir), result.sourceTreeHash);
});
