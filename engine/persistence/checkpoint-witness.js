/** Operator-managed reference witness. Its storage is a separate trust domain. */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const http = require('node:http');
const https = require('node:https');
const { FileLock, atomicWriteFileSync } = require('./persistence-adapter');
const { MAX_MESSAGE_BYTES, CONTROLLER, HASH, canonical, keyIdentity, error,
  validHead, equalHead, validateRequest, receipt } = require('./checkpoint-protocol');

function syncDirectory(directory) {
  if (process.platform === 'win32') return;
  const fd = fs.openSync(directory, 'r');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}
function tokenHash(token) { return crypto.createHash('sha256').update(token).digest('hex'); }
function emptyHead() { return { authorityId: null, generation: -1, historyHash: null }; }

class CheckpointWitnessStore {
  constructor(stateDir, signingKey) {
    this.stateDir = path.resolve(stateDir);
    this.stateFile = path.join(this.stateDir, 'checkpoint-state.json');
    this.privateKey = crypto.createPrivateKey(signingKey);
    this.publicKey = crypto.createPublicKey(this.privateKey);
    this.witnessId = keyIdentity(this.privateKey);
    this.lock = new FileLock(this.stateFile + '.lock', { timeoutMs: 1000 });
    this._load(); // Startup never creates, resets, or implicitly adopts a store.
  }

  static initialize(stateDir, signingKeyFile) {
    const directory = path.resolve(stateDir);
    if (fs.existsSync(directory) || fs.existsSync(signingKeyFile)) {
      throw error('PROVISION', 'Witness state or signing key already exists; initialization cannot reset it.');
    }
    fs.mkdirSync(directory, { recursive: false, mode: 0o700 });
    const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
    const fd = fs.openSync(signingKeyFile, 'wx', 0o600);
    try { fs.writeFileSync(fd, privateKey.export({ type: 'pkcs8', format: 'pem' })); fs.fsyncSync(fd); }
    finally { fs.closeSync(fd); }
    syncDirectory(path.dirname(path.resolve(signingKeyFile)));
    const state = { version: 1, witnessId: keyIdentity(privateKey), controllers: {} };
    const envelope = { state, signature: crypto.sign(null, Buffer.from(canonical(state)), privateKey).toString('base64') };
    atomicWriteFileSync(path.join(directory, 'checkpoint-state.json'), JSON.stringify(envelope));
    fs.chmodSync(path.join(directory, 'checkpoint-state.json'), 0o600);
    syncDirectory(directory);
    syncDirectory(path.dirname(directory));
    return { witnessId: state.witnessId, publicKey: publicKey.export({ type: 'spki', format: 'pem' }) };
  }

  _load() {
    let envelope;
    try {
      if (!fs.lstatSync(this.stateFile).isFile()) throw new Error('Not a regular file');
      envelope = JSON.parse(fs.readFileSync(this.stateFile, 'utf8'));
    } catch { throw error('STORAGE', 'Witness state is missing or corrupt; explicit operator recovery is required.'); }
    const state = envelope.state;
    if (!state || state.version !== 1 || state.witnessId !== this.witnessId ||
        !state.controllers || typeof state.controllers !== 'object' || Array.isArray(state.controllers) ||
        typeof envelope.signature !== 'string' ||
        !crypto.verify(null, Buffer.from(canonical(state)), this.publicKey, Buffer.from(envelope.signature, 'base64'))) {
      throw error('STORAGE', 'Witness state authentication failed.');
    }
    for (const [controllerId, controller] of Object.entries(state.controllers)) {
      if (!CONTROLLER.test(controllerId) || !HASH.test(controller.tokenHash) || !validHead(controller.head)) {
        throw error('STORAGE', 'Invalid provisioned controller state.');
      }
    }
    return state;
  }

