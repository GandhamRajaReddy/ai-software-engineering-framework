const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn, spawnSync } = require('node:child_process');
const { once } = require('node:events');

function directory(t, prefix = 'asef-checkpoint-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function witness(t, { moduleRoot = path.resolve(__dirname, '../..'), faults = false } = {}) {
  const cli = path.join(moduleRoot, 'engine/persistence/checkpoint-witness-cli.js');
  const root = directory(t, 'asef-independent-witness-');
  const stateDir = path.join(root, 'state');
  const signingKey = path.join(root, 'signing.pem');
  const tokenFile = path.join(root, 'token');
  const tlsKey = path.join(root, 'tls-key.pem');
  const tlsCert = path.join(root, 'tls-cert.pem');
  const configFile = path.join(root, 'client-config.json');
  const faultFile = path.join(root, 'fault.json');
  const tlsArgs = ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256',
    '-nodes', '-keyout', tlsKey, '-out', tlsCert, '-days', '2', '-subj', '/CN=localhost',
    '-addext', 'subjectAltName=IP:127.0.0.1'];
  // Allow for cold OpenSSL startup on busy hosted Windows runners.
  const tlsOptions = { encoding: 'utf8', timeout: 30000 };
  let tls = spawnSync('openssl', tlsArgs, tlsOptions);
  if (tls.error?.code === 'ENOENT' && process.platform === 'win32') {
    const candidates = [process.env.ProgramFiles, process.env['ProgramFiles(x86)']].filter(Boolean)
      .map(base => path.join(base, 'Git', 'usr', 'bin', 'openssl.exe'));
    const executable = candidates.find(file => fs.existsSync(file));
    if (executable) tls = spawnSync(executable, tlsArgs, tlsOptions);
  }
  assert.ifError(tls.error);
  assert.equal(tls.status, 0, tls.stderr);
  fs.writeFileSync(tokenFile, crypto.randomBytes(32).toString('hex'), { mode: 0o600 });
  for (const args of [
    ['init', '--state-dir', stateDir, '--signing-key', signingKey],
    ['provision', '--state-dir', stateDir, '--signing-key', signingKey, '--controller-id', 'controller-a', '--token-file', tokenFile]
  ]) {
    const setup = spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', timeout: 5000 });
    assert.equal(setup.status, 0, setup.stderr);
  }
  const remote = { root, stateDir, signingKey, tokenFile, tlsKey, tlsCert, configFile, faultFile, cli };
  async function start(port = 0) {
    const args = faults ? [path.join(__dirname, 'checkpoint-witness-process.js'),
      moduleRoot, stateDir, signingKey, tlsKey, tlsCert, String(port), faultFile] :
      [cli, 'serve', '--state-dir', stateDir, '--signing-key', signingKey,
        '--host', '127.0.0.1', '--port', String(port), '--tls-key', tlsKey, '--tls-cert', tlsCert];
    const child = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    remote.child = child;
    let stderr = '';
    child.stderr.on('data', data => { stderr += data; });
    t.after(async () => {
      if (child.exitCode === null && child.signalCode === null) { child.kill('SIGKILL'); await once(child, 'exit'); }
    });
    return new Promise((resolve, reject) => {
      let output = '';
      const timer = setTimeout(() => reject(new Error('Witness startup timed out: ' + stderr)), 5000);
      child.once('exit', code => { clearTimeout(timer); reject(new Error('Witness exited: ' + code + ' ' + stderr)); });
      child.stdout.on('data', data => {
        output += data;
        if (output.includes('\n')) { clearTimeout(timer); resolve(JSON.parse(output.split('\n')[0])); }
      });
    });
  }
  const line = await start();
  remote.config = { version: 1, endpoint: line.endpoint, controllerId: 'controller-a',
    witnessPublicKey: crypto.createPublicKey(fs.readFileSync(signingKey)).export({ type: 'spki', format: 'pem' }),
    authTokenFile: tokenFile, caFile: tlsCert, timeoutMs: 2000 };
  fs.writeFileSync(configFile, JSON.stringify(remote.config), { mode: 0o600 });
  remote.restart = async () => {
    if (remote.child.exitCode === null && remote.child.signalCode === null) {
      remote.child.kill('SIGKILL'); await once(remote.child, 'exit');
    }
    await start(Number(new URL(remote.config.endpoint).port));
  };
  return remote;
}

module.exports = { witness, directory };
