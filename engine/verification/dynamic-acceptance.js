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

const probe = path.resolve(__dirname, '../editor/postgres_journey.py');
const hash = data => crypto.createHash('sha256').update(data).digest('hex');
const encode = value => Buffer.from(JSON.stringify(value));
function check(value, reason) {
  if (!value) throw new Error('Dynamic verifier: ' + reason);
}

function inputs({ projectDir, reviewerFile }) {
  const root = fs.realpathSync(projectDir);
  const review = readReviewerFile(root, reviewerFile);
  validateDynamicContract(review.contract);
  check(review.contract.schemaVersion === 2 && !review.contract.browserOnly?.length, 'require protected v2 journeys only');
  const { before } = prepareEditorReport(root, { kind: 'build', reportFormat: 'build-files', report: 'dist' });
  const files = before.map(({ path, sha256, bytes }) => ({ path, sha256, bytes }));
  const scripts = new Set(files.filter(file => /\.m?js$/i.test(file.path)).map(file => file.sha256));
  check(scripts.size, 'missing browser scripts');
  const identity = { version: 1, authority: 'asef-local-dynamic-review', productionQualified: false,
    source: computeEditorSourceHash(root), build: hash(encode(files)), reviewer: review.sha256,
    probe: hash(fs.readFileSync(probe)), cases: review.contract.journeys.map(j => ({
      id: j.id, operations: j.steps?.map(s => s.id) || ['increment']
    })) };
  return { review, scripts, identity };
}

// A challenge lives only in the requesting process. Restarting it invalidates
// all outstanding challenges. The pinned public key comes from the requester.
function issueReview(options, publicKey) {
  check(publicKey?.type === 'public' && publicKey.asymmetricKeyType === 'ed25519', 'expected Ed25519 public key');
  const expected = { ...inputs(options).identity, nonce: crypto.randomBytes(32).toString('hex') };
  const expires = Date.now() + 300000;
  let used = false;
  return {
    challenge: structuredClone(expected),
    consume(envelope) {
      check(!used && Date.now() <= expires, 'spent or expired challenge');
      const { verdict, signature } = structuredClone(envelope);
      check(typeof signature === 'string' && /^[a-f0-9]{128}$/.test(signature) &&
        crypto.verify(null, encode(verdict), publicKey, Buffer.from(signature, 'hex')), 'invalid signature');
      check(isDeepStrictEqual(verdict.challenge, expected) && verdict.passed === true &&
        isDeepStrictEqual({ ...inputs(options).identity, nonce: expected.nonce }, expected), 'stale or substituted inputs');
      used = true;
      return verdict;
    }
  };
}

function runReview({ projectDir, reviewerFile, fixtureDir, python, privateKey, challenge }) {
  const options = { projectDir, reviewerFile };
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
  const result = spawnSync(python, ['-I', probe, '--reviewed'], {
    cwd, input: review.bytes, timeout: 180000, killSignal: 'SIGKILL', maxBuffer: 2097152,
    env: { PATH: '/usr/bin:/bin', HOME: cwd, PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH ||
      path.join(require('node:os').homedir(), '.cache/ms-playwright') }
  });
  check(result.status === 0 && !result.error, 'reviewed probe failed');
  const finished = new Date().toISOString();
  const reports = JSON.parse(result.stdout);
  for (const [key, format, kind, prefix] of [
    ['journey','postgres-journey-json','browser','postgres:'], ['runtime','django-runtime-json','test','api:']
  ]) {
    const raw = JSON.stringify(reports[key]);
    const summary = parseEditorReport(format, kind, raw);
    validateReportTimes(format, raw, started, finished);
    check(summary.passed && summary.contractDigest === identity.reviewer &&
      summary.caseCount === identity.cases.length, 'incomplete or unbound results');
    for (const [index, item] of summary.cases.entries()) {
      const journey = review.contract.journeys[index];
      check(item.id === prefix + journey.id, 'case substitution');
      if (key === 'journey') {
        check(summary.reviewerDigest === identity.reviewer &&
          isDeepStrictEqual(item.steps, journey.steps?.map(step => step.id)) &&
          item.scripts.every(digest => scripts.has(digest)), 'operation or script mismatch');
      }
    }
  }
  check(isDeepStrictEqual(inputs(options).identity, identity), 'inputs changed during execution');
  const verdict = { challenge, started, finished, passed: true, reportDigest: hash(result.stdout) };
  return { verdict, signature: crypto.sign(null, encode(verdict), privateKey).toString('hex') };
}

module.exports = { issueReview, runReview };
