const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { getBuildInputManifest } = require('../../cli/evidence-registry');
const { parseCommandString } = require('../../cli/execution-sandbox');

const execFileAsync = promisify(execFile);
const IMAGE_DIGEST = /^[a-z0-9][a-z0-9./:_-]*@sha256:[a-f0-9]{64}$/;
const PRIVATE_FILE = /^(?:\.env(?:$|\.(?!example$))|\.npmrc$|.*\.(?:key|pem|pfx)$)/i;

function copyTestInputs(projectDir, snapshot) {
  for (const [relative, type, executable, hash] of getBuildInputManifest(projectDir)) {
    if (relative.split('/').some(name => PRIVATE_FILE.test(name))) continue;
    if (type !== 'file') throw new Error(`Unsupported input for isolated execution: ${relative}`);
    const contents = fs.readFileSync(path.join(projectDir, relative));
    if (crypto.createHash('sha256').update(contents).digest('hex') !== hash) {
      throw new Error(`Project input changed while preparing execution: ${relative}`);
    }
    const target = path.join(snapshot, relative);
    const directory = path.dirname(target);
    fs.mkdirSync(directory, { recursive: true, mode: 0o755 });
    for (let current = directory; current !== snapshot; current = path.dirname(current)) {
      fs.chmodSync(current, 0o755);
    }
    fs.writeFileSync(target, contents);
    fs.chmodSync(target, executable ? 0o755 : 0o644);
  }
}

function getNodeArgs(command) {
  const { executable, args } = parseCommandString(command);
  if (executable === 'npm' && args.length === 1 && args[0] === 'test') {
    return ['--test', '--test-reporter=tap'];
  }
  if (executable === 'node' && ['--test', '--check'].includes(args[0]) &&
      args.slice(1).every(arg => /^[a-z0-9_./-]+$/i.test(arg) && !arg.startsWith('-') && !arg.startsWith('/') && !arg.split('/').includes('..'))) {
    return args[0] === '--test' ? ['--test', '--test-reporter=tap', ...args.slice(1)] : args;
  }
  throw new Error(`Unsupported isolated command "${command}". Use npm test, node --test, or node --check.`);
}

function createIsolatedTestRunner(image = process.env.ASEF_RUNNER_IMAGE) {
  if (!IMAGE_DIGEST.test(image || '')) {
    throw new Error('Isolated execution requires ASEF_RUNNER_IMAGE set to a trusted, locally installed Node image pinned by digest.');
  }

  return async (command, { projectDir, timeoutMs = 60000, abortSignal } = {}) => {
    const start = Date.now();
    const name = `asef-test-${crypto.randomUUID()}`;
    let snapshot;
    let started = false;
    try {
      const args = getNodeArgs(command);
      abortSignal?.throwIfAborted();
      snapshot = fs.mkdtempSync(path.join(os.tmpdir(), 'asef-runner-'));
      if (snapshot.includes(',')) throw new Error('Temporary execution path must not contain commas.');
      copyTestInputs(projectDir, snapshot);
      fs.mkdirSync(path.join(snapshot, '.data'));
      fs.chmodSync(snapshot, 0o755);
      const seconds = Math.max(1, Math.ceil(timeoutMs / 1000));
      started = true;
      const result = await execFileAsync('docker', [
        'run', '--rm', '--pull=never', '--name', name, '--init',
        '--network=none', '--read-only', '--cap-drop=ALL',
        '--security-opt=no-new-privileges', '--user=65534:65534',
        '--memory=512m', '--cpus=1', '--pids-limit=128',
        '--tmpfs', '/tmp:rw,noexec,nosuid,nodev,size=64m',
        '--tmpfs', '/workspace/.data:rw,noexec,nosuid,nodev,size=64m,mode=1777',
        ...['HTTP_PROXY', 'HTTPS_PROXY', 'FTP_PROXY', 'ALL_PROXY', 'NO_PROXY'].flatMap(
          variable => ['--env', `${variable}=`, '--env', `${variable.toLowerCase()}=`]
        ),
        '--mount', `type=bind,source=${snapshot},target=/workspace,readonly`,
        '--workdir=/workspace', '--env=NODE_ENV=test', '--entrypoint=timeout', image, '-k', '2s', `${seconds}s`, 'node', ...args
      ], { timeout: timeoutMs, signal: abortSignal || undefined, maxBuffer: 1024 * 1024, windowsHide: true });
      return { ...result, passed: true, exitCode: 0, durationMs: Date.now() - start };
    } catch (error) {
      return {
        passed: false,
        exitCode: Number.isInteger(error.code) ? error.code : null,
        stdout: error.stdout || '',
        stderr: error.stderr || '',
        error: error.message,
        durationMs: Date.now() - start
      };
    } finally {
      if (started) {
        await execFileAsync('docker', ['rm', '-f', name], { timeout: 5000, maxBuffer: 65536 }).catch(() => {});
      }
      if (snapshot) fs.rmSync(snapshot, { recursive: true, force: true });
    }
  };
}

module.exports = { createIsolatedTestRunner };
