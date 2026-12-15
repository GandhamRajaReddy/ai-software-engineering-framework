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
const PRIVATE_FILE = /^(?:\.env(?:$|\.(?!example$))|\.(?:npmrc|netrc|ssh|aws|gnupg|docker)$|(?:credentials|secrets)\.json$|id_(?:rsa|dsa|ecdsa|ed25519)(?:\.|$)|.*\.(?:key|pem|pfx|p12)$)/i;
const isolatedRunners = new WeakSet();

function getIsolatedInputManifest(projectDir) {
  return getBuildInputManifest(projectDir).filter(([relative]) =>
    !relative.split('/').some(name => PRIVATE_FILE.test(name)));
}

function inputDigest(manifest) {
  return crypto.createHash('sha256').update(JSON.stringify(manifest)).digest('hex');
}

function copyTestInputs(projectDir, snapshot, expectedSourceTreeHash, bounded) {
  const sourceRoot = fs.realpathSync(projectDir);
  const manifest = getBuildInputManifest(sourceRoot, { bounded });
  const sourceTreeHash = inputDigest(manifest);
  if (expectedSourceTreeHash && sourceTreeHash !== expectedSourceTreeHash) {
    throw new Error('Project inputs changed before preparing isolated execution.');
  }
  const copied = [];
  for (const [relative, type, executable, hash] of manifest) {
    if (relative.split('/').some(name => PRIVATE_FILE.test(name))) continue;
    if (type !== 'file') throw new Error(`Unsupported input for isolated execution: ${relative}`);
    const source = path.join(sourceRoot, relative);
    const stat = fs.lstatSync(source);
    if (!stat.isFile() || stat.nlink !== 1 || fs.realpathSync(source) !== source) {
      throw new Error(`Isolated source must be an unlinked workspace file: ${relative}`);
    }
    const contents = fs.readFileSync(source);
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
    copied.push([relative, type, executable, hash]);
  }
  return { sourceTreeHash, snapshotTreeHash: inputDigest(copied) };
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

function validateImage(image) {
  if (!IMAGE_DIGEST.test(image || '')) {
    throw new Error('Isolated execution requires ASEF_RUNNER_IMAGE set to a trusted, locally installed Node image pinned by digest.');
  }
}

async function runIsolatedNode(image, args, {
  projectDir, timeoutMs = 60000, abortSignal, stdin = null, expectedSourceTreeHash = null, requiredEntrypoint = null, boundedInputs = false
} = {}) {
    const start = Date.now();
    const name = `asef-test-${crypto.randomUUID()}`;
    const executionId = crypto.randomUUID();
    let snapshot;
    let started = false;
    let binding = {};
    try {
      abortSignal?.throwIfAborted();
      snapshot = fs.mkdtempSync(path.join(os.tmpdir(), 'asef-runner-'));
      if (snapshot.includes(',')) throw new Error('Temporary execution path must not contain commas.');
      binding = copyTestInputs(projectDir, snapshot, expectedSourceTreeHash, boundedInputs);
      if (requiredEntrypoint && (!fs.existsSync(path.join(snapshot, requiredEntrypoint)) ||
          !fs.lstatSync(path.join(snapshot, requiredEntrypoint)).isFile())) {
        throw new Error(`Acceptance entrypoint is missing or not a regular file in the isolated source snapshot: ${requiredEntrypoint}`);
      }
      fs.mkdirSync(path.join(snapshot, '.data'));
      fs.chmodSync(snapshot, 0o755);
      const seconds = Math.max(1, Math.ceil(timeoutMs / 1000));
      started = true;
      const dockerArgs = [
        'run', '--rm', '--pull=never', '--name', name, '--init',
        ...(stdin === null ? [] : ['--interactive']),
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
      ];
      const result = await new Promise((resolve, reject) => {
        const child = execFile('docker', dockerArgs, {
          timeout: timeoutMs, signal: abortSignal || undefined, maxBuffer: 1024 * 1024,
          encoding: 'utf8', windowsHide: true
        }, (error, stdout, stderr) => {
          if (error) return reject(Object.assign(error, { stdout, stderr }));
          resolve({ stdout, stderr });
        });
        child.stdin.on('error', () => {});
        child.stdin.end(stdin === null ? '' : stdin);
      });
      return { ...result, ...binding, executionId, completed: true,
        passed: true, exitCode: 0, durationMs: Date.now() - start };
    } catch (error) {
      return {
        ...binding, executionId,
        completed: started && !error.killed && !error.signal && Number.isInteger(error.code) && error.code >= 0 && error.code < 124,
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
}

function createIsolatedTestRunner(image = process.env.ASEF_RUNNER_IMAGE) {
  validateImage(image);
  const runner = async (command, options = {}) => {
    try {
      return await runIsolatedNode(image, getNodeArgs(command), options);
    } catch (error) {
      return { passed: false, completed: false, exitCode: null, stdout: '', stderr: '', error: error.message, durationMs: 0 };
    }
  };
  isolatedRunners.add(runner);
  return runner;
}

// Only controller-owned acceptance definitions can select this bounded adapter.
// Application output is an observation; it never supplies test IDs or outcomes.
function createIsolatedAcceptanceRunner(image = process.env.ASEF_RUNNER_IMAGE) {
  validateImage(image);
  return async (acceptanceCase, options = {}) => {
    if (!/^(?:[\w-]+\/)*[\w-][\w.-]*\.(?:js|cjs|mjs)$/.test(acceptanceCase?.entrypoint || '') ||
        !Array.isArray(acceptanceCase.args) || acceptanceCase.args.some(arg => typeof arg !== 'string' || arg.includes('\0')) ||
        typeof acceptanceCase.stdin !== 'string') {
      throw new Error('Invalid Node CLI acceptance command.');
    }
    return runIsolatedNode(image, [`/workspace/${acceptanceCase.entrypoint}`, ...acceptanceCase.args], {
      ...options, stdin: acceptanceCase.stdin, requiredEntrypoint: acceptanceCase.entrypoint
    });
  };
}

module.exports = {
  createIsolatedTestRunner, createIsolatedAcceptanceRunner, getIsolatedInputManifest, validateIsolatedRunnerImage: validateImage,
  isIsolatedTestRunner: runner => isolatedRunners.has(runner)
};
