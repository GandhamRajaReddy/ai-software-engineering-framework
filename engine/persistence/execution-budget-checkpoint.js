const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { PROTOCOL_VERSION, MAX_MESSAGE_BYTES, CONTROLLER, canonical, digest, keyIdentity,
  error, equalHead, verifyReceipt } = require('./checkpoint-protocol');

function externalFile(filename, projectDir, label, { privateFile = false } = {}) {
  if (typeof filename !== 'string' || !path.isAbsolute(filename)) throw error('CONFIG', `${label} must be an absolute external path.`);
  let real, observed;
  try { observed = fs.lstatSync(filename); real = fs.realpathSync(filename); }
  catch { throw error('CONFIG', `${label} is missing or unavailable.`); }
  if (!observed.isFile()) throw error('CONFIG', `${label} must be a regular file, not a final-path symlink.`);
  // Read-only qualification may precede creation of the controller directory.
  // Resolve its nearest existing ancestor without creating that directory.
  let ancestor = path.resolve(projectDir);
  const suffix = [];
  while (!fs.existsSync(ancestor)) {
    suffix.unshift(path.basename(ancestor));
    ancestor = path.dirname(ancestor);
  }
  const root = path.join(fs.realpathSync(ancestor), ...suffix);
  const relative = path.relative(root, real);
  if (relative === '' || (!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative))) {
    throw error('CONFIG', `${label} must be outside the controller/product backup root.`);
  }
  let fd;
  try {
    fd = fs.openSync(filename, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > 65536 || stat.dev !== observed.dev || stat.ino !== observed.ino) {
      throw error('CONFIG', `${label} must be a bounded stable regular file.`);
    }
    if (privateFile && stat.nlink !== 1) throw error('CONFIG', `${label} must have exactly one filesystem link.`);
    // Node's Windows mode/uid values do not establish ACL ownership. The Linux
    // production profile enforces these POSIX checks; Windows ACLs are operator-managed.
    if (process.platform !== 'win32') {
      if (privateFile && stat.uid !== process.getuid()) throw error('CONFIG', `${label} owner must be the current controller UID.`);
      if (privateFile && (stat.mode & 0o077)) throw error('CONFIG', `${label} requires private owner-only permissions.`);
      if (stat.mode & 0o022) throw error('CONFIG', `${label} must not be group/world writable.`);
    }
    const bytes = Buffer.alloc(65537);
    let length = 0;
    while (length < bytes.length) {
      const count = fs.readSync(fd, bytes, length, bytes.length - length, null);
      if (!count) break;
      length += count;
    }
    if (length > 65536) throw error('CONFIG', `${label} exceeds its size limit.`);
    return bytes.subarray(0, length).toString('utf8');
  } catch (cause) {
    if (cause.code?.startsWith('BUDGET_CHECKPOINT_')) throw cause;
    throw error('CONFIG', `${label} is missing, unstable or unavailable.`);
  } finally { if (fd !== undefined) fs.closeSync(fd); }
}

class RemoteBudgetCheckpoint {
  constructor(config, { projectDir, required = false } = {}) {
    if (!config || config.version !== 1 || !CONTROLLER.test(config.controllerId)) throw error('CONFIG', 'Invalid checkpoint configuration.');
    let endpoint;
    try { endpoint = new URL(config.endpoint); } catch { throw error('CONFIG', 'Invalid checkpoint endpoint.'); }
    const loopback = endpoint.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(endpoint.hostname) &&
      config.allowInsecureLoopback === true && !required;
    if ((endpoint.protocol !== 'https:' && !loopback) || endpoint.username || endpoint.password || endpoint.hash || endpoint.search ||
        endpoint.pathname !== '/v1/checkpoint' || (required && config.allowInsecureLoopback)) {
      throw error('CONFIG', 'Checkpoint requires authenticated HTTPS; insecure loopback is fixture-only and cannot satisfy strict admission.');
    }
    this.endpoint = endpoint.href;
    this.controllerId = config.controllerId;
    this.timeoutMs = config.timeoutMs ?? 1000;
    if (!Number.isSafeInteger(this.timeoutMs) || this.timeoutMs < 100 || this.timeoutMs > 10000) {
      throw error('CONFIG', 'Checkpoint timeout must be between 100 and 10000 milliseconds.');
    }
    this.publicKey = config.witnessPublicKey;
    let witnessId;
    try { witnessId = keyIdentity(this.publicKey); } catch { throw error('CONFIG', 'Invalid pinned checkpoint witness public key.'); }
    this.authToken = externalFile(config.authTokenFile, projectDir, 'Checkpoint authentication token', { privateFile: true }).trim();
    if (!/^[A-Za-z0-9._~-]{32,512}$/.test(this.authToken)) throw error('CONFIG', 'Invalid checkpoint authentication token.');
    this.ca = config.caFile ? externalFile(config.caFile, projectDir, 'Checkpoint CA certificate') : null;
    this.policy = Object.freeze({ version: 1, mode: 'remote-monotonic', endpoint: this.endpoint,
      controllerId: this.controllerId, witnessId, transport: loopback ? 'loopback-test' : 'https',
      tlsCaFingerprint: this.ca ? digest(this.ca) : null });
  }

  _request(operation, change = {}) {
    const request = { protocolVersion: PROTOCOL_VERSION, controllerId: this.controllerId,
      nonce: crypto.randomBytes(32).toString('hex'), operation, ...change };
    const child = spawnSync(process.execPath, [path.join(__dirname, 'checkpoint-transport.js')], {
      shell: false, windowsHide: true, encoding: 'utf8', timeout: this.timeoutMs + 1000,
      killSignal: 'SIGKILL', maxBuffer: MAX_MESSAGE_BYTES, env: {},
      input: JSON.stringify({ endpoint: this.endpoint, request, authToken: this.authToken,
        ca: this.ca, timeoutMs: this.timeoutMs })
    });
    if (child.error || child.status !== 0) throw error('UNAVAILABLE', 'Fresh authenticated checkpoint lookup/commit failed; execution remains blocked.');
    let result;
    try { result = JSON.parse(child.stdout); } catch { throw error('AUTHENTICATION', 'Invalid checkpoint response.'); }
    return verifyReceipt(result, request, this.publicKey);
  }

  lookup() { return this._request('lookup'); }
  compareAndSet(expected, next) {
    const head = this._request('cas', { expected, next });
    if (!equalHead(head, next)) throw error('CONFLICT', 'Checkpoint history diverged or another controller committed first.');
    return head;
  }
  assertPolicy(policy) {
    if (canonical(policy) !== canonical(this.policy)) throw error('BINDING', 'Checkpoint identity or pinned policy changed.');
  }
}

function configuredCheckpoint(projectDir, options = {}) {
  let config = options.budgetCheckpoint || process.env.ASEF_BUDGET_CHECKPOINT_CONFIG;
  if (typeof config === 'string') {
    const raw = externalFile(config, projectDir, 'Checkpoint configuration', { privateFile: true });
    try { config = JSON.parse(raw); } catch { throw error('CONFIG', 'Invalid checkpoint configuration JSON.'); }
  }
  if (!config) {
    if (options.requireBudgetCheckpoint) throw error('CONFIG', 'Independent budget checkpoint configuration is required.');
    return null;
  }
  return new RemoteBudgetCheckpoint(config, { projectDir, required: options.requireBudgetCheckpoint === true });
}

module.exports = { RemoteBudgetCheckpoint, configuredCheckpoint };
