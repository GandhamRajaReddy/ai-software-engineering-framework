/**
 * Execution Sandbox Engine (Runtime Security Core)
 * Provides safe subprocess execution, shell-free invocation, executable allowlists,
 * argument sanitization, secret scrubbing, timeout enforcement, and output buffering.
 */

const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

/**
 * Terminates a subprocess and its entire child process tree across Windows and POSIX
 */
function killProcessTree(child) {
  if (!child || !child.pid) return;
  const pid = child.pid;
  if (process.platform === 'win32') {
    try {
      spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
        timeout: 4000
      });
    } catch (e) { /* ignore */ }
    try { child.kill('SIGKILL'); } catch (e) { /* ignore */ }
    return;
  }
  try {
    process.kill(-pid, 'SIGTERM');
  } catch (e) {
    try { child.kill('SIGTERM'); } catch (e2) { /* ignore */ }
  }
  setTimeout(() => {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch (e) {
      try { child.kill('SIGKILL'); } catch (e2) { /* ignore */ }
    }
  }, 500).unref();
}

const ALLOWED_EXECUTABLES = new Set([
  'npm',
  'npm.cmd',
  'npx',
  'npx.cmd',
  'node',
  'node.exe',
  'git',
  'git.exe',
  'python',
  'python.exe',
  'python3',
  'pytest',
  'go',
  'go.exe',
  'cargo',
  'cargo.exe',
  'docker',
  'docker.exe',
  'docker-compose',
  'mvn',
  'mvn.cmd',
  'gradle',
  'gradle.bat'
]);

const SENSITIVE_ENV_PATTERNS = [
  /api[_-]?key/i,
  /hmac[_-]?key/i,
  /signing[_-]?key/i,
  /^asef_.*_key$/i,
  /secret/i,
  /token/i,
  /password/i,
  /auth/i,
  /credential/i,
  /private[_-]?key/i,
  /database[_-]?url/i
];

/**
 * Parses a command string into executable and argument tokens without invoking a shell
 */
