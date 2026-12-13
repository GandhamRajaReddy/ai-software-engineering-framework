/**
 * Controller-owned black-box acceptance for the single-host Node CLI profile.
 * The product never imports this runner, sees its authority key, or reports IDs.
 * Each stable test ID names an independently executed assertion in the contract.
 */
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const {
  canonicalJson, authenticateEnvelope, verifyEnvelope, computeSourceTreeHash,
  recordEvidence, getValidEvidence
} = require('../../cli/evidence-registry');
const {
  createIsolatedAcceptanceRunner, getIsolatedInputManifest
} = require('../runtime/isolated-test-runner');
const { FileLock } = require('../persistence/persistence-adapter');

const PROFILE = 'node-cli-acceptance-v1';
const REPORTER = 'asef-controller-node-cli-v1';
const KEY_FILE = '.traceability-evidence.key';
const MAX_AGE_MS = 60 * 60 * 1000;
const IMAGE = /^[a-z0-9][a-z0-9./:_-]*@sha256:[a-f0-9]{64}$/;
const HASH = /^[a-f0-9]{64}$/;
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const activeAuthorities = new Set();
const digest = value => crypto.createHash('sha256').update(value).digest('hex');
const snapshotHash = projectDir => digest(JSON.stringify(getIsolatedInputManifest(projectDir)));

function exactFields(value, required, optional = []) {
  return value && typeof value === 'object' && !Array.isArray(value) &&
    required.every(key => Object.hasOwn(value, key)) &&
    Object.keys(value).every(key => [...required, ...optional].includes(key));
}

function smallString(value, maximum) {
  return typeof value === 'string' && !value.includes('\0') && Buffer.byteLength(value) <= maximum;
}

function validateContract(contract) {
  if (!exactFields(contract, ['version', 'profile', 'workspace', 'requirements', 'cases']) ||
      contract.version !== 1 || contract.profile !== PROFILE || !path.isAbsolute(contract.workspace || '')) {
    throw new Error(`Unsupported traceability contract profile or fields. Only ${PROFILE} is qualified.`);
  }
  if (!Array.isArray(contract.requirements) || !contract.requirements.length || contract.requirements.length > 128 ||
      contract.requirements.some(item => !exactFields(item, ['id', 'description']) || !/^REQ-\d{3}$/.test(item.id) ||
        !smallString(item.description, 4096) || !item.description.trim())) {
    throw new Error('The traceability contract requires explicit requirement IDs and descriptions.');
  }
  const ids = new Set(contract.requirements.map(item => item.id));
  if (ids.size !== contract.requirements.length) throw new Error('Duplicate requirement IDs in the traceability contract.');
  if (!Array.isArray(contract.cases) || !contract.cases.length || contract.cases.length > 40 ||
      contract.cases.some(item => !exactFields(item, ['id', 'requirementId', 'testId', 'entrypoint', 'args', 'stdin', 'expected']) ||
        !/^AC-[\w-]{1,80}$/.test(item.id) || !ids.has(item.requirementId) || !/^TEST-[\w-]{1,80}$/.test(item.testId) ||
        !/^(?:[\w-]+\/)*[\w-][\w.-]*\.(?:js|cjs|mjs)$/.test(item.entrypoint) ||
        !Array.isArray(item.args) || item.args.length > 32 || item.args.some(arg => !smallString(arg, 4096)) ||
        !smallString(item.stdin, 65536) || !exactFields(item.expected, ['exitCode', 'stdout', 'stderr']) ||
        !Number.isSafeInteger(item.expected.exitCode) || item.expected.exitCode < 0 || item.expected.exitCode >= 124 ||
        !smallString(item.expected.stdout, 65536) || !smallString(item.expected.stderr, 65536)) ||
      new Set(contract.cases.map(item => item.id)).size !== contract.cases.length ||
      new Set(contract.cases.map(item => item.testId)).size !== contract.cases.length ||
      contract.requirements.some(item => !contract.cases.some(candidate => candidate.requirementId === item.id))) {
    throw new Error('Every requirement needs unique acceptance case/test mappings and a bounded Node CLI command with exact expected observations.');
  }
}

function readPrivateFile(file, limit = 262144) {
  const descriptor = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const stat = fs.fstatSync(descriptor);
    if (!stat.isFile() || stat.uid !== process.getuid() || stat.mode & 0o077 || stat.nlink !== 1 || stat.size > limit) {
      throw new Error('Traceability authority files must be private regular files owned by the controller.');
    }
    return fs.readFileSync(descriptor, 'utf8');
  } finally {
    fs.closeSync(descriptor);
  }
}

