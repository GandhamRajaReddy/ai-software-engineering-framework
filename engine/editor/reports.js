const { containsCredential } = require('./secret-policy');
// Parse observed tool reports. This validates report structure and execution
// outcomes; it is not independent authority over the tool or its assertions.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const MAX_REPORT_BYTES = 2 * 1024 * 1024;
const MAX_CASES = 2000;
const MAX_BUILD_ENTRIES = 4000;
const MAX_BUILD_DEPTH = 32;
const FORMATS = Object.freeze({
  'junit-xml': ['test'], 'django-runtime-json': ['test'],
  'pytest-json': ['test'], 'bandit-json': ['security'], 'postgres-journey-json': ['browser'],
  'node-test-tap': ['test'], 'playwright-json': ['test', 'browser'],
  'axe-json': ['accessibility'], 'npm-audit-json': ['security'], 'build-files': ['build']
});
const BUILD_ROOTS = ['dist', 'build', 'out', '.next', '.nuxt', '.output', '.svelte-kit'];
const REPORT_ROOTS = ['test-results', 'playwright-report', 'coverage'];
const hash = value => crypto.createHash('sha256').update(value).digest('hex');
// Nested reports still start at a generated tree excluded from source hashing.
// Never infer an output directory from an arbitrary path containing "dist".
function supportedBuildDirectory(relative) {
  if (typeof relative !== 'string') return false;
  const [first, second] = relative.split('/');
  return BUILD_ROOTS.includes(first) ||
    (['frontend', 'client', 'web', 'ui'].includes(first) && BUILD_ROOTS.includes(second));
}

function fail(message) { throw new Error(`Editor report: ${message}`); }
function integer(value) { return Number.isSafeInteger(value) && value >= 0; }
function text(value, label = 'case identifier') {
  if (typeof value !== 'string' || !value.trim() || value.length > 4096 || /[\x00-\x1f]/.test(value)) fail(`Invalid ${label}.`);
  return value;
}
function array(value, label) { if (!Array.isArray(value) || value.length > MAX_CASES) fail(`Invalid or oversized ${label}.`); return value; }
function validateReportFormat(format, kind) {
  if (!Object.hasOwn(FORMATS, format)) fail('Unsupported report format.');
  if (!FORMATS[format].includes(kind)) fail('Report format does not support this check category.');
}
function finish(format, kind, cases, extra = {}) {
  if (!cases.length || cases.length > MAX_CASES) fail('Report must contain a bounded nonempty set of executed cases.');
  const seen = new Set();
  for (const item of cases) {
    text(item.id); text(item.title, 'case title');
    if (seen.has(item.id)) fail('Duplicate case identifier in report.');
    seen.add(item.id);
    if (!['passed', 'failed', 'skipped', 'incomplete'].includes(item.status)) fail('Invalid case status.');
  }
  const result = { format, kind, passed: cases.every(item => item.status === 'passed') && extra.globalFailure !== true,
    caseCount: cases.length, cases, ...extra };
  if (Buffer.byteLength(JSON.stringify(result)) > 1024 * 1024) fail('Parsed report exceeds its retained summary limit.');
  return result;
}

