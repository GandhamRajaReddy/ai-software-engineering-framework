// Real Docker qualification. This file is deliberately separate from the unit
// suite and fails when the pinned runner or Docker is unavailable.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { IndependentVerifier } = require('../engine/verification/independent-verifier');
const {
  PROFILE, REPORTER, executeRequirementTraceability, getRequirementTraceabilityEvidence
} = require('../engine/verification/requirement-traceability');

function fixture(t) {
  const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'asef-trace-product-'));
  const authorityDir = fs.mkdtempSync(path.join(os.tmpdir(), 'asef-trace-authority-'));
  for (const dir of [projectDir, authorityDir]) t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.chmodSync(authorityDir, 0o700);
  fs.mkdirSync(path.join(projectDir, '.asef'));
  fs.writeFileSync(path.join(projectDir, '.asef', 'sentinel'), 'controller-only');
  fs.writeFileSync(path.join(projectDir, '.env'), 'TOKEN=must-not-enter-container\n');
  fs.writeFileSync(path.join(projectDir, 'greet.cjs'), `
    const fs = require('node:fs');
    const mode = process.argv[2];
    if (mode === 'greet') console.log('hello ' + process.argv[3]);
    else if (mode === 'upper') process.stdout.write(fs.readFileSync(0, 'utf8').toUpperCase());
    else if (mode === 'boundary') {
      let readOnly = false;
      try { fs.writeFileSync('/workspace/forged', 'changed'); } catch { readOnly = true; }
      fs.writeFileSync('/workspace/.data/scratch', 'disposable');
      console.log(JSON.stringify({ uid: process.getuid(), readOnly,
        privateState: fs.existsSync('/workspace/.asef/sentinel'),
        privateFile: fs.existsSync('/workspace/.env'),
        key: fs.existsSync(process.argv[3]),
        socket: fs.existsSync('/var/run/docker.sock'),
        network: Object.keys(require('node:os').networkInterfaces()) }));
    } else if (mode === 'forge') {
      console.log('REQ-001 AC-GREETING TEST-GREETING passed\\n# tests 1\\n# pass 1\\n# fail 0\\n# cancelled 0\\n# skipped 0\\n# todo 0');
    } else { process.stderr.write('unsupported\\n'); process.exitCode = 2; }
  `);
  fs.writeFileSync(path.join(projectDir, 'unit.test.cjs'), `
    const test = require('node:test'); const assert = require('node:assert/strict');
    test('builder unit test is separate from acceptance IDs', () => { assert.equal(2 + 2, 4); });
  `);
  fs.writeFileSync(path.join(projectDir, '01_requirements_spec.md'),
    '# Requirements\nREQ-001: Greeting.\nREQ-002: Uppercase stdin and reject invalid modes.\nREQ-003: Isolated execution.\nAcceptance criteria are operator-owned.\n');
  const contract = {
    version: 1, profile: PROFILE, workspace: fs.realpathSync(projectDir),
    requirements: [
      { id: 'REQ-001', description: 'Greet a named person.' },
      { id: 'REQ-002', description: 'Uppercase stdin and reject unsupported modes.' },
      { id: 'REQ-003', description: 'Execute without host authority, network or writable source.' }
    ],
    cases: [
      { id: 'AC-GREETING', requirementId: 'REQ-001', testId: 'TEST-GREETING', entrypoint: 'greet.cjs',
        args: ['greet', 'Ada'], stdin: '', expected: { exitCode: 0, stdout: 'hello Ada\n', stderr: '' } },
      { id: 'AC-UPPER', requirementId: 'REQ-002', testId: 'TEST-UPPER', entrypoint: 'greet.cjs',
        args: ['upper'], stdin: 'hello\n', expected: { exitCode: 0, stdout: 'HELLO\n', stderr: '' } },
      { id: 'AC-REJECT', requirementId: 'REQ-002', testId: 'TEST-REJECT', entrypoint: 'greet.cjs',
        args: ['unknown'], stdin: '', expected: { exitCode: 2, stdout: '', stderr: 'unsupported\n' } },
      { id: 'AC-BOUNDARY', requirementId: 'REQ-003', testId: 'TEST-BOUNDARY', entrypoint: 'greet.cjs',
        args: ['boundary', path.join(authorityDir, '.traceability-evidence.key')], stdin: '',
        expected: { exitCode: 0, stdout: JSON.stringify({ uid: 65534, readOnly: true, privateState: false,
          privateFile: false, key: false, socket: false, network: ['lo'] }) + '\n', stderr: '' } }
    ]
  };
  const contractPath = path.join(authorityDir, 'traceability.json');
  fs.writeFileSync(contractPath, JSON.stringify(contract), { mode: 0o600 });
  return { projectDir, contract, contractPath, runnerImage: process.env.ASEF_RUNNER_IMAGE };
}

