const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const { ApprovalManager } = require('../engine/governance/approval-manager');
const {
  validateOperators, createApprovalRequest, signOperatorApproval, verifyOperatorApproval,
  MAX_TOKEN_TTL_MS
} = require('../engine/governance/operator-identity');

function fixture(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'asef-operator-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const workspace = path.join(base, 'workspace');
  const controllerRoot = path.join(base, 'controller');
  const keys = path.join(base, 'operator-keys');
  for (const directory of [workspace, controllerRoot, keys]) fs.mkdirSync(directory, { mode: 0o700 });
  const operators = {};
  const privateFiles = {};
  for (const actor of ['alice', 'bob']) {
    const pair = crypto.generateKeyPairSync('ed25519');
    operators[actor] = { role: 'release-director', publicKey: pair.publicKey.export({ type: 'spki', format: 'pem' }) };
    privateFiles[actor] = path.join(keys, actor + '.pem');
    fs.writeFileSync(privateFiles[actor], pair.privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  }
  const now = Date.now();
  const context = { workspace, controllerRoot, operators, contractDigest: 'a'.repeat(64), environment: 'production' };
  const record = {
    id: 'APR-1700000000000-fixture', status: 'PENDING', projectId: 'example-api',
    operation: 'DEPLOY_PRODUCTION', expiresAtMs: now + 3600000,
    details: { contractDigest: context.contractDigest, environment: context.environment,
      artifactDigest: 'sha256:' + 'b'.repeat(64), acceptanceHmac: 'c'.repeat(64) }
  };
  record.scopeKey = `production:${context.environment}:${record.details.artifactDigest}:${record.details.acceptanceHmac}`;
  const request = createApprovalRequest(record, context);
  return { base, workspace, controllerRoot, operators, privateFiles, now, record, request, context };
}

test('production operator trust requires distinct Ed25519 public keys and authorized roles', t => {
  const { operators, privateFiles } = fixture(t);
  const validated = validateOperators(operators);
  assert.match(validated.alice.keyId, /^[a-f0-9]{64}$/);
  assert.notEqual(validated.alice.keyId, validated.bob.keyId);
  assert.throws(() => validateOperators({ alice: 'release-director' }), /public key/i);
  assert.throws(() => validateOperators({ alice: operators.alice, bob: operators.alice }), /distinct/);
  assert.throws(() => validateOperators({ alice: { ...operators.alice, role: 'builder' } }), /not authorized/);
  assert.throws(() => validateOperators({ alice: {
    ...operators.alice, publicKey: fs.readFileSync(privateFiles.alice, 'utf8')
  } }), /public key/i);
  const rsa = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey;
  assert.throws(() => validateOperators({ alice: {
    ...operators.alice, publicKey: rsa.export({ type: 'spki', format: 'pem' })
  } }), /Ed25519/);
});

test('independent operator signature binds the exact request, image, environment and acceptance contract', t => {
  const { request, operators, privateFiles, now } = fixture(t);
  const token = signOperatorApproval(request, 'alice', privateFiles.alice, { now });
  const claims = verifyOperatorApproval(token, request, operators, { now });
  assert.equal(claims.sub, 'alice');
  assert.equal(claims.role, 'release-director');
  assert.equal(claims.artifactDigest, request.artifactDigest);
  assert.equal(claims.contractDigest, request.contractDigest);
  assert.equal(claims.acceptanceHmac, request.acceptanceHmac);
  assert.equal(claims.environment, request.environment);
  assert.equal(claims.exp, now + MAX_TOKEN_TTL_MS);
  assert.equal(claims.keyId, validateOperators(operators).alice.keyId);
  for (const [field, value] of Object.entries({
    approvalId: 'APR-another-request', projectId: 'another-project', environment: 'staging',
    artifactDigest: 'sha256:' + 'd'.repeat(64), contractDigest: 'e'.repeat(64), acceptanceHmac: 'f'.repeat(64)
  })) {
    const changed = structuredClone(request);
    changed[field] = value;
    changed.scopeKey = `production:${changed.environment}:${changed.artifactDigest}:${changed.acceptanceHmac}`;
    assert.throws(() => verifyOperatorApproval(token, changed, operators, { now }), /does not match/, field);
  }
});

test('claiming another operator name or changing a signed identity cannot authenticate', t => {
  const { request, operators, privateFiles, now } = fixture(t);
  assert.throws(() => signOperatorApproval(request, 'alice', privateFiles.bob), /does not authenticate/);
  assert.throws(() => signOperatorApproval(request, 'mallory', privateFiles.alice), /not authorized/);
  assert.throws(() => signOperatorApproval(request, 'alice'), /private-key/);
  const token = signOperatorApproval(request, 'alice', privateFiles.alice, { now });
  const parts = token.split('.');
  const claims = JSON.parse(Buffer.from(parts[1], 'base64url'));
  claims.sub = 'bob';
  claims.keyId = validateOperators(operators).bob.keyId;
  parts[1] = Buffer.from(JSON.stringify(claims)).toString('base64url');
  assert.throws(() => verifyOperatorApproval(parts.join('.'), request, operators, { now }), /signature/);
  assert.throws(() => verifyOperatorApproval(token, request, { alice: operators.alice }, { now }), /trust/);
});

test('operator approval expires, cannot extend request expiry, and supports explicit historical verification', t => {
  const { request, operators, privateFiles, now } = fixture(t);
  const shortRequest = { ...request, expiresAtMs: now + 1000 };
  const token = signOperatorApproval(shortRequest, 'alice', privateFiles.alice, { now });
  assert.equal(verifyOperatorApproval(token, shortRequest, operators, { now }).exp, now + 1000);
  assert.throws(() => verifyOperatorApproval(token, shortRequest, operators, { now: now + 1000 }), /expired/);
  assert.equal(verifyOperatorApproval(token, shortRequest, operators, { now: now + 500 }).sub, 'alice');
  assert.throws(() => signOperatorApproval(request, 'alice', privateFiles.alice,
    { now, ttlMs: MAX_TOKEN_TTL_MS + 1 }), /five minutes/);
  const futureToken = signOperatorApproval(request, 'alice', privateFiles.alice, { now: now + 60000 });
  assert.throws(() => verifyOperatorApproval(futureToken, request, operators, { now }), /lifetime/);
  assert.throws(() => signOperatorApproval(shortRequest, 'alice', privateFiles.alice, { now: now + 1000 }), /expired/);
});

test('operator signing rejects workspace/controller keys and unsafe POSIX key files', t => {
  const { workspace, controllerRoot, request, privateFiles } = fixture(t);
  for (const directory of [workspace, controllerRoot]) {
    const key = path.join(directory, 'private.pem');
    fs.copyFileSync(privateFiles.alice, key);
    fs.chmodSync(key, 0o600);
    assert.throws(() => signOperatorApproval(request, 'alice', key), /outside both/);
  }
  if (process.platform !== 'win32') {
    const link = privateFiles.alice + '.link';
    fs.symlinkSync(privateFiles.alice, link);
    assert.throws(() => signOperatorApproval(request, 'alice', link), /not a symlink/);
    fs.chmodSync(privateFiles.alice, 0o644);
    assert.throws(() => signOperatorApproval(request, 'alice', privateFiles.alice), /0600/);
    fs.chmodSync(privateFiles.alice, 0o600);
    const hardlink = privateFiles.alice + '.hardlink';
    fs.linkSync(privateFiles.alice, hardlink);
    assert.throws(() => signOperatorApproval(request, 'alice', privateFiles.alice), /0600/);
  }
});

test('verified operator token IDs remain single-use across approval-manager restart', async t => {
  const { controllerRoot, request, record, context, privateFiles, operators } = fixture(t);
  const secret = crypto.randomBytes(32).toString('hex');
  const options = { projectId: record.projectId, approvalSecret: secret, requireAuthToken: true };
  const manager = new ApprovalManager(controllerRoot, options);
  const pending = await manager.checkOrRequestApproval(record.operation, { scopeKey: request.scopeKey, summary: record.details });
  const stored = manager.listPending().find(item => item.id === pending.approvalId);
  const exported = createApprovalRequest(stored, context);
  const token = signOperatorApproval(exported, 'alice', privateFiles.alice);
  const claims = verifyOperatorApproval(token, exported, operators);
  const bridge = ApprovalManager.signApprovalToken(secret, stored.id, 'alice', true, {
    projectId: claims.projectId, operation: claims.operation, scopeKey: claims.scopeKey,
    role: claims.role, jti: claims.jti, ttlMs: claims.exp - Date.now()
  });
  assert.equal(manager.resolveApproval(stored.id, true, 'alice', '', { token: bridge }).authenticated, true);
  assert.throws(() => new ApprovalManager(controllerRoot, options)
    .resolveApproval(stored.id, true, 'alice', '', { token: bridge }), /replay/);
});

test('public CLI signing is offline and cannot mint approval from an allowlisted name alone', t => {
  const { base, request, privateFiles, operators } = fixture(t);
  const requestFile = path.join(base, 'request.json');
  fs.writeFileSync(requestFile, JSON.stringify(request));
  const bin = path.resolve(__dirname, '../bin/asef.js');
  const env = Object.fromEntries(Object.entries({
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
    HOME: base, USERPROFILE: base, TMP: base, TEMP: base
  }).filter(([, value]) => value !== undefined));
  const args = [bin, 'deploy', 'sign-approval', '--request', requestFile, '--approver', 'alice'];
  const signed = execFileSync(process.execPath, [...args, '--private-key', privateFiles.alice],
    { env, cwd: base, encoding: 'utf8', timeout: 15000 }).trim();
  assert.equal(verifyOperatorApproval(signed, request, operators).sub, 'alice');
  const missingKey = spawnSync(process.execPath, args, { env, cwd: base, encoding: 'utf8', timeout: 15000 });
  assert.equal(missingKey.status, 1);
  assert.match(missingKey.stderr, /private-key/);
});