  _save(state) {
    const envelope = { state, signature: crypto.sign(null, Buffer.from(canonical(state)), this.privateKey).toString('base64') };
    atomicWriteFileSync(this.stateFile, JSON.stringify(envelope));
    fs.chmodSync(this.stateFile, 0o600);
    syncDirectory(this.stateDir);
  }

  provision(controllerId, token) {
    if (!CONTROLLER.test(controllerId) || !/^[A-Za-z0-9._~-]{32,512}$/.test(token)) {
      throw error('PROVISION', 'Invalid controller identity or authentication token.');
    }
    return this.lock.withLock(() => {
      const state = this._load();
      if (Object.hasOwn(state.controllers, controllerId)) throw error('PROVISION', 'Controller identity is already provisioned and cannot be reset.');
      Object.defineProperty(state.controllers, controllerId, { value: { tokenHash: tokenHash(token), head: emptyHead() },
        enumerable: true, writable: true, configurable: true });
      this._save(state);
      return { controllerId, witnessId: this.witnessId };
    });
  }

  handle(request, token) {
    validateRequest(request);
    return this.lock.withLock(() => {
      const state = this._load();
      const controller = Object.hasOwn(state.controllers, request.controllerId) && state.controllers[request.controllerId];
      const providedHash = tokenHash(typeof token === 'string' ? token : '');
      if (!controller || !crypto.timingSafeEqual(Buffer.from(providedHash), Buffer.from(controller.tokenHash))) {
        throw error('AUTHORIZATION', 'Unknown controller or invalid authentication.');
      }
      if (request.operation === 'cas') {
        // Repeating a commit after a lost response is safe only for the exact head.
        if (equalHead(controller.head, request.next)) return receipt(request, controller.head, this.privateKey);
        if (!equalHead(controller.head, request.expected)) return receipt(request, controller.head, this.privateKey);
        controller.head = request.next;
        this._save(state); // durable CAS precedes any signed acknowledgement
      }
      return receipt(request, controller.head, this.privateKey);
    });
  }
}

function createWitnessServer(store, { tlsKey, tlsCert, allowInsecureLoopback = false, host = '127.0.0.1' } = {}) {
  if ((!tlsKey || !tlsCert) && (!allowInsecureLoopback || !['127.0.0.1', '::1'].includes(host))) {
    throw error('CONFIG', 'Witness service requires TLS; cleartext is restricted to explicit loopback fixtures.');
  }
  const listener = (request, response) => {
    if (request.method !== 'POST' || request.url !== '/v1/checkpoint' || request.headers['content-type'] !== 'application/json') {
      response.writeHead(404); response.end(); return;
    }
    let size = 0;
    const chunks = [];
    request.on('data', chunk => {
      size += chunk.length;
      if (size > MAX_MESSAGE_BYTES) request.destroy();
      else chunks.push(chunk);
    });
    request.on('end', () => {
      try {
        const input = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        const token = request.headers.authorization?.replace(/^Bearer /, '');
        const output = JSON.stringify(store.handle(input, token));
        response.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(output), 'cache-control': 'no-store' });
        response.end(output);
      } catch (cause) {
        // Do not reveal credentials, controller existence, raw state, or request bodies.
        response.writeHead(cause.code === 'BUDGET_CHECKPOINT_STORAGE' ? 503 : 403,
          { 'content-type': 'application/json', 'cache-control': 'no-store' });
        response.end('{"error":"checkpoint request rejected"}');
      }
    });
    request.on('error', () => { if (!response.destroyed) response.destroy(); });
  };
  const server = tlsKey && tlsCert ? https.createServer({ key: tlsKey, cert: tlsCert, minVersion: 'TLSv1.2' }, listener) : http.createServer(listener);
  server.requestTimeout = 10000;
  server.headersTimeout = 10000;
  server.timeout = 10000;
  server.keepAliveTimeout = 1000;
  return server;
}

module.exports = { CheckpointWitnessStore, createWitnessServer, emptyHead };