function parseTap(raw, kind) {
  const lines = raw.replace(/\r\n/g, '\n').split('\n');
  if (lines.filter(line => line === 'TAP version 13').length !== 1 || !lines.includes('TAP version 13') || /(?:^|\n)\s*Bail out!/i.test(raw)) fail('A complete Node TAP report is required.');
  const counters = {};
  for (const key of ['tests', 'suites', 'pass', 'fail', 'cancelled', 'skipped', 'todo', 'duration_ms']) {
    const values = lines.map(line => line.match(new RegExp(`^# ${key} (\\d+(?:\\.\\d+)?)$`))).filter(Boolean);
    if (values.length !== 1) fail('Incomplete or repeated TAP execution summary.');
    counters[key] = Number(values[0][1]);
    if (key !== 'duration_ms' && !integer(counters[key])) fail('Invalid TAP summary count.');
  }
  const plans = lines.filter(line => /^1\.\.\d+$/.test(line));
  if (plans.length !== 1) fail('TAP requires one complete root plan.');
  const parents = new Map(), cases = []; let roots = 0, suites = 0;
  const sequence = new Map();
  for (let index = 0; index < lines.length; index++) {
    const heading = lines[index].match(/^( *)# Subtest: (.+)$/);
    if (heading) {
      const depth = heading[1].length;
      for (const key of parents.keys()) if (key >= depth) parents.delete(key);
      parents.set(depth, heading[2]);
      continue;
    }
    const point = lines[index].match(/^( *)(not ok|ok) (\d+) - (.+?)(?: # (SKIP|TODO)(?:\s.*)?)?$/);
    if (!point) continue;
    const depth = point[1].length;
    if (depth === 0) roots++;
    const parent = [...parents].filter(([key]) => key < depth).sort((a, b) => a[0] - b[0]).map(([, value]) => value);
    const scope = JSON.stringify(parent);
    const next = (sequence.get(scope) || 0) + 1;
    if (Number(point[3]) !== next) fail('TAP case sequence is incomplete or duplicated.');
    sequence.set(scope, next);
    let type = 'test';
    for (let offset = index + 1; offset < lines.length && /^\s/.test(lines[offset]); offset++) {
      const diagnostic = lines[offset].match(/^\s+type: ['"]?(test|suite)['"]?\s*$/);
      if (diagnostic) type = diagnostic[1];
      if (lines[offset].trim() === '...') break;
    }
    if (type === 'suite') { suites++; continue; }
    const title = [...parent, point[4]].join(' > ');
    cases.push({ id: `node:${title}`, title, status: point[5] ? 'skipped' : point[2] === 'ok' ? 'passed' : 'failed' });
  }
  if (roots !== Number(plans[0].slice(3)) || counters.tests !== cases.length || counters.suites !== suites ||
      counters.pass + counters.fail + counters.cancelled + counters.skipped + counters.todo !== counters.tests ||
      counters.pass !== cases.filter(item => item.status === 'passed').length) fail('TAP plan and execution counts do not agree.');
  return finish('node-test-tap', kind, cases, { globalFailure: counters.fail + counters.cancelled + counters.skipped + counters.todo > 0 });
}

function parsePlaywright(value, kind) {
  const cases = []; const outcomes = { expected: 0, unexpected: 0, skipped: 0, flaky: 0 };
  if (!value || !value.config || !Array.isArray(value.config.projects) || !value.stats ||
      !Number.isFinite(Date.parse(value.stats.startTime)) || !Number.isFinite(value.stats.duration) || value.stats.duration < 0) fail('Invalid Playwright report metadata.');
  const errors = array(value.errors, 'Playwright errors');
  const projects = new Set(value.config.projects.map(project => {
    if (typeof project.id !== 'string' || project.id.length > 512 || /[\x00-\x1f]/.test(project.id)) fail('Invalid Playwright project ID.');
    return project.id;
  }));
  if (!projects.size || projects.size !== value.config.projects.length) fail('Playwright report has missing or duplicate configured projects.');
  const walk = (suites, depth = 0) => {
    if (depth > 24) fail('Playwright suite nesting exceeds its bound.');
    for (const suite of array(suites, 'Playwright suites')) {
      for (const spec of array(suite.specs, 'Playwright specs')) {
        text(spec.id); text(spec.title, 'Playwright title');
        for (const item of array(spec.tests, 'Playwright tests')) {
          if (!projects.has(item.projectId) || !Object.hasOwn(outcomes, item.status)) fail('Invalid Playwright result project or outcome.');
          outcomes[item.status]++;
          const results = array(item.results, 'Playwright execution results');
          if (!results.length) fail('Playwright case has no execution result.');
          for (const result of results) {
            if (!['passed', 'failed', 'timedOut', 'skipped', 'interrupted'].includes(result.status) ||
                !integer(result.retry) || !Number.isFinite(result.duration) || result.duration < 0 ||
                !Number.isFinite(Date.parse(result.startTime)) || !Array.isArray(result.errors)) fail('Invalid Playwright execution result.');
          }
          const passed = spec.ok === true && item.expectedStatus === 'passed' && item.status === 'expected' &&
            results.length === 1 && results[0].retry === 0 && results[0].status === 'passed' &&
            results[0].errors.length === 0 && !results[0].error;
          cases.push({ id: `playwright:${spec.id}:${item.projectId}`, title: spec.title,
            status: passed ? 'passed' : item.status === 'skipped' ? 'skipped' : 'failed' });
          if (cases.length > MAX_CASES) fail('Too many Playwright cases.');
        }
      }
      if (suite.suites) walk(suite.suites, depth + 1);
    }
  };
  walk(value.suites);
  for (const [key, count] of Object.entries(outcomes)) if (!integer(value.stats[key]) || value.stats[key] !== count) fail('Playwright execution count does not match its cases.');
  return finish('playwright-json', kind, cases, { globalFailure: errors.length > 0,
    scope: 'Playwright test results; inspect tests to establish actual browser interactions.' });
}

function parseAxe(value, kind) {
  const reports = Array.isArray(value) ? value : [value]; const cases = [];
  if (!reports.length || reports.length > 100) fail('Axe requires a bounded nonempty page result set.');
  for (const [runIndex, report] of reports.entries()) {
    if (report?.testEngine?.name !== 'axe-core' || typeof report.testEngine.version !== 'string' ||
        !/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(report.testEngine.version) || !Number.isFinite(Date.parse(report.timestamp))) fail('Invalid axe report engine or timestamp.');
    text(report.url, 'axe tested URL');
    for (const field of ['passes', 'violations', 'incomplete', 'inapplicable']) {
      for (const rule of array(report[field], `axe ${field}`)) {
        text(rule.id, 'axe rule ID');
        const nodes = array(rule.nodes, 'axe rule nodes');
        if (field === 'inapplicable') continue;
        if (!nodes.length) fail('Axe rule has no executed DOM nodes.');
        const target = (parts, depth = 0) => {
          if (depth > 8 || !Array.isArray(parts) || !parts.length || parts.length > 64) fail('Invalid axe DOM node target.');
          for (const part of parts) Array.isArray(part) ? target(part, depth + 1) : text(part, 'axe DOM node selector');
        };
        for (const node of nodes) {
          if (!node || typeof node !== 'object' || Array.isArray(node)) fail('Invalid axe DOM node.');
          target(node.target);
        }
        // Retain array order as run identity: a route can be exercised at
        // several viewport sizes or UI states with the same axe rule IDs.
        cases.push({ id: `axe:${report.url}:run-${runIndex + 1}:${rule.id}`, title: `${report.url} / run ${runIndex + 1} / ${rule.id}`,
          status: field === 'passes' ? 'passed' : field === 'incomplete' ? 'incomplete' : 'failed' });
      }
    }
  }
  return finish('axe-json', kind, cases, { scope: 'Automated axe rules on the reported rendered pages; manual accessibility review remains separate.' });
}

function parseAudit(value, kind) {
  const findings = value?.metadata?.vulnerabilities;
  if (value?.auditReportVersion !== 2 || !value.vulnerabilities || typeof value.vulnerabilities !== 'object' ||
      Array.isArray(value.vulnerabilities) || !integer(value.metadata?.dependencies?.total) || value.error || !findings) fail('Invalid npm audit v2 report.');
  const levels = ['info', 'low', 'moderate', 'high', 'critical'];
  if (levels.some(level => !integer(findings[level])) || !integer(findings.total) ||
      levels.reduce((sum, level) => sum + findings[level], 0) !== findings.total ||
      Object.keys(value.vulnerabilities).length !== findings.total) fail('npm audit finding counts do not agree.');
  return finish('npm-audit-json', kind, [{ id: 'npm-audit:dependencies', title: 'npm dependency vulnerability audit',
    status: findings.total === 0 ? 'passed' : 'failed' }], { dependencyCount: value.metadata.dependencies.total,
    scope: 'Known dependency advisories only; application security assertions and configuration review remain necessary.' });
}

function parsePytest(value, kind) {
  const tests = array(value?.tests, 'pytest tests');
  const collectors = array(value.collectors, 'pytest collectors');
  const summary = value.summary;
  if (!Number.isFinite(value.created) || !Number.isFinite(value.duration) || value.duration < 0 ||
      !collectors.length || !integer(value.exitcode) || summary?.total !== tests.length ||
      summary.collected !== tests.length || !integer(summary.passed)) fail('Invalid or incomplete pytest summary.');
  const cases = tests.map(item => {
    const title = text(item.nodeid);
    const passed = item.outcome === 'passed' && ['setup', 'call', 'teardown'].every(key =>
      item[key]?.outcome === 'passed' && Number.isFinite(item[key].duration) && item[key].duration >= 0 && !item[key].wasxfail);
    return { id: 'pytest:' + title, title, status: passed ? 'passed' : 'failed' };
  });
  return finish('pytest-json', kind, cases, { globalFailure: value.exitcode !== 0 || summary.passed !== tests.length ||
    Object.keys(summary).some(key => !['total','collected','passed'].includes(key) && summary[key] !== 0) ||
    collectors.some(c => c.outcome !== 'passed' || !Array.isArray(c.result)) });
}

function parseBandit(value, kind) {
  const totals = value?.metrics?._totals;
  const clean = metric => integer(metric?.loc) && metric.nosec === 0 && metric.skipped_tests === 0 &&
    ['LOW','MEDIUM','HIGH','UNDEFINED'].every(level => metric['SEVERITY.' + level] === 0);
  if (!Number.isFinite(Date.parse(value?.generated_at)) || !integer(totals?.loc) || !totals.loc) fail('Missing Bandit scan metrics.');
  const files = Object.entries(value.metrics).filter(([name]) => name !== '_totals');
  return finish('bandit-json', kind, files.map(([name, metric]) => ({
    id: 'bandit:' + name, title: name, status: clean(metric) ? 'passed' : 'failed'
  })), { globalFailure: !clean(totals) || array(value.errors, 'scan errors').length > 0 ||
    array(value.results, 'scan results').length > 0 || files.reduce((sum, [, m]) => sum + m.loc, 0) !== totals.loc });
}

function parseJourney(value, kind) {
  const reviewed = value?.schemaVersion === 2;
  const digest = hash => typeof hash === 'string' && /^[a-f0-9]{64}$/.test(hash);
  if ((!reviewed && value?.schemaVersion !== 1) || !digest(value.contractDigest) ||
      (reviewed ? !digest(value.reviewerDigest) : Object.hasOwn(value, 'reviewerDigest'))) fail('Invalid journey binding.');
  return finish('postgres-journey-json', kind, array(value.results, 'journeys').map(item => {
    if (!/^REQ-\d{3,}$/.test(item.id)) fail('Invalid requirement.');
    if (!Array.isArray(item.scripts) || !item.scripts.length || item.scripts.length > 256 ||
        !item.scripts.every(hash => typeof hash === 'string' && /^[a-f0-9]{64}$/.test(hash))) fail('Missing served script identities.');
    if (Object.hasOwn(item, 'steps')) {
      if (!reviewed || !Array.isArray(item.steps) || !item.steps.length || item.steps.length > 32 ||
          new Set(item.steps.map(step => step?.id)).size !== item.steps.length ||
          !item.steps.every(step => typeof step?.id === 'string' && /^[a-z][a-z0-9-]{0,47}$/.test(step.id) &&
            step.status === 'passed')) fail('Invalid transition evidence.');
      return { id: 'postgres:' + item.id, title: item.id, scripts: item.scripts,
        steps: item.steps.map(step => step.id), status: 'passed' };
    }
    return { id: 'postgres:' + item.id, title: item.id, scripts: item.scripts,
      status: item.ownership === true && item.denied === true && item.mutation === true && item.persisted === true && item.fresh === true ? 'passed' : 'failed' };
  }), { contractDigest: value.contractDigest, ...(reviewed ? { reviewerDigest: value.reviewerDigest } : {}) });
}

function parseRuntime(value, kind) {
  if (value?.schemaVersion !== 1 || typeof value.contractDigest !== 'string' || !/^[a-f0-9]{64}$/.test(value.contractDigest) ||
      !Number.isFinite(Date.parse(value.generated_at)) ||
      JSON.stringify(value.migrations) !== JSON.stringify(['auth.0001_initial', 'sessions.0001_initial'])) {
    fail('Invalid Django runtime or missing migrations.');
  }
  const results = array(value.results, 'API reads');
  if (!results.length || results.length > 32) fail('Missing or oversized API reads.');
  return finish('django-runtime-json', kind, results.map(item => {
    if (typeof item?.id !== 'string' || !/^REQ-\d{3,}$/.test(item.id)) fail('Invalid runtime requirement.');
    return { id: 'api:' + item.id, title: item.id,
      status: item.status === 200 && [401,403].includes(item.denied) && item.matches === true ? 'passed' : 'failed' };
  }), { migrations: value.migrations, contractDigest: value.contractDigest });
}

function parseEditorReport(format, kind, raw) {
  validateReportFormat(format, kind);
  if (typeof raw !== 'string' || Buffer.byteLength(raw) > MAX_REPORT_BYTES || !raw.trim()) fail('Report must be nonempty and bounded.');
  if (format === 'junit-xml') return finish(format, kind, require('./junit').parseJUnit(raw).cases);
  if (format === 'node-test-tap') return parseTap(raw, kind);
  let value; try { value = JSON.parse(raw); } catch { fail('Malformed JSON report.'); }
  if (format === 'django-runtime-json') return parseRuntime(value, kind);
  if (format === 'pytest-json') return parsePytest(value, kind);
  if (format === 'bandit-json') return parseBandit(value, kind);
  if (format === 'postgres-journey-json') return parseJourney(value, kind);
  if (format === 'playwright-json') return parsePlaywright(value, kind);
  if (format === 'axe-json') return parseAxe(value, kind);
  if (format === 'npm-audit-json') return parseAudit(value, kind);
  if (value.schemaVersion !== 1 || !Array.isArray(value.files) || typeof value.outputDirectory !== 'string' ||
      !supportedBuildDirectory(value.outputDirectory)) fail('Invalid recorded build manifest.');
  return finish(format, kind, value.files.map(file => {
    if (!integer(file.bytes) || !/^[a-f0-9]{64}$/.test(file.sha256 || '') || !file.path?.startsWith(`${value.outputDirectory}/`)) fail('Invalid build output digest or path.');
    return { id: `build:${text(file.path, 'build output path')}`, title: file.path, status: 'passed' };
  }), { scope: 'Observed build output file identities, not an independent build or deploy attestation.' });
}

function safeReportPath(root, relative, { missing = false, directory = false } = {}) {
  if (typeof relative !== 'string' || !relative || relative.includes('\\') || relative.includes(':') || path.isAbsolute(relative) ||
      /[\x00-\x1f<>"|?*]/.test(relative) || relative.split('/').some(piece => !piece || piece === '.' || piece === '..' || /[. ]$/.test(piece) ||
        /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]|conin\$|conout\$)(?:\.|$)/i.test(piece))) fail('Unsafe report path.');
  const parts = relative.split('/'); let current = root;
  for (let index = 0; index < parts.length; index++) {
    current = path.join(current, parts[index]); let stat;
    try { stat = fs.lstatSync(current); } catch (error) {
      if (missing && error.code === 'ENOENT') return path.join(root, ...parts);
      throw error;
    }
    if (stat.isSymbolicLink() || (index < parts.length - 1 || directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1)) fail('Report paths must use unlinked regular files and directories.');
  }
  return current;
}
function fingerprint(filename) {
  if (!fs.existsSync(filename)) return null;
  const stat = fs.lstatSync(filename);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > MAX_REPORT_BYTES) fail('Report file must be bounded, regular and unlinked.');
  return { size: stat.size, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, ino: stat.ino, sha256: hash(fs.readFileSync(filename)) };
}
function buildFiles(root, relative, { missing = false } = {}) {
  const start = safeReportPath(root, relative, { directory: true, missing });
  if (!fs.existsSync(start) && missing) return [];
  const files = []; let bytes = 0, entries = 0;
  function walk(directory, depth = 0) {
    if (depth > MAX_BUILD_DEPTH) fail('Build output directory depth exceeds its bound.');
    for (const name of fs.readdirSync(directory).sort()) {
      if (++entries > MAX_BUILD_ENTRIES) fail('Build output directory entry count exceeds its bound.');
      const filename = path.join(directory, name); const local = path.relative(root, filename).split(path.sep).join('/');
      const stat = fs.lstatSync(filename);
      if (stat.isSymbolicLink() || !stat.isDirectory() && (!stat.isFile() || stat.nlink !== 1)) fail('Build output contains a link or unsupported file.');
      const lower = name.toLowerCase();
      if (['.asef', '.git', '.npmrc', '.netrc', 'auth.json', 'credentials.json', 'secrets.json'].includes(lower) ||
          lower === '.env' || lower.startsWith('.env.') || lower.endsWith('.env') ||
          /\.(pem|key|p12|pfx)$/.test(lower) || /^id_(rsa|dsa|ecdsa|ed25519)(\.|$)/.test(lower)) {
        fail('Build output includes private development or credential files.');
      }
      if (stat.isDirectory()) walk(filename, depth + 1);
      else {
        bytes += stat.size;
        if (files.length >= MAX_CASES || stat.size > 64 * 1024 * 1024 || bytes > 256 * 1024 * 1024) fail('Build output exceeds its bounded manifest size.');
        const contents = fs.readFileSync(filename);
        if (containsCredential(contents.toString('latin1')) || containsCredential(local)) fail('Possible credential in build output.');
        files.push({ path: local, sha256: hash(contents), bytes: stat.size, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, ino: stat.ino });
      }
    }
  }
  walk(start); return files;
}

function prepareEditorReport(root, options) {
  if (options.reportFormat === undefined && options.report === undefined) return null;
  validateReportFormat(options.reportFormat, options.kind);
  const source = options.report || 'stdout';
  if (options.reportFormat === 'build-files') {
    if (!supportedBuildDirectory(source)) fail('Build report must identify a supported generated output directory.');
    return { format: options.reportFormat, source, before: buildFiles(root, source, { missing: true }) };
  }
  if (source !== 'stdout' && !REPORT_ROOTS.some(prefix => source.startsWith(`${prefix}/`)) && !source.startsWith('.asef/editor/reports/')) fail('Write tool reports under test-results/, playwright-report/, coverage/ or .asef/editor/reports/.');
  return { format: options.reportFormat, source, before: source === 'stdout' ? null : fingerprint(safeReportPath(root, source, { missing: true })) };
}
function collectEditorReport(root, prepared, { kind, stdout, startedAt }) {
  let raw;
  if (prepared.format === 'build-files') {
    const files = buildFiles(root, prepared.source);
    const before = new Map(prepared.before.map(file => [file.path, file]));
    const earliest = Date.parse(startedAt) - 1000;
    // Copying an output can preserve its source timestamp, notably on Windows.
    // Observe a new or changed output identity instead of requiring every build
    // tool to update mtime. Removing files alone cannot establish fresh output.
    const produced = files.some(file => {
      const prior = before.get(file.path);
      if (!prior || file.sha256 !== prior.sha256 || file.bytes !== prior.bytes || file.ino !== prior.ino) return true;
      return file.mtimeMs !== prior.mtimeMs && file.mtimeMs >= earliest ||
        file.ctimeMs !== prior.ctimeMs && file.ctimeMs >= earliest;
    });
    if (!produced) fail('Build command produced no fresh output files.');
    raw = JSON.stringify({ schemaVersion: 1, outputDirectory: prepared.source,
      files: files.map(({ path, sha256, bytes }) => ({ path, sha256, bytes })) });
  } else if (prepared.source === 'stdout') raw = stdout;
  else {
    const filename = safeReportPath(root, prepared.source);
    const after = fingerprint(filename);
    if (JSON.stringify(after) === JSON.stringify(prepared.before) || after.mtimeMs < Date.parse(startedAt) - 1000) fail('Report was not freshly produced by this command.');
    raw = fs.readFileSync(filename, 'utf8');
  }
  if (containsCredential(raw)) fail('Tool report contains sensitive values.');
  const summary = parseEditorReport(prepared.format, kind, raw);
  validateReportTimes(prepared.format, raw, startedAt, new Date().toISOString());
  return { raw, summary };
}
function validateReportTimes(format, raw, startedAt, finishedAt) {
  if (!['junit-xml', 'django-runtime-json', 'playwright-json', 'axe-json', 'bandit-json', 'pytest-json', 'postgres-journey-json'].includes(format)) return;
  if (typeof raw !== 'string' || Buffer.byteLength(raw) > MAX_REPORT_BYTES) fail('Timestamp report exceeds its input bound.');
  const value = format === 'junit-xml' ? require('./junit').parseJUnit(raw) : JSON.parse(raw); const times = [];
  if (format === 'junit-xml') times.push(...value.timestamps);
  else if (format === 'django-runtime-json') times.push(value.generated_at);
  else if (format === 'pytest-json') times.push(new Date(value.created * 1000).toISOString());
  else if (format === 'bandit-json' || format === 'postgres-journey-json') times.push(value.generated_at);
  else if (format === 'axe-json') times.push(...(Array.isArray(value) ? value : [value]).map(report => report.timestamp));
  else {
    times.push(value.stats.startTime);
    const pending = array(value.suites, 'Playwright timestamp suites').map(suite => ({ suite, depth: 0 })); let visited = 0;
    while (pending.length) {
      const { suite, depth } = pending.pop();
      if (depth > 24 || ++visited > MAX_CASES) fail('Playwright timestamp suite traversal exceeds its bound.');
      for (const spec of suite.specs) for (const item of spec.tests) for (const result of item.results) times.push(result.startTime);
      if (suite.suites) pending.push(...array(suite.suites, 'Playwright timestamp suites').map(child => ({ suite: child, depth: depth + 1 })));
    }
  }
  const begin = Date.parse(startedAt) - 1000, end = Date.parse(finishedAt) + 1000;
  if (times.some(time => !Number.isFinite(Date.parse(time)) || Date.parse(time) < begin || Date.parse(time) > end)) fail('Tool execution timestamp falls outside this observed command.');
}
function buildOutputsCurrent(root, raw) {
  const manifest = JSON.parse(raw);
  if (!supportedBuildDirectory(manifest.outputDirectory)) return false;
  const current = buildFiles(root, manifest.outputDirectory).map(({ path, sha256, bytes }) => ({ path, sha256, bytes }));
  return JSON.stringify(current) === JSON.stringify(manifest.files);
}

module.exports = { MAX_REPORT_BYTES, FORMATS, parseEditorReport, validateReportFormat, prepareEditorReport,
  collectEditorReport, buildOutputsCurrent, safeReportPath, validateReportTimes };
