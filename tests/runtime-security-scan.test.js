const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { scanRuntimeSecurity, SCAN_ROOTS, EXCEPTIONS_PATH } = require('../scripts/runtime-security-scan');

const REPO = path.resolve(__dirname, '..');

function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'asef-runtime-scan-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const directory of SCAN_ROOTS) fs.mkdirSync(path.join(root, directory), { recursive: true });
  fs.copyFileSync(path.join(REPO, 'cli/skillspector-scanner.js'), path.join(root, 'cli/skillspector-scanner.js'));
  fs.copyFileSync(path.join(REPO, EXCEPTIONS_PATH), path.join(root, EXCEPTIONS_PATH));
  return root;
}

test('shared runtime security gate reports its complete scope and exact reviewed detector matches', () => {
  const report = scanRuntimeSecurity(REPO);
  assert.equal(report.passed, true, JSON.stringify(report.errors));
  for (const directory of ['skills', 'engine', 'benchmarks', 'bin', 'cli', 'operations', 'scripts', 'resources']) {
    assert.ok(report.scope.includes(directory), directory);
  }
  assert.equal(report.acceptedFindings.length, 3);
  assert.ok(report.acceptedFindings.every(finding => finding.filename === 'cli/skillspector-scanner.js'));
  assert.equal(report.summary.critical, 0);
  assert.equal(report.summary.high, 0);
});

test('real unsafe snippets remain blocked in every operational directory', t => {
  const root = fixture(t);
  for (const directory of ['bin', 'cli', 'engine', 'operations', 'scripts', 'resources']) {
    const filename = path.join(root, directory, 'unsafe.js');
    fs.writeFileSync(filename, 'child_process.exec(userInput);\n');
    const report = scanRuntimeSecurity(root);
    assert.equal(report.passed, false, directory);
    assert.ok(report.findings.some(finding => finding.filename === `${directory}/unsafe.js` && finding.ruleId === 'SEC-003'));
    fs.rmSync(filename);
  }
});

test('unchanged detector lines cannot exempt added executable or instruction payloads', t => {
  const root = fixture(t);
  const scanner = path.join(root, 'cli/skillspector-scanner.js');
  fs.appendFileSync(scanner, '\nchild_process.exec(userInput);\n');
  const report = scanRuntimeSecurity(root);
  assert.equal(report.passed, false);
  assert.ok(report.errors.some(error => /stale.*exception|exception.*digest/i.test(error)));
  assert.ok(report.findings.some(finding => finding.ruleId === 'SEC-003' && finding.filename === 'cli/skillspector-scanner.js'));
});

test('reviewed line content is not an exception when copied into another file', t => {
  const root = fixture(t);
  const rule = fs.readFileSync(path.join(root, 'cli/skillspector-scanner.js'), 'utf8').split('\n')[16];
  fs.writeFileSync(path.join(root, 'engine', 'injected.js'), '\n'.repeat(16) + rule + '\n');
  const report = scanRuntimeSecurity(root);
  assert.equal(report.passed, false);
  assert.equal(report.acceptedFindings.length, 3);
  assert.ok(report.findings.some(finding => finding.filename === 'engine/injected.js' && finding.ruleId === 'SEC-001'));
});

test('reviewed detector digests normalize checkout line endings only', t => {
  const root = fixture(t);
  const filename = path.join(root, 'cli/skillspector-scanner.js');
  const original = fs.readFileSync(filename, 'utf8');
  fs.writeFileSync(filename, original.replace(/\r\n/g, '\n').replace(/\n/g, '\r\n'));
  assert.equal(scanRuntimeSecurity(root).passed, true);
  fs.appendFileSync(filename, ' ');
  assert.equal(scanRuntimeSecurity(root).passed, false);
});

test('stale, duplicated, relocated, and broadened exceptions fail closed', t => {
  const root = fixture(t);
  const filename = path.join(root, EXCEPTIONS_PATH);
  const original = JSON.parse(fs.readFileSync(filename, 'utf8'));
  const variants = [
    manifest => { manifest.exceptions[0].lineSha256 = '0'.repeat(64); },
    manifest => { manifest.exceptions[0].lineNumber += 1; },
    manifest => { manifest.exceptions.push({ ...manifest.exceptions[0] }); },
    manifest => { manifest.exceptions[0].filename = 'engine/anything.js'; },
    manifest => { manifest.exceptions[0].ruleId = 'SEC-003'; },
    manifest => { manifest.exceptions[0].extra = 'unreviewed'; }
  ];
  for (const mutate of variants) {
    const manifest = structuredClone(original);
    mutate(manifest);
    fs.writeFileSync(filename, JSON.stringify(manifest));
    const report = scanRuntimeSecurity(root);
    assert.equal(report.passed, false);
    assert.ok(report.errors.length > 0);
  }
});

test('missing scan roots and linked inputs cannot disappear from the security gate', t => {
  const root = fixture(t);
  fs.rmSync(path.join(root, 'operations'), { recursive: true });
  assert.equal(scanRuntimeSecurity(root).passed, false);
  fs.mkdirSync(path.join(root, 'operations'));
  const target = path.join(root, 'resources');
  fs.symlinkSync(target, path.join(root, 'operations', 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
  const report = scanRuntimeSecurity(root);
  assert.equal(report.passed, false);
  assert.ok(report.errors.some(error => /link/i.test(error)));
});

test('operational service files and nested tests remain visible to the runtime scan', t => {
  const root = fixture(t);
  fs.mkdirSync(path.join(root, 'operations', 'tests'));
  fs.writeFileSync(path.join(root, 'operations', 'tests', 'unsafe.service'), 'ExecStart=sudo worker\n');
  const report = scanRuntimeSecurity(root);
  assert.equal(report.passed, false);
  assert.ok(report.findings.some(finding => finding.filename === 'operations/tests/unsafe.service' && finding.ruleId === 'SEC-004'));
});
