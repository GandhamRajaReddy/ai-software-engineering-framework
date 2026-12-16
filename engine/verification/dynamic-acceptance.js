// Trusted supervisor API. Run from a separate, pinned installation on the
// verifier host. Never import product code or consume editor verdicts.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { isDeepStrictEqual } = require('node:util');
const { readReviewerFile } = require('../editor/reviewer-contract');
const { validateDynamicContract } = require('../editor/architecture');
const { computeEditorSourceHash } = require('../editor/observations');
const { prepareEditorReport, parseEditorReport, validateReportTimes } = require('../editor/reports');

const { stagingBinding, verifyServingHost, checkHostSignature } = require('../deployment/dynamic-staging');

const probe = path.resolve(__dirname, '../editor/postgres_journey.py');
const hash = data => crypto.createHash('sha256').update(data).digest('hex');
const encode = value => Buffer.from(JSON.stringify(value));
function check(value, reason) {
  if (!value) throw new Error('Dynamic verifier: ' + reason);
}

function inputs({ projectDir, reviewerFile, staging }) {
  const root = fs.realpathSync(projectDir);
  const review = readReviewerFile(root, reviewerFile);
  validateDynamicContract(review.contract);
  check(review.contract.schemaVersion === 2 && !review.contract.browserOnly?.length, 'require protected v2 journeys only');
  const { before } = prepareEditorReport(root, { kind: 'build', reportFormat: 'build-files', report: 'dist' });
  const files = before.map(({ path, sha256, bytes }) => ({ path, sha256, bytes }));
  const scripts = new Set(files.filter(file => /\.m?js$/i.test(file.path)).map(file => file.sha256));
  check(scripts.size, 'missing browser scripts');
  const identity = { version: 2, authority: 'asef-local-dynamic-review', productionQualified: false,
    source: computeEditorSourceHash(root), build: hash(encode(files)), reviewer: review.sha256,
    probe: hash(fs.readFileSync(probe)), cases: review.contract.journeys.map(j => ({
      id: j.id, operations: j.steps?.map(s => s.id) || ['increment']
    })) };
  if (staging !== undefined) {
    identity.authority = 'asef-https-staging-review';
    identity.staging = stagingBinding(staging);
  }
  return { review, scripts, identity };
}

// A challenge lives only in the requesting process. Restarting it invalidates
// all outstanding challenges. The pinned public key comes from the requester.
function issueReview(options, publicKey) {
  check(publicKey?.type === 'public' && publicKey.asymmetricKeyType === 'ed25519', 'expected Ed25519 public key');
  const expected = { ...inputs(options).identity, nonce: crypto.randomBytes(32).toString('hex') };
  if (expected.staging) check(!publicKey.equals(options.staging.hostKey), 'use separate host and review keys');
  const issued = Date.now();
  const expires = issued + 300000;
  let used = false;
  return {
    challenge: structuredClone(expected),
    consume(envelope) {
      check(!used && Date.now() <= expires, 'spent or expired challenge');
      const { verdict, signature } = structuredClone(envelope);
      check(typeof signature === 'string' && /^[a-f0-9]{128}$/.test(signature) &&
        crypto.verify(null, encode(verdict), publicKey, Buffer.from(signature, 'hex')), 'invalid signature');
      const current = inputs(options);
      check(isDeepStrictEqual(verdict.challenge, expected) && verdict.passed === true &&
        isDeepStrictEqual({ ...current.identity, nonce: expected.nonce }, expected), 'stale or substituted inputs');
      if (expected.staging) {
        const hosts = ['before', 'after'].map((phase, i) =>
          checkHostSignature(options.staging, expected, phase, verdict.hosts?.[i]?.signature));
        check(isDeepStrictEqual(hosts, verdict.hosts), 'invalid host evidence');
      }
      const { started, finished, reports, reportDigest } = verdict;
      const iso = value => typeof value === 'string' && Number.isFinite(Date.parse(value)) &&
        new Date(value).toISOString() === value;
      check(iso(started) && iso(finished) && Date.parse(started) >= issued - 1000 &&
        Date.parse(started) <= Date.parse(finished) && Date.parse(finished) <= Date.now() + 1000,
        'invalid execution window');
      check(reports && hash(encode(reports)) === reportDigest, 'missing or inconsistent report digest');
      validateEvidence(reports, current, started, finished);
      used = true;
      return verdict;
    }
  };
}

function runReview(options) {
  check(options.staging === undefined, 'use runStagingReview for HTTPS');
  return executeReview(options);
}

