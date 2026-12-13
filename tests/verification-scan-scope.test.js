const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { IndependentVerifier } = require('../engine/verification/independent-verifier');
const { getValidEvidence, verifyEnvelope } = require('../cli/evidence-registry');

function project(t, server) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'asef-scan-scope-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'tests'));
  fs.writeFileSync(path.join(dir, 'package.json'), '{"scripts":{"test":"node --test"}}');
  fs.writeFileSync(path.join(dir, 'server.js'), server);
  fs.writeFileSync(path.join(dir, 'helper.cjs'), 'module.exports = value => value;\n');
  fs.writeFileSync(path.join(dir, 'tests', 'service.test.js'), 'const test = require("node:test"); test("fixture", () => {});\n');
  return { dir, verifier: new IndependentVerifier(dir, {
    runnerIdentity: 'explicit-test-fixture',
    executeCommand: async () => ({ passed: true, exitCode: 0, durationMs: 1,
      stdout: '# tests 1\n# pass 1\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n', stderr: '' })
  }) };
}

test('independent scan covers root runtime and cjs files even when a tests directory exists', async t => {
  const { verifier } = project(t, 'const { exec } = require("node:child_process"); exec(userInput);\n');
  const result = await verifier.verifyProject({ isMock: true, allowMock: true });
  assert.equal(result.passed, false);
  assert.equal(result.checks.security.passed, false);
  assert.deepEqual(result.checks.security.scope.files, ['helper.cjs', 'server.js', 'tests/service.test.js']);
  assert.ok(result.checks.security.findings.some(item => item.file === 'server.js'));
  assert.equal(result.securityEvidenceRecord.type, 'SECURITY_SCAN');
  assert.equal(result.securityEvidenceRecord.passed, false);
});

test('successful fixture scan is authenticated, quarantined, and stale after source modification', async t => {
  const { dir, verifier } = project(t, 'module.exports = () => "hello";\n');
  const result = await verifier.verifyProject({ isMock: true, allowMock: true });
  assert.equal(result.passed, true, JSON.stringify(result.reworkReasons));
  const evidence = getValidEvidence(dir, 'SECURITY_SCAN');
  assert.equal(evidence.valid, false);
  assert.equal(evidence.isMock, true);
  const controllerKey = fs.readFileSync(path.join(dir, '.asef', '.controller-evidence.key'), 'utf8').trim();
  assert.equal(verifyEnvelope(evidence.record, controllerKey), true);
  assert.equal(evidence.record.details.scannedFiles, 3);
  assert.match(evidence.record.authorityHmac, /^[a-f0-9]{64}$/);
  assert.match(evidence.record.details.rawReportDigest, /^[a-f0-9]{64}$/);
  fs.appendFileSync(path.join(dir, 'server.js'), '// changed after verification\n');
  assert.equal(getValidEvidence(dir, 'SECURITY_SCAN').stale, true);
});
