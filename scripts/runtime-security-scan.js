// Shared repository gate. This is pattern analysis, not a comprehensive security audit.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { scanContent } = require('../cli/skillspector-scanner');

const SCAN_ROOTS = Object.freeze(['skills', 'engine', 'benchmarks', 'bin', 'cli', 'operations',
  'scripts', 'resources', 'agents', 'anti_hallucination', 'contracts', '.github']);
const EXCEPTIONS_PATH = 'scripts/security-scan-exceptions.json';
const EXTENSIONS = new Set(['.md', '.json', '.js', '.cjs', '.mjs', '.ts', '.jsx', '.tsx',
  '.py', '.sh', '.yaml', '.yml', '.ps1', '.service', '.timer', '.toml']);
const OMIT_DIRECTORIES = new Set(['node_modules', '.git', '.venv', '__pycache__']);
const REVIEWED_POSITIONS = new Set(['SEC-001:17', 'SEC-005:48', 'SEC-005:49']);
const hash = value => crypto.createHash('sha256').update(value).digest('hex');
const normalized = bytes => bytes.toString('utf8').replace(/\r\n/g, '\n');

function readRegular(filename, maxBytes = 16 * 1024 * 1024) {
  const stat = fs.lstatSync(filename);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) throw new Error('Input must be a regular file without links.');
  if (stat.size > maxBytes) throw new Error('Input exceeds the bounded scan size.');
  return fs.readFileSync(filename);
}

function exceptionManifest(root, errors) {
  try {
    const manifest = JSON.parse(readRegular(path.join(root, EXCEPTIONS_PATH), 32 * 1024));
    if (manifest.schemaVersion !== 1 || manifest.digestEncoding !== 'utf8-lf' ||
        Object.keys(manifest).some(key => !['schemaVersion', 'digestEncoding', 'exceptions'].includes(key)) ||
        !Array.isArray(manifest.exceptions) || manifest.exceptions.length !== REVIEWED_POSITIONS.size) {
      throw new Error('Invalid exception manifest.');
    }
    const seen = new Set();
    for (const entry of manifest.exceptions) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry) ||
          Object.keys(entry).some(key => !['filename', 'ruleId', 'lineNumber', 'lineSha256', 'fileSha256', 'reason'].includes(key)) ||
          entry.filename !== 'cli/skillspector-scanner.js' || !Number.isInteger(entry.lineNumber) ||
          !REVIEWED_POSITIONS.has(`${entry.ruleId}:${entry.lineNumber}`) ||
          !/^[a-f0-9]{64}$/.test(entry.lineSha256 || '') || !/^[a-f0-9]{64}$/.test(entry.fileSha256 || '') ||
          typeof entry.reason !== 'string' || !entry.reason.trim() || entry.reason.length > 512) {
        throw new Error('Exception is outside the reviewed detector-definition scope.');
      }
      const id = `${entry.ruleId}:${entry.lineNumber}`;
      if (seen.has(id)) throw new Error('Duplicate security scan exception.');
      seen.add(id);
    }
    return manifest.exceptions;
  } catch (error) {
    errors.push(`Security exception policy: ${error.message}`);
    return [];
  }
}

function scanRuntimeSecurity(repositoryRoot = path.resolve(__dirname, '..')) {
  const root = path.resolve(repositoryRoot);
  const errors = [];
  const files = new Map();
  const rawFindings = [];
  let totalBytes = 0;
  function walk(relative) {
    const filename = path.join(root, ...relative.split('/'));
    try {
      const stat = fs.lstatSync(filename);
      if (stat.isSymbolicLink()) throw new Error('Linked scan inputs are not permitted.');
      if (stat.isDirectory()) {
        for (const name of fs.readdirSync(filename).sort()) {
          if (!OMIT_DIRECTORIES.has(name)) walk(`${relative}/${name}`);
        }
      } else if (stat.isFile()) {
        if (!EXTENSIONS.has(path.extname(relative).toLowerCase()) && path.basename(relative) !== 'Dockerfile') return;
        if (files.size >= 20000 || (totalBytes += stat.size) > 128 * 1024 * 1024) throw new Error('Repository scan exceeds its bounded input size.');
        const content = normalized(readRegular(filename));
        files.set(relative, content);
        rawFindings.push(...scanContent(content, relative).findings);
      } else throw new Error('Unsupported scan input type.');
    } catch (error) { errors.push(`${relative}: ${error.message}`); }
  }
  for (const relative of SCAN_ROOTS) {
    try {
      const stat = fs.lstatSync(path.join(root, relative));
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Required scope must be a directory without links.');
      walk(relative);
    } catch (error) { errors.push(`${relative}: ${error.message}`); }
  }
  const acceptedFindings = [];
  const accepted = new Set();
  for (const exception of exceptionManifest(root, errors)) {
    const content = files.get(exception.filename);
    const line = content?.split('\n')[exception.lineNumber - 1];
    if (content === undefined || line === undefined || hash(content) !== exception.fileSha256 || hash(line) !== exception.lineSha256) {
      errors.push(`Stale security exception digest: ${exception.filename}:${exception.lineNumber} ${exception.ruleId}`);
      continue;
    }
    const matches = rawFindings.filter(finding => finding.filename === exception.filename &&
      finding.ruleId === exception.ruleId && finding.lineNumber === exception.lineNumber);
    if (matches.length !== 1) {
      errors.push(`Unused or ambiguous security exception: ${exception.filename}:${exception.lineNumber} ${exception.ruleId}`);
      continue;
    }
    accepted.add(matches[0]);
    acceptedFindings.push({ ...matches[0], reason: exception.reason });
  }
  const findings = rawFindings.filter(finding => !accepted.has(finding));
  const summary = { critical: 0, high: 0, medium: 0, totalFindings: findings.length, reviewedExceptions: acceptedFindings.length };
  for (const finding of findings) summary[finding.severity.toLowerCase()]++;
  return { passed: errors.length === 0 && summary.critical === 0 && summary.high === 0,
    scope: [...SCAN_ROOTS], scannedFiles: files.size, summary, findings, acceptedFindings, errors };
}

function printSecurityScan(report, logger = console) {
  logger.log(`Runtime security scan: ${report.scannedFiles} files; ${report.summary.critical} critical, ${report.summary.high} high, ${report.summary.medium} medium; ${report.acceptedFindings.length} reviewed detector-definition matches.`);
  for (const error of report.errors) logger.error(`[security] ${error}`);
  // Do not echo source snippets, which could contain the secret being detected.
  for (const finding of report.findings) logger.error(`[security] ${finding.severity} ${finding.ruleId} ${finding.filename}:${finding.lineNumber}`);
}

if (require.main === module) {
  const report = scanRuntimeSecurity();
  printSecurityScan(report);
  if (!report.passed) process.exitCode = 1;
}

module.exports = { SCAN_ROOTS, EXCEPTIONS_PATH, scanRuntimeSecurity, printSecurityScan };