function loadTraceabilityContract(projectDir, contractPath) {
  if (process.platform !== 'linux' || !path.isAbsolute(contractPath || '')) {
    throw new Error('Executable traceability requires Linux and an absolute operator-owned contract path.');
  }
  const workspace = fs.realpathSync(projectDir);
  const absolute = path.resolve(contractPath);
  const directory = path.dirname(absolute);
  const overlaps = (a, b) => a === b || a.startsWith(b + path.sep) || b.startsWith(a + path.sep);
  if (overlaps(workspace, directory)) throw new Error('The traceability contract authority directory must be outside the workspace without overlap.');
  if (fs.realpathSync(directory) !== directory || fs.lstatSync(absolute).isSymbolicLink()) {
    throw new Error('Traceability authority paths must not contain symlinks.');
  }
  const stat = fs.statSync(directory);
  if (!stat.isDirectory() || stat.uid !== process.getuid() || stat.mode & 0o077) {
    throw new Error('The traceability contract directory must be private to the controller.');
  }
  const contract = JSON.parse(readPrivateFile(absolute));
  validateContract(contract);
  if (contract.workspace !== workspace) throw new Error('The operator traceability contract belongs to a different workspace.');
  return { contract, contractDigest: digest(canonicalJson(contract)), contractPath: absolute };
}

function readAuthorityKey(contractPath, create = false) {
  const file = path.join(path.dirname(contractPath), KEY_FILE);
  if (create && !fs.existsSync(file)) {
    let descriptor;
    try {
      descriptor = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
      fs.writeFileSync(descriptor, crypto.randomBytes(32).toString('hex'));
      fs.fsyncSync(descriptor);
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    } finally {
      if (descriptor !== undefined) fs.closeSync(descriptor);
    }
  }
  const key = readPrivateFile(file, 4096).trim();
  if (!HASH.test(key)) throw new Error('Invalid controller traceability evidence key.');
  return key;
}

function declaredRequirementIds(projectDir) {
  const file = ['01_requirements_spec.md', '01_requirements.md'].find(name => fs.existsSync(path.join(projectDir, name)));
  if (!file) return [];
  return [...new Set((fs.readFileSync(path.join(projectDir, file), 'utf8').match(/\bREQ-\d{3}\b/gi) || []).map(id => id.toUpperCase()))];
}

function writeAttemptAnchor(contractPath, state, key) {
  const target = `${contractPath}.latest.json`;
  const temporary = `${target}.${crypto.randomUUID()}.tmp`;
  const record = { ...state, authorityVersion: 2, type: 'REQUIREMENT_TRACEABILITY_ATTEMPT' };
  record.authorityHmac = authenticateEnvelope(record, key);
  let descriptor;
  try {
    descriptor = fs.openSync(temporary, 'wx', 0o600);
    fs.writeFileSync(descriptor, canonicalJson(record));
    fs.fsyncSync(descriptor);
    fs.closeSync(descriptor);
    descriptor = undefined;
    fs.renameSync(temporary, target);
    descriptor = fs.openSync(path.dirname(target), 'r');
    fs.fsyncSync(descriptor);
  } finally {
    if (descriptor !== undefined) fs.closeSync(descriptor);
    fs.rmSync(temporary, { force: true });
  }
}

function verifyLatestAttempt(contractPath, receipt, key) {
  let anchor;
  try { anchor = JSON.parse(readPrivateFile(`${contractPath}.latest.json`)); }
  catch (error) { throw new Error(`Latest traceability attempt authority is unavailable: ${error.message}`); }
  return verifyEnvelope(anchor, key) && anchor.type === 'REQUIREMENT_TRACEABILITY_ATTEMPT' &&
    anchor.state === 'passed' && anchor.attemptId === receipt.attemptId &&
    anchor.receiptDigest === digest(canonicalJson(receipt)) &&
    ['sourceTreeHash', 'contractDigest', 'runnerImage'].every(name => anchor[name] === receipt[name]);
}

function coverageFor(contract, ids, passed = false) {
  const cases = Array.isArray(contract?.cases) ? contract.cases : [];
  return ids.map(reqId => ({ reqId, passed,
    caseIds: cases.filter(item => item?.requirementId === reqId).map(item => item.id),
    testIds: cases.filter(item => item?.requirementId === reqId).map(item => item.testId)
  }));
}