async function runStagingReview(options) {
  const { staging, challenge, privateKey } = options;
  const expected = inputs(options).identity;
  check(staging &&
    isDeepStrictEqual({ ...expected, nonce: challenge.nonce }, challenge), 'staging challenge mismatch');
  check(privateKey?.type === 'private' && privateKey.asymmetricKeyType === 'ed25519' &&
    !crypto.createPublicKey(privateKey).equals(staging.hostKey), 'use separate host and review keys');
  const before = await verifyServingHost(staging, challenge, 'before');
  const verdict = executeReview(options);
  const after = await verifyServingHost(staging, challenge, 'after');
  return sign({ ...verdict, hosts: [before, after] }, privateKey);
}

function executeReview(options) {
  const { projectDir, reviewerFile, fixtureDir, python, privateKey, challenge, staging } = options;
  const { review, scripts, identity } = inputs(options);
  check(privateKey?.type === 'private' && privateKey.asymmetricKeyType === 'ed25519', 'expected dedicated signing key');
  check(/^[a-f0-9]{64}$/.test(challenge.nonce) &&
    isDeepStrictEqual({ ...identity, nonce: challenge.nonce }, challenge), 'challenge mismatch');
  const root = fs.realpathSync(projectDir);
  const cwd = fs.realpathSync(fixtureDir);
  const outside = file => path.relative(root, file).startsWith('..' + path.sep);
  check(outside(cwd) && outside(probe) && path.isAbsolute(python) && outside(path.resolve(python)) &&
    outside(fs.realpathSync(python)), 'use external verifier, interpreter and fixture paths');
  const dir = fs.statSync(cwd);
  check(dir.isDirectory() && dir.uid === process.getuid() && !(dir.mode & 0o077), 'private fixture directory required');
  const started = new Date().toISOString();
  const result = spawnSync(python, ['-I', probe, '--reviewed', ...(staging ? [identity.staging.origin] : [])], {
    cwd, input: review.bytes, timeout: 180000, killSignal: 'SIGKILL', maxBuffer: 2097152,
    env: { PATH: '/usr/bin:/bin', HOME: cwd, PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH ||
      path.join(require('node:os').homedir(), '.cache/ms-playwright') }
  });
  check(result.status === 0 && !result.error, 'reviewed probe failed');
  const finished = new Date().toISOString();
  const reports = JSON.parse(result.stdout);
  validateEvidence(reports, { identity, review, scripts }, started, finished);
  check(isDeepStrictEqual(inputs(options).identity, identity), 'inputs changed during execution');
  const verdict = { challenge, started, finished, passed: true, reports, reportDigest: hash(encode(reports)) };
  return staging ? verdict : sign(verdict, privateKey);
}

// Only retain the reporter's fixed schema. No arbitrary log fields, URLs or
// user data may be included in the signed evidence.
function validateEvidence(reports, { identity, review, scripts }, started, finished) {
  function fields(value, names) {
    check(value && typeof value === 'object' && !Array.isArray(value) &&
      isDeepStrictEqual(Object.keys(value).sort(), names.sort()), 'unexpected review fields');
  }
  fields(reports, ['journey', 'runtime']);
  check(encode(reports).length <= 2097152, 'oversized review evidence');
  for (const [key, format, kind, prefix] of [
    ['journey','postgres-journey-json','browser','postgres:'], ['runtime','django-runtime-json','test','api:']
  ]) {
    const report = reports[key];
    fields(report, ['schemaVersion', 'contractDigest', 'generated_at', 'results',
      key === 'journey' ? 'reviewerDigest' : 'migrations']);
    check(typeof report.generated_at === 'string' &&
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|\+00:00)$/.test(report.generated_at),
      'invalid report timestamp');
    const raw = JSON.stringify(report);
    const summary = parseEditorReport(format, kind, raw);
    validateReportTimes(format, raw, started, finished);
    check(summary.passed && summary.contractDigest === identity.reviewer &&
      summary.caseCount === identity.cases.length, 'incomplete or unbound results');
    for (const [index, item] of summary.cases.entries()) {
      const journey = review.contract.journeys[index];
      check(item.id === prefix + journey.id, 'case substitution');
      const result = report.results[index];
      if (key === 'journey') {
        if (journey.steps) {
          fields(result, ['id', 'steps', 'scripts']);
          for (const step of result.steps) fields(step, ['id', 'status']);
        } else fields(result, ['id', 'scripts', 'ownership', 'denied', 'mutation', 'persisted', 'fresh']);
        check(summary.reviewerDigest === identity.reviewer &&
          isDeepStrictEqual(item.steps, journey.steps?.map(step => step.id)) &&
          item.scripts.every(digest => scripts.has(digest)), 'operation or script mismatch');
      } else fields(result, ['id', 'status', 'denied', 'matches']);
    }
  }
}

function sign(verdict, privateKey) {
  return { verdict, signature: crypto.sign(null, encode(verdict), privateKey).toString('hex') };
}

module.exports = { issueReview, runReview, runStagingReview };
