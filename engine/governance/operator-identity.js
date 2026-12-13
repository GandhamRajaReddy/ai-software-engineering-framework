const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { ApprovalManager } = require('./approval-manager');
const { canonicalJson } = require('../../cli/evidence-registry');

const OPERATION = 'DEPLOY_PRODUCTION';
const PREFIX = 'ASEF-OP1';
const REQUEST_TYPE = 'asef.production-approval-request';
const TOKEN_TYPE = 'asef.production-approval';
const MAX_TOKEN_TTL_MS = 5 * 60 * 1000;
const HASH = /^[a-f0-9]{64}$/;
const ACTOR = /^[A-Za-z0-9][A-Za-z0-9._@-]{0,127}$/;
const REQUEST_FIELDS = [
  'v', 'type', 'approvalId', 'projectId', 'operation', 'scopeKey', 'environment',
  'artifactDigest', 'contractDigest', 'acceptanceHmac', 'expiresAtMs', 'workspace',
  'controllerRoot', 'operators'
];

function hash(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function plainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value));
}

function validateOperators(operators) {
  if (!plainObject(operators) || !Object.keys(operators).length || Object.keys(operators).length > 32) {
    throw new Error('Production operators must map identities to roles and Ed25519 public keys.');
  }
  const normalized = Object.create(null);
  const seen = new Set();
  for (const [actor, entry] of Object.entries(operators)) {
    if (!ACTOR.test(actor) || !plainObject(entry) ||
        Object.keys(entry).some(key => !['role', 'publicKey', 'keyId'].includes(key)) ||
        typeof entry.publicKey !== 'string' || entry.publicKey.length > 4096 ||
        !entry.publicKey.startsWith('-----BEGIN PUBLIC KEY-----') || /PRIVATE KEY/.test(entry.publicKey)) {
      throw new Error('Each production operator needs an explicit identity, role and Ed25519 public key.');
    }
    const role = ApprovalManager.assertRoleAuthorized(OPERATION, entry.role);
    if (role !== entry.role) throw new Error('Production operator roles must use their canonical spelling.');
    let key;
    try {
      key = crypto.createPublicKey(entry.publicKey);
    } catch {
      throw new Error(`Invalid public key for production operator ${actor}.`);
    }
    if (key.asymmetricKeyType !== 'ed25519') throw new Error('Production operator keys must use Ed25519.');
    const keyId = hash(key.export({ format: 'der', type: 'spki' }));
    if (entry.keyId !== undefined && entry.keyId !== keyId) throw new Error('Operator public-key fingerprint mismatch.');
    if (seen.has(keyId)) throw new Error('Each production operator must have a distinct signing key.');
    seen.add(keyId);
    normalized[actor] = { role, publicKey: key.export({ format: 'pem', type: 'spki' }).toString(), keyId };
  }
  return normalized;
}

function validateRequest(request) {
  if (!plainObject(request) || Object.keys(request).length !== REQUEST_FIELDS.length ||
      REQUEST_FIELDS.some(field => !Object.hasOwn(request, field)) ||
      ['approvalId', 'projectId', 'operation', 'scopeKey', 'environment', 'artifactDigest',
        'contractDigest', 'acceptanceHmac'].some(field => typeof request[field] !== 'string') ||
      request.v !== 1 || request.type !== REQUEST_TYPE || request.operation !== OPERATION ||
      typeof request.approvalId !== 'string' || !/^APR-[\w-]{1,120}$/.test(request.approvalId) ||
      !/^[\w-]{1,80}$/.test(request.projectId || '') || !/^[\w-]{1,80}$/.test(request.environment || '') ||
      !/^sha256:[a-f0-9]{64}$/.test(request.artifactDigest || '') ||
      !HASH.test(request.contractDigest || '') || !HASH.test(request.acceptanceHmac || '') ||
      !Number.isSafeInteger(request.expiresAtMs) || request.expiresAtMs <= 0 ||
      [request.workspace, request.controllerRoot].some(value =>
        typeof value !== 'string' || value.length > 4096 || !path.isAbsolute(value)) ||
      request.scopeKey !== `production:${request.environment}:${request.artifactDigest}:${request.acceptanceHmac}`) {
    throw new Error('Invalid or incomplete production approval request.');
  }
  validateOperators(request.operators);
  return request;
}

function createApprovalRequest(record, context) {
  if (!record || record.status !== 'PENDING' || record.operation !== OPERATION ||
      record.details?.contractDigest !== context.contractDigest ||
      record.details?.environment !== context.environment) {
    throw new Error('No pending approval for the current production contract and environment.');
  }
  return validateRequest({
    v: 1,
    type: REQUEST_TYPE,
    approvalId: record.id,
    projectId: record.projectId,
    operation: record.operation,
    scopeKey: record.scopeKey,
    environment: context.environment,
    artifactDigest: record.details.artifactDigest,
    contractDigest: context.contractDigest,
    acceptanceHmac: record.details.acceptanceHmac,
    expiresAtMs: record.expiresAtMs,
    workspace: context.workspace,
    controllerRoot: context.controllerRoot,
    operators: validateOperators(context.operators)
  });
}

function clock(now) {
  const value = now === undefined ? Date.now() : now;
  if (!Number.isSafeInteger(value) || value < 0) throw new Error('Invalid operator approval verification time.');
  return value;
}