/** Recompute assertions and verify the external authority; never infer IDs from text. */
function validateTraceabilityReport({
  contract, contractDigest, requiredRequirementIds = [], report, receipt, key,
  runnerImage, sourceTreeHash, snapshotTreeHash, expectedAttemptId, now = Date.now()
} = {}) {
  const reasons = [];
  const ids = Array.isArray(requiredRequirementIds) ? requiredRequirementIds : [];
  try {
    validateContract(contract);
    const expectedIds = contract.requirements.map(item => item.id).sort();
    if (!ids.length || new Set(ids).size !== ids.length || canonicalJson([...ids].sort()) !== canonicalJson(expectedIds)) {
      reasons.push('Declared requirements do not exactly match the operator contract.');
    }
    if (!verifyEnvelope(receipt, key) || receipt.type !== 'REQUIREMENT_TRACEABILITY_RECEIPT' || receipt.isMock !== false) {
      reasons.push('Traceability receipt authentication failed or the receipt is quarantined as mock evidence.');
    }
    if (!exactFields(report, ['version', 'profile', 'reporter', 'attemptId', 'sourceTreeHash', 'snapshotTreeHash',
      'contractDigest', 'runnerImage', 'startedAt', 'finishedAt', 'completed', 'tests']) ||
        report.version !== 1 || report.profile !== PROFILE || report.reporter !== REPORTER || report.completed !== true ||
        !UUID.test(report.attemptId || '') || !Array.isArray(report.tests)) {
      reasons.push('Missing, incomplete or unsupported traceability report/reporter.');
      return { passed: false, reasons, coverage: coverageFor(contract, ids) };
    }
    if (!IMAGE.test(runnerImage || '') || !HASH.test(sourceTreeHash || '') || !HASH.test(snapshotTreeHash || '') ||
        contractDigest !== digest(canonicalJson(contract)) || receipt.reportDigest !== digest(canonicalJson(report)) ||
        expectedAttemptId && expectedAttemptId !== report.attemptId ||
        ['profile', 'reporter', 'attemptId', 'sourceTreeHash', 'snapshotTreeHash', 'contractDigest', 'runnerImage'].some(name => receipt[name] !== report[name]) ||
        report.sourceTreeHash !== sourceTreeHash || report.snapshotTreeHash !== snapshotTreeHash ||
        report.contractDigest !== contractDigest || report.runnerImage !== runnerImage) {
      reasons.push('Traceability source, snapshot, contract, image, attempt or report digest binding mismatch.');
    }
    const timestamp = Date.parse(receipt.timestamp);
    if (!Number.isFinite(timestamp) || now - timestamp > MAX_AGE_MS || timestamp > now + 5000 ||
        !Number.isSafeInteger(report.startedAt) || !Number.isSafeInteger(report.finishedAt) ||
        report.startedAt > report.finishedAt || report.finishedAt > timestamp || timestamp - report.startedAt > MAX_AGE_MS) {
      reasons.push('The traceability receipt is stale or has invalid execution times.');
    }
    const executionIds = new Set();
    const seenCases = new Set();
    const seenTests = new Set();
    if (report.tests.length !== contract.cases.length) reasons.push('Every acceptance case must execute exactly once; tests are missing or duplicated.');
    for (const result of report.tests) {
      const item = contract.cases.find(candidate => candidate.id === result?.caseId);
      if (!item || !exactFields(result, ['requirementId', 'caseId', 'testId', 'executionId', 'command', 'startedAt', 'finishedAt', 'status', 'observed']) ||
          result.testId !== item.testId || result.requirementId !== item.requirementId || seenCases.has(result.caseId) ||
          seenTests.has(result.testId) || !UUID.test(result.executionId || '') || executionIds.has(result.executionId) ||
          canonicalJson(result.command) !== canonicalJson(['node', `/workspace/${item.entrypoint}`, ...item.args])) {
        reasons.push('Unknown, duplicate or mismatched acceptance case/test/execution ID or command.');
        continue;
      }
      seenCases.add(result.caseId);
      seenTests.add(result.testId);
      executionIds.add(result.executionId);
      if (!Number.isSafeInteger(result.startedAt) || !Number.isSafeInteger(result.finishedAt) ||
          result.startedAt < report.startedAt || result.finishedAt < result.startedAt || result.finishedAt > report.finishedAt ||
          !exactFields(result.observed, ['completed', 'exitCode', 'stdout', 'stderr']) || result.observed.completed !== true ||
          result.status !== 'passed' || !observationsMatch(item, result.observed)) {
        reasons.push(`Test ${item.testId} has no complete passing execution with the expected observations.`);
      }
    }
    if (seenCases.size !== contract.cases.length) reasons.push('The execution report omits mandatory acceptance cases.');
  } catch (error) {
    reasons.push(`Invalid traceability report or receipt: ${error.message}`);
  }
  const passed = reasons.length === 0;
  return { passed, reasons, coverage: coverageFor(contract, ids, passed) };
}

