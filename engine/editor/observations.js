// Native editor checks are local observations, never production release authority.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { FileLock } = require('../persistence/persistence-adapter');
const { sanitizeEnvironment, validateExecutable, resolveExecutableForSpawn, killProcessTree } = require('../../cli/execution-sandbox');
const { redactSensitive } = require('../observability/execution-logger');
const { verifyEditorInstallation } = require('./installer');
const reports = require('./reports');
const { containsCredential } = require('./secret-policy');
const { createIsolatedTestRunner, validateIsolatedRunnerImage } = require('../runtime/isolated-test-runner');
const { computeSourceTreeHash } = require('../../cli/evidence-registry');

const HOST_OBSERVATION = 'editor-host-observation';
const ISOLATED_OBSERVATION = 'editor-isolated-node-observation';

const CHECK_KINDS = ['build', 'test', 'browser', 'accessibility', 'security'];
const MAX_OUTPUT_BYTES = 1024 * 1024;
const MAX_AGE_MS = 60 * 60 * 1000;
const TERMINATION_GRACE_MS = 1000;
const SOURCE_EXCLUSIONS = ['.git', '.asef', '.data', 'node_modules', '.venv', '__pycache__', '.pytest_cache',
  'coverage', '.cache', '.next', '.nuxt', '.output', '.astro', '.svelte-kit', '.turbo',
  'dist', 'build', 'out', 'playwright-report', 'test-results'];
const digest = value => crypto.createHash('sha256').update(value).digest('hex');