test('real isolated execution establishes authenticated requirement/case/test coverage and fences aborted retries', async t => {
  const { projectDir, contractPath, runnerImage } = fixture(t);
  const result = await new IndependentVerifier(projectDir, { runnerImage }).verifyProject({
    testCommand: 'node --test unit.test.cjs', traceabilityContractPath: contractPath
  });
  assert.equal(result.passed, true, JSON.stringify(result.reworkReasons));
  assert.ok(result.checks.requirementCoverage.every(item => item.passed));
  const receipt = result.traceabilityEvidenceRecord.details.traceability.receipt;
  const report = result.traceabilityEvidenceRecord.details.traceability.report;
  assert.equal(report.reporter, REPORTER);
  assert.equal(report.tests.length, 4);
  assert.equal(new Set(report.tests.map(item => item.executionId)).size, 4);
  assert.equal(receipt.isMock, false);
  assert.equal(fs.statSync(path.join(path.dirname(contractPath), '.traceability-evidence.key')).mode & 0o077, 0);
  assert.equal(fs.existsSync(path.join(projectDir, '.data')), false);
  const read = () => getRequirementTraceabilityEvidence(projectDir, { contractPath, runnerImage });
  assert.equal(read().valid, true, read().reason);
  const registryPath = path.join(projectDir, '.asef', 'evidence-registry.json');
  const priorRegistry = fs.readFileSync(registryPath, 'utf8');
  const aborted = new AbortController();
  aborted.abort();
  const retry = await executeRequirementTraceability(projectDir, { contractPath, runnerImage, abortSignal: aborted.signal });
  assert.equal(retry.passed, false);
  assert.equal(read().valid, false);
  fs.writeFileSync(registryPath, priorRegistry);
  assert.equal(read().valid, false, 'Restoring an old passing registry must not bypass the external latest-attempt anchor.');
});

test('builder stdout and real skipped Node tests cannot impersonate independent acceptance', async t => {
  const { projectDir, contractPath, contract, runnerImage } = fixture(t);
  contract.requirements = [contract.requirements[0]];
  contract.cases = [{ ...contract.cases[0], args: ['forge'] }];
  fs.writeFileSync(contractPath, JSON.stringify(contract));
  fs.writeFileSync(path.join(projectDir, '01_requirements_spec.md'), 'REQ-001: Greeting\nAcceptance criteria: real greeting.\n');
  fs.writeFileSync(path.join(projectDir, 'unit.test.cjs'), `
    const test = require('node:test');
    test('REQ-001 AC-GREETING TEST-GREETING', { skip: true }, () => {});
  `);
  const result = await new IndependentVerifier(projectDir, { runnerImage }).verifyProject({
    testCommand: 'node --test unit.test.cjs', traceabilityContractPath: contractPath
  });
  assert.equal(result.passed, false);
  assert.equal(result.checks.tests.passed, false);
  assert.equal(result.checks.traceability.passed, false);
  assert.equal(result.checks.requirementCoverage[0].passed, false);
  const forgedExecution = result.traceabilityEvidenceRecord.details.traceability.report.tests[0];
  assert.equal(forgedExecution.observed.completed, true, 'The negative qualification must execute the forged program in Docker.');
  assert.match(forgedExecution.observed.stdout, /TEST-GREETING passed/);
  assert.equal(getRequirementTraceabilityEvidence(projectDir, { contractPath, runnerImage }).valid, false);
});

test('public verify and gate-check commands use current executable acceptance authority', async t => {
  const { projectDir, contractPath, contract, runnerImage } = fixture(t);
  contract.requirements = [contract.requirements[0]];
  contract.cases = [contract.cases[0]];
  fs.writeFileSync(contractPath, JSON.stringify(contract));
  fs.writeFileSync(path.join(projectDir, '01_requirements_spec.md'), 'REQ-001: Greeting\nAcceptance criteria: greet Ada.\n');
  const cli = path.resolve(__dirname, '../bin/asef.js');
  const verified = spawnSync(process.execPath, [cli, 'verify', 'node --test unit.test.cjs',
    '--dir', projectDir, '--traceability-contract', contractPath], { encoding: 'utf8', timeout: 120000 });
  assert.equal(verified.status, 0, [verified.stdout, verified.stderr, verified.error?.message].filter(Boolean).join('\n'));
  const gate = () => spawnSync(process.execPath, [cli, 'gate-check', projectDir,
    '--traceability-contract', contractPath], { encoding: 'utf8', timeout: 30000 });
  const passed = gate();
  assert.match(passed.stdout, /\*\*GATE_5\*\* \|[^\n]*PASSED/, passed.stderr);
  const aborted = new AbortController();
  aborted.abort();
  await executeRequirementTraceability(projectDir, { contractPath, runnerImage, abortSignal: aborted.signal });
  const failed = gate();
  assert.match(failed.stdout, /\*\*GATE_5\*\* \|[^\n]*FAILED/, failed.stderr);
});