function observationsMatch(item, observed) {
  try {
    assert.equal(observed.completed, true);
    assert.equal(observed.exitCode, item.expected.exitCode);
    assert.equal(observed.stdout, item.expected.stdout);
    assert.equal(observed.stderr, item.expected.stderr);
    return true;
  } catch {
    return false;
  }
}

async function executeTraceabilityAttempt(projectDir, {
  contractPath, runnerImage = process.env.ASEF_RUNNER_IMAGE, requiredRequirementIds = declaredRequirementIds(projectDir),
  abortSignal = null, isMock = false
}, loaded, key, lock) {
  const runner = createIsolatedAcceptanceRunner(runnerImage);
  const sourceTreeHash = computeSourceTreeHash(projectDir);
  const snapshotTreeHash = snapshotHash(projectDir);
  const report = {
    version: 1, profile: PROFILE, reporter: REPORTER, attemptId: crypto.randomUUID(),
    sourceTreeHash, snapshotTreeHash, contractDigest: loaded.contractDigest, runnerImage,
    startedAt: Date.now(), finishedAt: null, completed: false, tests: []
  };
  const issues = [];
  const attempt = { attemptId: report.attemptId, sourceTreeHash, contractDigest: loaded.contractDigest, runnerImage };
  writeAttemptAnchor(contractPath, { ...attempt, state: 'running', receiptDigest: null }, key);
  for (const item of loaded.contract.cases) {
    const remaining = 120000 - (Date.now() - report.startedAt);
    if (abortSignal?.aborted || remaining <= 0) {
      issues.push('Acceptance execution was aborted or exceeded its total time budget.');
      break;
    }
    const startedAt = Date.now();
    const execution = await runner(item, { projectDir, timeoutMs: Math.min(30000, remaining), abortSignal, expectedSourceTreeHash: sourceTreeHash });
    const outputFits = [execution.stdout, execution.stderr].every(value => Buffer.byteLength(value) <= 65536);
    const bounded = value => Buffer.from(value).subarray(0, 65536).toString('utf8');
    const observed = { completed: execution.completed && outputFits, exitCode: execution.exitCode,
      stdout: bounded(execution.stdout), stderr: bounded(execution.stderr) };
    if (!outputFits) issues.push(`Test ${item.testId} exceeded the acceptance observation size limit.`);
    if (!execution.completed) issues.push(`Test ${item.testId} did not complete in isolation: ${(execution.error || 'runner interrupted').slice(0, 800)}`);
    if (execution.sourceTreeHash !== sourceTreeHash || execution.snapshotTreeHash !== snapshotTreeHash) {
      observed.completed = false;
      issues.push(`Source snapshot binding failed for test ${item.testId}.`);
    }
    report.tests.push({
      requirementId: item.requirementId, caseId: item.id, testId: item.testId,
      executionId: execution.executionId, command: ['node', `/workspace/${item.entrypoint}`, ...item.args],
      startedAt, finishedAt: Date.now(), status: observationsMatch(item, observed) ? 'passed' : 'failed', observed
    });
  }
  report.finishedAt = Date.now();
  report.completed = report.tests.length === loaded.contract.cases.length && report.tests.every(result => result.observed.completed === true);
  if (computeSourceTreeHash(projectDir) !== sourceTreeHash) issues.push('Project inputs changed during acceptance execution.');
  const current = loadTraceabilityContract(projectDir, loaded.contractPath);
  if (current.contractDigest !== loaded.contractDigest || readAuthorityKey(loaded.contractPath) !== key) {
    issues.push('The operator traceability contract or authority changed during execution.');
  }
  const receipt = {
    authorityVersion: 2, type: 'REQUIREMENT_TRACEABILITY_RECEIPT', profile: PROFILE, reporter: REPORTER,
    attemptId: report.attemptId, sourceTreeHash, snapshotTreeHash, contractDigest: loaded.contractDigest, runnerImage,
    isMock: Boolean(isMock), reportDigest: digest(canonicalJson(report)), timestamp: new Date().toISOString()
  };
  receipt.authorityHmac = authenticateEnvelope(receipt, key);
  const checked = validateTraceabilityReport({
    ...loaded, requiredRequirementIds, report, receipt, key, runnerImage, sourceTreeHash, snapshotTreeHash,
    expectedAttemptId: report.attemptId
  });
  const reasons = [...issues, ...checked.reasons];
  const passed = reasons.length === 0;
  const coverage = coverageFor(loaded.contract, requiredRequirementIds, passed);
  const evidenceRecord = recordEvidence(projectDir, {
    type: 'REQUIREMENT_TRACEABILITY', command: `asef ${PROFILE}`, exitCode: passed ? 0 : 1, passed,
    isMock: Boolean(isMock), reviewer: 'test_lead', durationMs: report.finishedAt - report.startedAt,
    rawReport: canonicalJson(report), runnerIdentity: `isolated-docker-runner@${runnerImage}`,
    artifactDigest: sourceTreeHash, requirementCoverage: coverage,
    summary: passed ? 'Every operator-owned acceptance assertion executed and passed.' : reasons.join('; '),
    details: { requirementCoverage: coverage, traceability: { report, receipt }, reasons },
    provenance: { agent: 'test_lead', backend: REPORTER, loadedSkills: [] }
  });
  // Reentrant acquisition verifies that this process still owns the file lock.
  lock.acquire();
  lock.release();
  writeAttemptAnchor(contractPath, {
    ...attempt, state: passed ? 'passed' : 'failed', receiptDigest: digest(canonicalJson(receipt))
  }, key);
  return { passed, coverage, reasons, evidenceRecord };
}

