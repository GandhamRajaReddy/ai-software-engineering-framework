const crypto = require('node:crypto');

const PROTOCOL_VERSION = 1;
const MAX_MESSAGE_BYTES = 16384;
const HASH = /^[a-f0-9]{64}$/;
const CONTROLLER = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

function canonical(value) {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value !== null && typeof value === 'object') {
    return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}';
  }
  return JSON.stringify(value);
}
function digest(value) { return crypto.createHash('sha256').update(canonical(value)).digest('hex'); }
function keyIdentity(publicKey) {
  const key = crypto.createPublicKey(publicKey);
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('Checkpoint witness requires an Ed25519 signing key.');
  return crypto.createHash('sha256').update(key.export({ type: 'spki', format: 'der' })).digest('hex');
}
function error(code, message) {
  return Object.assign(new Error(`BUDGET_CHECKPOINT_${code}: ${message}`), { code: `BUDGET_CHECKPOINT_${code}` });
}
function validHead(head) {
  if (!head || Object.keys(head).sort().join(',') !== 'authorityId,generation,historyHash') return false;
  if (head.generation === -1) return head.authorityId === null && head.historyHash === null;
  return Number.isSafeInteger(head.generation) && head.generation >= 0 &&
    HASH.test(head.authorityId) && HASH.test(head.historyHash);
}
function equalHead(a, b) { return validHead(a) && validHead(b) && canonical(a) === canonical(b); }
function validateRequest(request) {
  if (!request || request.protocolVersion !== PROTOCOL_VERSION || !CONTROLLER.test(request.controllerId) ||
      !HASH.test(request.nonce) || !['lookup', 'cas'].includes(request.operation)) {
    throw error('REQUEST', 'Invalid checkpoint request.');
  }
  const keys = request.operation === 'lookup' ? 'controllerId,nonce,operation,protocolVersion' :
    'controllerId,expected,next,nonce,operation,protocolVersion';
  if (Object.keys(request).sort().join(',') !== keys) throw error('REQUEST', 'Unexpected checkpoint request fields.');
  if (request.operation === 'cas' && (!validHead(request.expected) || !validHead(request.next) ||
      request.next.generation !== request.expected.generation + 1 ||
      (request.expected.authorityId !== null && request.next.authorityId !== request.expected.authorityId))) {
    throw error('REQUEST', 'Checkpoint CAS must advance exactly one generation of the same authority.');
  }
}
function receipt(request, head, privateKey) {
  const body = { protocolVersion: PROTOCOL_VERSION, witnessId: keyIdentity(privateKey),
    controllerId: request.controllerId, nonce: request.nonce, requestDigest: digest(request), head };
  return { body, signature: crypto.sign(null, Buffer.from(canonical(body)), privateKey).toString('base64') };
}
function verifyReceipt(result, request, publicKey) {
  const body = result?.body;
  if (!body || body.protocolVersion !== PROTOCOL_VERSION || body.witnessId !== keyIdentity(publicKey) ||
      body.controllerId !== request.controllerId || body.nonce !== request.nonce || body.requestDigest !== digest(request) ||
      !validHead(body.head) || typeof result.signature !== 'string' ||
      !crypto.verify(null, Buffer.from(canonical(body)), publicKey, Buffer.from(result.signature, 'base64'))) {
    throw error('AUTHENTICATION', 'Checkpoint receipt authentication, nonce, or controller binding failed.');
  }
  return body.head;
}

module.exports = { PROTOCOL_VERSION, MAX_MESSAGE_BYTES, HASH, CONTROLLER, canonical, digest, keyIdentity,
  error, validHead, equalHead, validateRequest, receipt, verifyReceipt };