function parseCommandString(cmdStr) {
  if (typeof cmdStr !== 'string' || !cmdStr.trim()) {
    throw new Error('Command must be a non-empty string');
  }

  // Detect unsafe shell chaining and injection metacharacters
  const dangerousPatterns = [
    { pattern: /[;&|]/, desc: 'Command chaining operators (; & |)' },
    { pattern: /`|\$\(/, desc: 'Command substitution (` or $())' },
    { pattern: /[><]/, desc: 'I/O redirection (> or <)' }
  ];

  for (const { pattern, desc } of dangerousPatterns) {
    if (pattern.test(cmdStr)) {
      throw new Error(`Execution Sandbox blocked command: Contains unsafe metacharacters (${desc}): "${cmdStr}"`);
    }
  }

  // Tokenize safely respecting quotes
  const tokens = [];
  const regex = /[^\s"']+|"([^"]*)"|'([^']*)'/g;
  let match;
  while ((match = regex.exec(cmdStr)) !== null) {
    if (match[1] !== undefined) {
      tokens.push(match[1]); // double-quoted content
    } else if (match[2] !== undefined) {
      tokens.push(match[2]); // single-quoted content
    } else {
      tokens.push(match[0]); // unquoted token
    }
  }

  if (tokens.length === 0) {
    throw new Error('No executable found in command string');
  }

  const executable = tokens[0];
  const args = tokens.slice(1);
  return { executable, args };
}

/**
 * Scrubs sensitive credentials and API tokens from environment variables
 */
function sanitizeEnvironment(baseEnv = process.env, allowedEnvKeys = []) {
  const sanitized = {};
  const allowedSet = new Set(allowedEnvKeys);

  for (const [key, value] of Object.entries(baseEnv)) {
    if (allowedSet.has(key)) {
      sanitized[key] = value;
      continue;
    }

    // Check if key matches sensitive patterns
    const isSensitive = SENSITIVE_ENV_PATTERNS.some(regex => regex.test(key));
    if (!isSensitive) {
      sanitized[key] = value;
    }
  }

  // Ensure baseline path and temp variables exist
  sanitized.PATH = baseEnv.PATH || process.env.PATH || '';
  sanitized.NODE_ENV = baseEnv.NODE_ENV || 'test';
  // Prevent nested test-runner suppression when spawning `node --test` inside ExecutionSandbox
  delete sanitized.NODE_TEST_CONTEXT;
  delete sanitized.NODE_CHANNEL_FD;
  return sanitized;
}

/**
 * Validates executable against allowlist
 */
function validateExecutable(executable) {
  const baseName = path.basename(executable).toLowerCase();
  if (!ALLOWED_EXECUTABLES.has(baseName)) {
    throw new Error(`Execution Sandbox blocked unauthorized executable: "${executable}". Allowed: ${Array.from(ALLOWED_EXECUTABLES).join(', ')}`);
  }
}

/**
 * Resolves allowlisted Node toolchain shims shell-free (cross-platform Windows & POSIX).
 * On Windows Node >= 18.20/20.12+, spawning .cmd directly with shell:false throws EINVAL/ENOENT,
 * so npm/npx are invoked directly through process.execPath + npm-cli.js/npx-cli.js.
 */
function resolveExecutableForSpawn(executable, args = []) {
  const baseName = path.basename(executable).toLowerCase();
  if (baseName === 'node' || baseName === 'node.exe') {
    return { executable: process.execPath, args };
  }
  if (process.platform === 'win32') {
    if (baseName === 'npm' || baseName === 'npm.cmd') {
      const npmCli = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
      if (fs.existsSync(npmCli)) {
        return { executable: process.execPath, args: [npmCli, ...args] };
      }
    }
    if (baseName === 'npx' || baseName === 'npx.cmd') {
      const npxCli = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npx-cli.js');
      if (fs.existsSync(npxCli)) {
        return { executable: process.execPath, args: [npxCli, ...args] };
      }
    }
  }
  return { executable, args };
}

/**
 * Executes a command safely inside the sandbox without a shell
 */
function executeInSandbox(command, options = {}) {
  return new Promise((resolve) => {
    const startTime = Date.now();
    const projectDir = path.resolve(options.projectDir || process.cwd());
    const cwd = path.resolve(options.cwd || projectDir);

    // Verify cwd is within projectDir
    const relCwd = path.relative(projectDir, cwd);
    if (relCwd.startsWith('..') && !path.isAbsolute(relCwd)) {
      resolve({
        command,
        executable: 'none',
        args: [],
        cwd,
        exitCode: 1,
        passed: false,
        durationMs: 0,
        error: `Sandbox CWD Escape Violation: "${cwd}" is outside project root "${projectDir}"`,
        stdout: '',
        stderr: 'Sandbox CWD Escape Violation'
      });
      return;
    }

    let parsed;
    try {
      parsed = parseCommandString(command);
      validateExecutable(parsed.executable);
    } catch (parseErr) {
      resolve({
        command,
        executable: 'none',
        args: [],
        cwd,
        exitCode: 1,
        passed: false,
        durationMs: 0,
        error: parseErr.message,
        stdout: '',
        stderr: parseErr.message
      });
      return;
    }

    const timeoutMs = options.timeoutMs || 60000; // 60s default
    const maxOutputBytes = options.maxOutputBytes || 1024 * 1024; // 1MB buffer limit
    const cleanEnv = sanitizeEnvironment(options.env || process.env, options.allowedEnvKeys || []);
    const resolved = resolveExecutableForSpawn(parsed.executable, parsed.args);

    let stdout = '';
    let stderr = '';
    let killedByTimeout = false;
    let killedByAbort = false;
    let outputExceeded = false;
    const abortSignal = options.abortSignal || null;

    if (abortSignal && abortSignal.aborted) {
      resolve({
        command,
        executable: parsed.executable,
        args: parsed.args,
        cwd,
        exitCode: 1,
        passed: false,
        durationMs: 0,
        error: 'Command aborted before launch via cancellation signal',
        stdout: '',
        stderr: 'Aborted'
      });
      return;
    }

    // Launch subprocess shell-free (detached process group on POSIX so full tree can be reaped cleanly)
    let child;
    try {
      child = spawn(resolved.executable, resolved.args, {
        cwd,
        env: cleanEnv,
        shell: false, // SHELL-FREE INVOCATION
        detached: process.platform !== 'win32',
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true
      });
    } catch (spawnErr) {
      resolve({
        command,
        executable: parsed.executable,
        args: parsed.args,
        cwd,
        exitCode: 1,
        passed: false,
        durationMs: Date.now() - startTime,
        error: `Subprocess spawn error: ${spawnErr.message}`,
        stdout: '',
        stderr: spawnErr.message
      });
      return;
    }

    const onAbort = () => {
      killedByAbort = true;
      killProcessTree(child);
    };
    if (abortSignal) {
      abortSignal.addEventListener('abort', onAbort, { once: true });
    }
    const cleanupAbort = () => {
      if (abortSignal) {
        abortSignal.removeEventListener('abort', onAbort);
      }
    };

    // Timeout guard
    const timer = setTimeout(() => {
      killedByTimeout = true;
      killProcessTree(child);
    }, timeoutMs);

    child.stdout.on('data', (chunk) => {
      if (stdout.length < maxOutputBytes) {
        stdout += chunk.toString();
      } else if (!outputExceeded) {
        outputExceeded = true;
        stdout += '\n[WARNING: Execution Sandbox output truncated: Max buffer exceeded]\n';
      }
    });

    child.stderr.on('data', (chunk) => {
      if (stderr.length < maxOutputBytes) {
        stderr += chunk.toString();
      } else if (!outputExceeded) {
        outputExceeded = true;
        stderr += '\n[WARNING: Execution Sandbox stderr truncated: Max buffer exceeded]\n';
      }
    });

    child.on('error', (err) => {
      clearTimeout(timer);
      cleanupAbort();
      resolve({
        command,
        executable: parsed.executable,
        args: parsed.args,
        cwd,
        exitCode: 1,
        passed: false,
        durationMs: Date.now() - startTime,
        error: `Subprocess error: ${err.message}`,
        stdout: stdout.trim(),
        stderr: (stderr + ' ' + err.message).trim()
      });
    });

    child.on('close', (code) => {
      clearTimeout(timer);
      cleanupAbort();
      const exitCode = killedByAbort ? 130 : (killedByTimeout ? 124 : (code !== null ? code : 1));
      const passed = exitCode === 0 && !killedByTimeout && !killedByAbort;

      let errorMsg = null;
      if (killedByAbort) {
        errorMsg = 'Command aborted via cancellation signal';
      } else if (killedByTimeout) {
        errorMsg = `Command timed out after ${timeoutMs}ms`;
      } else if (exitCode !== 0) {
        errorMsg = `Command exited with non-zero code: ${exitCode}`;
      }

      resolve({
        command,
        executable: parsed.executable,
        args: parsed.args,
        cwd,
        exitCode,
        passed,
        durationMs: Date.now() - startTime,
        error: errorMsg,
        stdout: stdout.trim(),
        stderr: stderr.trim()
      });
    });
  });
}

module.exports = {
  ALLOWED_EXECUTABLES,
  parseCommandString,
  sanitizeEnvironment,
  validateExecutable,
  resolveExecutableForSpawn,
  killProcessTree,
  executeInSandbox
};