function readPrivateKey(filename, request) {
  if (typeof filename !== 'string' || !filename.trim()) {
    throw new Error('An operator-specific --private-key file is required; the controller cannot sign on your behalf.');
  }
  if (!fs.lstatSync(filename).isFile()) throw new Error('Operator private key must be a regular file, not a symlink.');
  const real = fs.realpathSync(filename);
  for (const root of [request.workspace, request.controllerRoot]) {
    const resolved = path.resolve(root);
    if (real === resolved || real.startsWith(resolved + path.sep)) {
      throw new Error('Operator private keys must stay outside both the product workspace and controller directory.');
    }
  }
  const fd = fs.openSync(real, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > 16384 ||
        (typeof process.getuid === 'function' &&
          (stat.uid !== process.getuid() || (stat.mode & 0o077) || stat.nlink !== 1))) {
      throw new Error('Operator private key must be a private, owner-controlled regular file (0600 on POSIX).');
    }
    const key = crypto.createPrivateKey(fs.readFileSync(fd));
    if (key.asymmetricKeyType !== 'ed25519') throw new Error('Operator private key must use Ed25519.');
    return key;
  } finally {
    fs.closeSync(fd);
  }
}

function signOperatorApproval(request, actor, privateKeyPath, options = {}) {
  validateRequest(request);
  const operators = validateOperators(request.operators);
  if (!Object.hasOwn(operators, actor)) throw new Error('The requested operator identity is not authorized.');
  const now = clock(options.now);
  const ttlMs = options.ttlMs === undefined ? MAX_TOKEN_TTL_MS : options.ttlMs;
  if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0 || ttlMs > MAX_TOKEN_TTL_MS || request.expiresAtMs <= now) {
    throw new Error('Approval request expired or token lifetime exceeds five minutes.');
  }
  const key = readPrivateKey(privateKeyPath, request);
  const keyId = hash(crypto.createPublicKey(key).export({ format: 'der', type: 'spki' }));
  if (keyId !== operators[actor].keyId) throw new Error('Private key does not authenticate the requested operator identity.');
  const claims = {
    v: 1, type: TOKEN_TYPE, approved: true,
    sub: actor, role: operators[actor].role, keyId, jti: crypto.randomUUID(),
    approvalId: request.approvalId, projectId: request.projectId, operation: request.operation,
    scopeKey: request.scopeKey, environment: request.environment,
    artifactDigest: request.artifactDigest, contractDigest: request.contractDigest,
    acceptanceHmac: request.acceptanceHmac, requestDigest: hash(canonicalJson(request)),
    iat: now, exp: Math.min(now + ttlMs, request.expiresAtMs)
  };
  const body = Buffer.from(canonicalJson(claims)).toString('base64url');
  const signed = `${PREFIX}.${body}`;
  return signed + '.' + crypto.sign(null, Buffer.from(signed), key).toString('base64url');
}

function verifyOperatorApproval(token, expectedRequest, trustedOperators, options = {}) {
  validateRequest(expectedRequest);
  const operators = validateOperators(trustedOperators);
  if (canonicalJson(validateOperators(expectedRequest.operators)) !== canonicalJson(operators)) {
    throw new Error('Approval request operator trust does not match the configured contract.');
  }
  if (typeof token !== 'string' || token.length > 16384) throw new Error('Invalid operator approval token.');
  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== PREFIX || !/^[A-Za-z0-9_-]+$/.test(parts[1]) ||
      !/^[A-Za-z0-9_-]+$/.test(parts[2])) throw new Error('Invalid operator approval token structure.');
  let claims;
  try {
    claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  } catch {
    throw new Error('Invalid operator approval claims.');
  }
  if (!plainObject(claims) || !Object.hasOwn(operators, claims.sub) ||
      claims.keyId !== operators[claims.sub].keyId || claims.role !== operators[claims.sub].role) {
    throw new Error('Operator approval identity, role or signing key is not authorized.');
  }
  const signature = Buffer.from(parts[2], 'base64url');
  if (signature.length !== 64 || !crypto.verify(null, Buffer.from(`${PREFIX}.${parts[1]}`),
    operators[claims.sub].publicKey, signature)) throw new Error('Invalid operator approval signature.');
  if (claims.v !== 1 || claims.type !== TOKEN_TYPE || claims.approved !== true ||
      claims.requestDigest !== hash(canonicalJson(expectedRequest)) ||
      ['approvalId', 'projectId', 'operation', 'scopeKey', 'environment', 'artifactDigest',
        'contractDigest', 'acceptanceHmac'].some(field => claims[field] !== expectedRequest[field])) {
    throw new Error('Operator approval does not match the requested image, environment or acceptance contract.');
  }
  const now = clock(options.now);
  if (!Number.isSafeInteger(claims.iat) || !Number.isSafeInteger(claims.exp) ||
      claims.iat > now + 30000 || claims.exp <= now || claims.exp <= claims.iat ||
      claims.exp - claims.iat > MAX_TOKEN_TTL_MS || claims.exp > expectedRequest.expiresAtMs ||
      !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(claims.jti || '')) {
    throw new Error('Operator approval expired or has invalid lifetime/replay claims.');
  }
  return claims;
}

module.exports = {
  validateOperators, createApprovalRequest, signOperatorApproval, verifyOperatorApproval,
  MAX_TOKEN_TTL_MS
};
