// Test-only supervisor. Its temporary key represents no deployed authority.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const assert = require('node:assert/strict');
const { generateKeyPairSync } = require('node:crypto');
const { issueReview, runReview } = require('../../engine/verification/dynamic-acceptance');

const fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), 'asef-supervisor-'));
try {
  fs.copyFileSync('.env.asef-test', path.join(fixtureDir, '.env.asef-test'));
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const options = { projectDir: process.cwd(), reviewerFile: process.env.ASEF_BOOKING_REVIEW };
  const { challenge, consume } = issueReview(options, publicKey);
  const run = () => runReview({ ...options, fixtureDir, privateKey, challenge, python: process.argv[2] });
  if (process.argv[3] === 'broken') {
    assert.throws(run, /reviewed probe failed/);
    console.log('External verifier rejected a rolled-back write.');
  } else {
    const envelope = run();
    // Exercise acceptance independently of signature validation. Even a
    // correctly signed incomplete verdict must fail with the challenge intact.
    const { createHash, sign } = require('node:crypto');
    function rejectSigned(change, reason, refresh = true) {
      const altered = structuredClone(envelope.verdict);
      change(altered);
      if (refresh && altered.reports) {
        altered.reportDigest = createHash('sha256').update(JSON.stringify(altered.reports)).digest('hex');
      }
      const signature = sign(null, Buffer.from(JSON.stringify(altered)), privateKey).toString('hex');
      assert.throws(() => consume({ verdict: altered, signature }), reason);
    }
    rejectSigned(v => { delete v.reports; }, /report digest/);
    rejectSigned(v => { v.reportDigest = '0'.repeat(64); }, /report digest/, false);
    rejectSigned(v => { v.started = new Date(0).toISOString(); }, /execution window/);
    rejectSigned(v => { v.reports.runtime.results.pop(); }, /incomplete/);
    rejectSigned(v => { v.reports.runtime.migrations = []; }, /migrations/);
    rejectSigned(v => { v.reports.runtime.results[0].denied = 200; }, /incomplete/);
    rejectSigned(v => { v.reports.journey.results[0].steps.reverse(); }, /operation/);
    rejectSigned(v => { v.reports.journey.results[1].scripts = ['0'.repeat(64)]; }, /script/);
    rejectSigned(v => { v.reports.journey.results[1].persisted = false; }, /incomplete/);
    rejectSigned(v => { v.reports.runtime.generated_at = new Date(0).toISOString(); }, /timestamp/);
    rejectSigned(v => { v.reports.runtime.results[0].debug = 'unexpected'; }, /unexpected review fields/);
    const staging = { origin: 'https://stage.example.test', image: 'sha256:' + 'a'.repeat(64),
      rollout: 'trial', hostKey: publicKey };
    assert.throws(() => issueReview({ ...options, staging }, publicKey), /separate host/);
    staging.hostKey = generateKeyPairSync('ed25519').publicKey;
    const remote = issueReview({ ...options, staging }, publicKey);
    const verdict = { ...envelope.verdict, challenge: remote.challenge };
    const signature = require('node:crypto').sign(null, Buffer.from(JSON.stringify(verdict)), privateKey).toString('hex');
    assert.throws(() => remote.consume({ verdict, signature }), /host identity/);
    assert.throws(() => runReview({ ...options, staging }), /runStagingReview/);
    assert.throws(() => consume({ ...envelope, verdict: { ...envelope.verdict, passed: false } }), /signature/);
    assert.throws(() => issueReview(options, publicKey).consume(envelope), /substituted/);
    assert.throws(() => issueReview(options, generateKeyPairSync('ed25519').publicKey).consume(envelope), /signature/);
    const original = fs.readFileSync('dist/app.js');
    try {
      fs.appendFileSync('dist/app.js', '\n// replaced');
      assert.throws(() => consume(envelope), /stale/);
    } finally { fs.writeFileSync('dist/app.js', original); }
    assert.equal(consume(envelope).passed, true);
    assert.throws(() => consume(envelope), /spent/);
    const directory = path.resolve(__dirname, '../../editor-qualification-results');
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(path.join(directory, 'review-' + challenge.nonce + '.json'), JSON.stringify({
      trial: 'temporary-fixture-key', envelope, publicKey: publicKey.export({ type: 'spki', format: 'pem' })
    }), { flag: 'wx', mode: 0o600 });
    console.log('Verified signed review and rejected substituted, stale and replayed results.');
  }
} finally { fs.rmSync(fixtureDir, { recursive: true }); }