function rejectCredentialArguments(argv) {
  // Argument arrays are recorded for replay. Credentials must not enter that history,
  // even in the common two-argument form that string-by-string redaction cannot see.
  const sensitiveFlag = /^--?(?:(?:[a-z0-9]+[-_])*(?:api[-_]?key|token|password|secret|authorization|credentials?|private[-_]?key|signing[-_]?key)|auth)(?:[=:]|$)/i;
  const authorization = /\b(?:authorization\s*[:=]|(?:bearer|basic)\s+\S+)/i;
  const credentialUrl = /\b[a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:[^/\s@]+@/i;
  if (argv.some(arg => containsCredential(arg) || sensitiveFlag.test(arg) || authorization.test(arg) || credentialUrl.test(arg) || redactSensitive(arg) !== arg)) {
    throw new Error('Editor check arguments must not contain credentials or authorization values. Use a credential-free test fixture; argument history is retained.');
  }
}

function safePath(root, relative, { directory = false, missing = false } = {}) {
  if (typeof relative !== 'string' || !relative || path.isAbsolute(relative) || relative.includes('\\') ||
      relative.includes(':') || relative.split('/').some(part => !part || part === '.' || part === '..')) {
    throw new Error('Invalid editor observation path.');
  }
  const parts = relative.split('/');
  let current = root;
  for (let i = 0; i < parts.length; i++) {
    current = path.join(current, parts[i]);
    if (!fs.existsSync(current)) {
      if (missing && !fs.lstatSync(path.dirname(current)).isSymbolicLink()) {
        for (let j = i; j < parts.length; j++) {
          const candidate = path.join(root, ...parts.slice(0, j + 1));
          try { fs.lstatSync(candidate); throw new Error('Unsafe editor observation path.'); }
          catch (error) { if (error.code !== 'ENOENT') throw error; }
        }
        return path.join(root, ...parts);
      }
      // lstat also detects a dangling link that existsSync would hide.
      try { fs.lstatSync(current); } catch { throw new Error(`Missing editor observation path: ${relative}`); }
    }
    const stat = fs.lstatSync(current);
    const needsDirectory = i < parts.length - 1 || directory;
    if (stat.isSymbolicLink() || (needsDirectory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1)) {
      throw new Error(`Editor observation paths must be regular and cannot use links: ${relative}`);
    }
  }
  return current;
}

// FileLock publishes the complete owner with link() followed by unlink().
// A concurrent preflight can see both names briefly. Never open a linked
// owner or apply this tolerance to observation data.
async function observationLockPath(root) {
  for (let attempt = 0; ; attempt++) {
    const filename = path.join(safePath(root, '.asef/editor', { directory: true }), 'observations.lock');
    const stat = fs.lstatSync(filename, { throwIfNoEntry: false });
    if (!stat || (stat.isFile() && stat.nlink === 1)) return filename;
    if (!stat.isFile() || stat.nlink !== 2 || attempt >= 20) {
      throw new Error('Editor observation lock must be regular and cannot use links.');
    }
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

function ensureDirectory(root, relative) {
  let partial = '';
  for (const part of relative.split('/')) {
    partial = partial ? `${partial}/${part}` : part;
    const filename = safePath(root, partial, { directory: true, missing: true });
    if (!fs.existsSync(filename)) fs.mkdirSync(filename, { mode: 0o700 });
  }
  return safePath(root, relative, { directory: true });
}

function writeAtomic(root, relative, value) {
  const filename = safePath(root, relative, { missing: true });
  const temporary = `${filename}.tmp-${crypto.randomUUID()}`;
  const fd = fs.openSync(temporary, 'wx', 0o600);
  try { fs.writeFileSync(fd, JSON.stringify(value, null, 2) + '\n'); fs.fsyncSync(fd); }
  finally { fs.closeSync(fd); }
  try { safePath(root, relative, { missing: true }); fs.renameSync(temporary, filename); }
  finally { fs.rmSync(temporary, { force: true }); }
}

function readJson(root, relative) {
  const file = safePath(root, relative);
  if (fs.statSync(file).size > 2 * MAX_OUTPUT_BYTES) throw new Error('Editor observation record exceeds its size limit.');
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function computeEditorSourceHash(projectDir) {
  const root = fs.realpathSync(projectDir);
  const excluded = new Set(SOURCE_EXCLUSIONS);
  const files = [];
  let bytes = 0;
  function walk(directory) {
    for (const item of fs.readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name < b.name ? -1 : Number(a.name > b.name))) {
      if (excluded.has(item.name) || item.name === '.env' || item.name.startsWith('.env.') && item.name !== '.env.example') continue;
      const filename = path.join(directory, item.name);
      const relative = path.relative(root, filename).split(path.sep).join('/');
      const stat = fs.lstatSync(filename);
      if (stat.isSymbolicLink()) throw new Error(`Editor source observation refuses symlinked input: ${relative}`);
      if (stat.isDirectory()) walk(filename);
      else if (stat.isFile()) {
        bytes += stat.size;
        if (files.length >= 20000 || stat.size > 64 * 1024 * 1024 || bytes > 256 * 1024 * 1024) {
          throw new Error('Editor source observation exceeds the bounded source-input size.');
        }
        files.push([relative, digest(fs.readFileSync(filename))]);
      } else throw new Error(`Unsupported editor source input: ${relative}`);
    }
  }
  walk(root);
  return digest(JSON.stringify(files));
}

function observationFiles(root) {
  const directory = '.asef/editor/observations';
  if (!fs.existsSync(path.join(root, directory))) {
    safePath(root, directory, { directory: true, missing: true });
    return [];
  }
  const full = safePath(root, directory, { directory: true });
  return fs.readdirSync(full).filter(name => name.endsWith('.json')).map(name => `${directory}/${name}`);
}

function validateRecord(root, relative) {
  const record = readJson(root, relative);
  if (record.schemaVersion !== 1 || ![HOST_OBSERVATION, ISOLATED_OBSERVATION].includes(record.authority) || record.productionQualified !== false ||
      !/^OBS-[a-f0-9-]{36}$/.test(record.id || '') || relative !== `.asef/editor/observations/${record.id}.json` ||
      !Number.isSafeInteger(record.sequence) || record.sequence < 1 || !CHECK_KINDS.includes(record.kind) ||
      !Array.isArray(record.argv) || !record.argv.length || record.argv.some(item => typeof item !== 'string') ||
      !/^[a-f0-9]{64}$/.test(record.commandDigest || '') || !/^[a-f0-9]{64}$/.test(record.sourceHash || '') ||
      !Number.isFinite(Date.parse(record.startedAt)) || !['RUNNING', 'COMPLETED'].includes(record.status)) {
    throw new Error(`Invalid editor observation record: ${relative}`);
  }
  if (record.authority === ISOLATED_OBSERVATION) {
    validateIsolatedRunnerImage(record.runnerImage);
    if (record.kind !== 'test' || record.reportRequest?.format !== 'node-test-tap' ||
        record.reportRequest.source !== 'stdout' ||
        record.passed && (!/^[a-f0-9-]{36}$/.test(record.executionId || '') ||
          !/^[a-f0-9]{64}$/.test(record.snapshotTreeHash || ''))) {
      throw new Error('Invalid isolated editor observation provenance.');
    }
  }
  if (record.status === 'RUNNING') {
    if (record.passed !== false || record.exitCode !== null || record.finishedAt !== null) throw new Error('Invalid running editor observation.');
    return record;
  }
  if (record.reportRequest) {
    reports.validateReportFormat(record.reportRequest.format, record.kind);
    if (record.report) {
      const reportPath = `.asef/editor/observations/${record.id}.report`;
      if (record.report.path !== reportPath || record.report.format !== record.reportRequest.format || record.reportError) {
        throw new Error('Invalid editor report binding.');
      }
      const file = safePath(root, reportPath);
      if (fs.statSync(file).size > reports.MAX_REPORT_BYTES) throw new Error('Retained editor report exceeds its limit.');
      const raw = fs.readFileSync(file, 'utf8');
      if (digest(raw) !== record.report.sha256 || JSON.stringify(reports.parseEditorReport(record.report.format, record.kind, raw)) !== JSON.stringify(record.report.summary)) {
        throw new Error('Retained editor report digest or parsed cases were modified.');
      }
      reports.validateReportTimes(record.report.format, raw, record.startedAt, record.finishedAt);
    } else if (typeof record.reportError !== 'string' || !record.reportError) throw new Error('Requested editor report is missing.');
  } else if (record.report || record.reportError) throw new Error('Editor report has no recorded request.');
  if (!Number.isFinite(Date.parse(record.finishedAt)) || Date.parse(record.finishedAt) < Date.parse(record.startedAt) ||
      !Number.isInteger(record.exitCode) || typeof record.passed !== 'boolean' ||
      record.passed !== (record.exitCode === 0 && !record.inputChanged && !record.outputExceeded && !record.error &&
        !record.cleanupUncertain && !record.outputIncomplete && !record.reportError &&
        (!record.reportRequest || record.report?.summary.passed === true))) {
    throw new Error('Invalid completed editor observation.');
  }
  for (const stream of ['stdout', 'stderr']) {
    const relativeLog = `.asef/editor/observations/${record.id}.${stream}.log`;
    if (record[`${stream}Path`] !== relativeLog) throw new Error('Invalid editor observation log path.');
    const file = safePath(root, relativeLog);
    if (fs.statSync(file).size > MAX_OUTPUT_BYTES || digest(fs.readFileSync(file)) !== record[`${stream}Digest`]) {
      throw new Error('Editor observation log digest is modified or incomplete.');
    }
  }
  return record;
}

function history(root) {
  const filenames = observationFiles(root);
  const indexPath = '.asef/editor/observation-sequence.json';
  if (!fs.existsSync(path.join(root, indexPath))) {
    safePath(root, indexPath, { missing: true });
    if (filenames.length) throw new Error('Editor observation history is missing its sequence; restore the complete records.');
    return { index: { schemaVersion: 1, next: 1, attempts: [] }, records: [] };
  }
  const index = readJson(root, indexPath);
  if (index.schemaVersion !== 1 || !Array.isArray(index.attempts) || index.attempts.length > 5000 ||
      index.next !== index.attempts.length + 1) throw new Error('Invalid editor observation history index.');
  const indexed = new Set();
  const records = index.attempts.map((attempt, position) => {
    if (!/^OBS-[a-f0-9-]{36}$/.test(attempt.id || '') || indexed.has(attempt.id) || attempt.sequence !== position + 1 ||
        !CHECK_KINDS.includes(attempt.kind) || !/^[a-f0-9]{64}$/.test(attempt.commandDigest || '') ||
        !/^[a-f0-9]{64}$/.test(attempt.sourceHash || '') || !Number.isFinite(Date.parse(attempt.startedAt))) {
      throw new Error('Invalid editor observation attempt index.');
    }
    indexed.add(attempt.id);
    const relative = `.asef/editor/observations/${attempt.id}.json`;
    if (!fs.existsSync(path.join(root, relative))) {
      safePath(root, relative, { missing: true });
      return { ...attempt, schemaVersion: 1, authority: attempt.authority || HOST_OBSERVATION, productionQualified: false,
        status: 'MISSING', passed: false, exitCode: null, finishedAt: null, argv: [],
        error: 'Observation record is missing; re-execute this exact check. Earlier passing attempts cannot replace it.' };
    }
    const record = validateRecord(root, relative);
    if (record.authority !== (attempt.authority || HOST_OBSERVATION) || record.runnerImage !== attempt.runnerImage) {
      throw new Error('Editor observation execution authority differs from its recorded attempt.');
    }
    for (const field of ['id', 'sequence', 'kind', 'commandDigest', 'startedAt']) {
      if (record[field] !== attempt[field]) throw new Error('Editor observation differs from its recorded attempt.');
    }
    return record;
  });
  if (filenames.some(file => !indexed.has(path.basename(file, '.json')))) throw new Error('Unindexed editor observation cannot be accepted.');
  return { index, records };
}

function readEditorObservations(projectDir) {
  verifyEditorInstallation(projectDir);
  const root = fs.realpathSync(projectDir);
  const current = computeEditorSourceHash(root);
  const { records } = history(root);
  const sequences = new Set();
  const latest = new Map();
  for (const record of records) {
    if (sequences.has(record.sequence)) throw new Error('Duplicate editor observation sequence.');
    sequences.add(record.sequence);
    latest.set(`${record.kind}:${record.commandDigest}`, record.id);
  }
  return records.map(record => {
    const timestamp = Date.parse(record.finishedAt || record.startedAt);
    const stale = record.sourceHash !== current || Date.now() - timestamp > MAX_AGE_MS || timestamp > Date.now() + 60000;
    const superseded = latest.get(`${record.kind}:${record.commandDigest}`) !== record.id;
    let reportStale = false;
    if (!superseded && !stale && record.report?.format === 'build-files') {
      try { reportStale = !reports.buildOutputsCurrent(root, fs.readFileSync(safePath(root, record.report.path), 'utf8')); }
      catch { reportStale = true; }
    }
    return { ...record, recordedPassed: record.passed, stale: stale || reportStale, reportStale, superseded,
      passed: record.status === 'COMPLETED' && record.passed && !stale && !reportStale && !superseded };
  });
}

function runHostCommand(root, options, timeoutMs) {
  const env = sanitizeEnvironment(process.env);
  for (const key of ['NODE_OPTIONS', 'NODE_PATH', 'PYTHONPATH', 'PYTHONSTARTUP', 'BASH_ENV', 'ENV']) delete env[key];
  const resolved = resolveExecutableForSpawn(options.argv[0], options.argv.slice(1));
  return new Promise(resolve => {
    let child, timer, terminationTimer, stdout = Buffer.alloc(0), stderr = Buffer.alloc(0), reason = null,
      outputExceeded = false, cleanupUncertain = false, outputIncomplete = false, settled = false;
    const finish = code => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(terminationTimer);
      options.abortSignal?.removeEventListener('abort', abort);
      resolve({ exitCode: reason === 'timeout' ? 124 : reason === 'aborted' ? 130 : reason ? 1 : code ?? 1,
        reportStdout: stdout.toString('utf8'),
        stdout: redactSensitive(stdout.toString('utf8')), stderr: redactSensitive(stderr.toString('utf8')),
        error: reason, outputExceeded, cleanupUncertain, outputIncomplete });
    };
    const stop = why => {
      if (settled || reason) return;
      reason = why;
      killProcessTree(child);
      // A detached descendant can retain inherited pipes after the tracked child
      // exits. Native checks cannot guarantee that such a process is terminated.
      // Bound our own wait, retain a failed result, and make that uncertainty explicit.
      terminationTimer = setTimeout(() => {
        cleanupUncertain = true;
        outputIncomplete = true;
        child?.stdin?.destroy();
        child?.stdout?.destroy();
        child?.stderr?.destroy();
        child?.unref();
        finish(null);
      }, TERMINATION_GRACE_MS);
    };
    const abort = () => stop('aborted');
    if (options.abortSignal?.aborted) { reason = 'aborted'; finish(130); return; }
    try {
      child = spawn(resolved.executable, resolved.args, { cwd: root, env, shell: false,
        detached: process.platform !== 'win32', windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
      child.stdin.end();
      child.stdout.on('data', bytes => {
        const left = Math.max(0, MAX_OUTPUT_BYTES - stdout.length - stderr.length);
        stdout = Buffer.concat([stdout, bytes.subarray(0, left)]);
        if (bytes.length > left) { outputExceeded = true; stop('output-limit'); }
      });
      child.stderr.on('data', bytes => {
        const left = Math.max(0, MAX_OUTPUT_BYTES - stdout.length - stderr.length);
        stderr = Buffer.concat([stderr, bytes.subarray(0, left)]);
        if (bytes.length > left) { outputExceeded = true; stop('output-limit'); }
      });
      child.on('error', error => { reason = `spawn: ${error.code || 'failed'}`; finish(1); });
      child.on('close', finish);
      options.abortSignal?.addEventListener('abort', abort, { once: true });
      timer = setTimeout(() => stop('timeout'), timeoutMs);
    } catch (error) { reason = `spawn: ${error.code || 'failed'}`; finish(1); }
  });
}

async function runIsolatedEditorTest(root, options, timeoutMs, runner, inputHash) {
  const result = await runner(options.argv.join(' '), { projectDir: root, timeoutMs,
    abortSignal: options.abortSignal, expectedSourceTreeHash: inputHash, boundedInputs: true });
  const bound = result.sourceTreeHash === inputHash;
  const complete = result.completed && bound && !options.abortSignal?.aborted;
  return { exitCode: complete ? result.exitCode : 1, reportStdout: result.stdout,
    stdout: redactSensitive(result.stdout), stderr: redactSensitive(result.stderr),
    error: complete ? null : 'isolated-test-incomplete-or-unavailable',
    outputExceeded: false, cleanupUncertain: false, outputIncomplete: !complete,
    executionId: result.executionId ?? null, snapshotTreeHash: result.snapshotTreeHash ?? null };
}

async function observeEditorCommand(projectDir, options = {}) {
  const isolated = options.isolated === true;
  if ((options.hostObservation === true) === isolated) {
    throw new Error('Choose exactly one explicit editor execution mode: --host-observation or --isolated.');
  }
  if (!CHECK_KINDS.includes(options.kind) || !Array.isArray(options.argv) || options.argv.length < 1 || options.argv.length > 64 ||
      options.argv.some(arg => typeof arg !== 'string' || arg.includes('\0') || arg.length > 16384) ||
      JSON.stringify(options.argv).length > 65536) throw new Error('Specify a valid editor check kind and a bounded executable argument array.');
  rejectCredentialArguments(options.argv);
  const runtime = options.reportFormat === 'django-runtime-json';
  const probe = runtime || options.reportFormat === 'postgres-journey-json';
  if (probe || ['junit-xml', 'pytest-json', 'bandit-json'].includes(options.reportFormat)) {
    const [python, ...args] = options.argv;
    const expected = ['-I', '.asef/framework/engine/editor/postgres_journey.py'];
    if (runtime) expected.push('--runtime');
    const valid = probe
      ? JSON.stringify(args) === JSON.stringify(expected) && (options.report ?? 'stdout') === 'stdout'
      : args[0] === '-m' && args[1] === (options.reportFormat === 'bandit-json' ? 'bandit' : 'pytest');
    if (!['python', 'python3'].includes(python) || !valid) throw new Error('Use the documented direct Python tool invocation.');
    if (options.reportFormat === 'junit-xml' && (!options.report || options.report === 'stdout' ||
        !args.includes('--junitxml=' + options.report))) throw new Error('Bind --junitxml to the requested report file.');
  }
  let runner;
  const runnerImage = isolated ? process.env.ASEF_RUNNER_IMAGE : undefined;
  if (isolated) {
    if (options.kind !== 'test' || options.reportFormat !== 'node-test-tap' || (options.report ?? 'stdout') !== 'stdout' ||
        options.argv[0] !== 'node' || options.argv[1] !== '--test' ||
        !options.argv.slice(2).every(arg => /^[a-z0-9_./-]+$/i.test(arg) &&
          !arg.startsWith('-') && !arg.startsWith('/') && !arg.split('/').includes('..'))) {
      throw new Error('Isolated editor checks support only Node built-in tests with a TAP stdout report.');
    }
    runner = createIsolatedTestRunner(runnerImage);
  } else {
    validateExecutable(options.argv[0]);
  }
  const timeoutMs = options.timeoutMs ?? 120000;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 50 || timeoutMs > 900000) throw new Error('Editor check timeout must be 50–900000 milliseconds.');
  verifyEditorInstallation(projectDir);
  const root = fs.realpathSync(projectDir);
  if (probe) {
    // Check the pinned external contract before letting a probe mutate its fixture.
    const state = require('./workflow').getEditorStatus(root);
    if (state.currentStage !== 5 || state.stages[5].status === 'COMPLETED' || state.stale.length ||
        !state.stages[2].architecture?.evidence?.includes(options.reportFormat)) {
      throw new Error('The persistence probe requires current stage 5 inputs and a compatible architecture.');
    }
  }
  const preparedReport = reports.prepareEditorReport(root, options);
  ensureDirectory(root, '.asef/editor/observations');
  const lockPath = await observationLockPath(root);
  const lock = new FileLock(lockPath);
  const beforeHash = computeEditorSourceHash(root);
  const inputHash = isolated ? computeSourceTreeHash(root, { bounded: true }) : null;
  const authority = isolated ? ISOLATED_OBSERVATION : HOST_OBSERVATION;
  let record;
  lock.withLock(() => {
    const indexPath = '.asef/editor/observation-sequence.json';
    const { index } = history(root);
    if (index.next > 5000) throw new Error('Editor observation history limit reached; retain this trial before starting a separately reviewed project.');
    const id = `OBS-${crypto.randomUUID()}`;
    record = { schemaVersion: 1, id, sequence: index.next, kind: options.kind, argv: redactSensitive(options.argv),
      commandDigest: digest(JSON.stringify(isolated ? [runnerImage, options.argv] : options.argv)),
      authority, ...(isolated ? { runnerImage } : {}), productionQualified: false,
      status: 'RUNNING', passed: false, exitCode: null, sourceHash: beforeHash, startedAt: new Date().toISOString(), finishedAt: null };
    if (preparedReport) record.reportRequest = { format: preparedReport.format, source: preparedReport.source };
    index.attempts.push(Object.fromEntries(['id', 'sequence', 'kind', 'commandDigest', 'sourceHash', 'startedAt'].map(key => [key, record[key]])));
    Object.assign(index.attempts.at(-1), { authority, ...(isolated ? { runnerImage } : {}) });
    index.next++;
    writeAtomic(root, indexPath, index);
    writeAtomic(root, `.asef/editor/observations/${id}.json`, record);
  });
  const runningBytes = JSON.stringify(record);
  const result = isolated
    ? await runIsolatedEditorTest(root, options, timeoutMs, runner, inputHash)
    : await runHostCommand(root, options, timeoutMs);
  for (const stream of ['stdout', 'stderr']) {
    if (containsCredential(result[stream])) {
      result[stream] = '[REDACTED]';
      result.error = 'sensitive-output';
    }
  }
  // Redaction or decoding an incomplete UTF-8 sequence may expand the stored log.
  if (Buffer.byteLength(result.stdout) + Buffer.byteLength(result.stderr) > MAX_OUTPUT_BYTES) {
    result.outputExceeded = true;
    result.error ||= 'stored-output-limit';
    let remaining = MAX_OUTPUT_BYTES;
    for (const stream of ['stdout', 'stderr']) {
      let value = Buffer.from(result[stream]).subarray(0, remaining).toString('utf8');
      while (Buffer.byteLength(value) > remaining) value = value.slice(0, -1);
      result[stream] = value;
      remaining -= Buffer.byteLength(value);
    }
  }
  let collectedReport = null, reportError = null;
  if (preparedReport) {
    try {
      collectedReport = reports.collectEditorReport(root, preparedReport, { kind: record.kind,
        stdout: result.reportStdout, startedAt: record.startedAt });
      // Preserve the report's exact semantics or reject it. Never persist raw
      // credentials by bypassing the normal command-output redaction boundary.
      if (redactSensitive(collectedReport.raw) !== collectedReport.raw) throw new Error('Tool report contains sensitive values; use a credential-free test fixture.');
    } catch (error) { collectedReport = null; reportError = redactSensitive(error.message); }
  }
  delete result.reportStdout;
  let afterHash = beforeHash;
  let inputChanged = true;
  try {
    afterHash = computeEditorSourceHash(root);
    inputChanged = beforeHash !== afterHash || (isolated && inputHash !== computeSourceTreeHash(root, { bounded: true }));
  } catch { /* Unsafe or unavailable inputs cannot finalize as passing. */ }
  lock.withLock(() => {
    const recordPath = `.asef/editor/observations/${record.id}.json`;
    if (JSON.stringify(readJson(root, recordPath)) !== runningBytes) throw new Error('Running editor observation was modified during execution.');
    for (const stream of ['stdout', 'stderr']) {
      const relative = `.asef/editor/observations/${record.id}.${stream}.log`;
      const file = safePath(root, relative, { missing: true });
      fs.writeFileSync(file, result[stream], { flag: 'wx', mode: 0o600 });
      record[`${stream}Path`] = relative;
      record[`${stream}Digest`] = digest(result[stream]);
    }
    if (preparedReport) {
      record.reportError = reportError;
      record.report = null;
      if (collectedReport) {
        const reportPath = `.asef/editor/observations/${record.id}.report`;
        fs.writeFileSync(safePath(root, reportPath, { missing: true }), collectedReport.raw, { flag: 'wx', mode: 0o600 });
        record.report = { format: preparedReport.format, path: reportPath,
          sha256: digest(collectedReport.raw), summary: collectedReport.summary };
      }
    }
    if (isolated) Object.assign(record, { executionId: result.executionId, snapshotTreeHash: result.snapshotTreeHash });
    Object.assign(record, { status: 'COMPLETED', exitCode: result.exitCode, error: result.error, outputExceeded: result.outputExceeded,
      cleanupUncertain: result.cleanupUncertain, outputIncomplete: result.outputIncomplete,
      inputChanged, sourceHash: afterHash, inputSourceHash: beforeHash, finishedAt: new Date().toISOString(),
      passed: result.exitCode === 0 && !result.error && !result.outputExceeded && !inputChanged &&
        !result.cleanupUncertain && !result.outputIncomplete && !reportError &&
        (!preparedReport || collectedReport?.summary.passed === true) });
    writeAtomic(root, recordPath, record);
  });
  return record;
}

module.exports = { CHECK_KINDS, SOURCE_EXCLUSIONS, MAX_AGE_MS, HOST_OBSERVATION, ISOLATED_OBSERVATION, computeEditorSourceHash, observeEditorCommand, readEditorObservations };