async function executeRequirementTraceability(projectDir, options = {}) {
  const loaded = loadTraceabilityContract(projectDir, options.contractPath);
  const authority = loaded.contractPath;
  if (activeAuthorities.has(authority)) throw new Error('A traceability attempt is already running for this authority.');
  const lock = new FileLock(`${authority}.lock`, { timeoutMs: 1000 });
  lock.acquire();
  activeAuthorities.add(authority);
  try {
    return await executeTraceabilityAttempt(projectDir, { ...options, contractPath: authority }, loaded, readAuthorityKey(authority, true), lock);
  } finally {
    activeAuthorities.delete(authority);
    lock.release();
  }
}

function getRequirementTraceabilityEvidence(projectDir, {
  contractPath, runnerImage = process.env.ASEF_RUNNER_IMAGE, requiredRequirementIds = declaredRequirementIds(projectDir)
} = {}) {
  try {
    const loaded = loadTraceabilityContract(projectDir, contractPath);
    const evidence = getValidEvidence(projectDir, 'REQUIREMENT_TRACEABILITY');
    if (!evidence.valid) return { ...evidence, coverage: [], reasons: [evidence.reason] };
    const { report, receipt } = evidence.record.details?.traceability || {};
    const key = readAuthorityKey(loaded.contractPath);
    const checked = validateTraceabilityReport({
      ...loaded, requiredRequirementIds, report, receipt, key, runnerImage,
      sourceTreeHash: computeSourceTreeHash(projectDir), snapshotTreeHash: snapshotHash(projectDir)
    });
    if (evidence.record.details.rawReportDigest !== receipt?.reportDigest ||
        evidence.record.artifactDigest !== report?.sourceTreeHash) {
      checked.reasons.push('The evidence envelope does not bind the authenticated acceptance report.');
      checked.passed = false;
    }
    if (checked.passed && !verifyLatestAttempt(loaded.contractPath, receipt, key)) {
      checked.reasons.push('The receipt is not the latest completed passing traceability attempt.');
      checked.passed = false;
    }
    return { valid: checked.passed, reason: checked.reasons.join('; '), reasons: checked.reasons,
      coverage: checked.passed ? checked.coverage : coverageFor(loaded.contract, requiredRequirementIds), record: evidence.record };
  } catch (error) {
    return { valid: false, reason: error.message, reasons: [error.message], coverage: [] };
  }
}

module.exports = {
  PROFILE, REPORTER, loadTraceabilityContract, declaredRequirementIds, validateTraceabilityReport,
  executeRequirementTraceability, getRequirementTraceabilityEvidence
};
