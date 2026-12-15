/**
 * Immutable Evidence Registry (Anti-Hallucination Core)
 * Binds all test execution, security scan, and code review evidence to a cryptographic
 * source-code tree hash and Git commit. Automatically invalidates test claims when source
 * files mutate, and prevents mock output from satisfying production gates.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execSync } = require('child_process');

const EVIDENCE_FILE = path.join('.asef', 'evidence-registry.json');
const CONTROLLER_KEY_FILE = path.join('.asef', '.controller-evidence.key');

function _ensureControllerKey(projectDir = process.cwd()) {
  const envKey = process.env.ASEF_EVIDENCE_HMAC_KEY;
  if (envKey) return envKey;
  const keyPath = path.join(path.resolve(projectDir), CONTROLLER_KEY_FILE);
  if (fs.existsSync(keyPath)) {
    const existing = fs.readFileSync(keyPath, 'utf8').trim();
    if (existing) return existing;
  }
  fs.mkdirSync(path.dirname(keyPath), { recursive: true });
  const generated = crypto.randomBytes(32).toString('hex');
  fs.writeFileSync(keyPath, generated, { encoding: 'utf8', mode: 0o600 });
  return generated;
}

function _loadControllerKey(projectDir = process.cwd()) {
  if (process.env.ASEF_EVIDENCE_HMAC_KEY) return process.env.ASEF_EVIDENCE_HMAC_KEY;
  const keyPath = path.join(path.resolve(projectDir), CONTROLLER_KEY_FILE);
  if (!fs.existsSync(keyPath)) return null;
  const val = fs.readFileSync(keyPath, 'utf8').trim();
  return val || null;
}

function canonicalJson(value) {
  return JSON.stringify(value, (_key, item) => {
    if (!item || Array.isArray(item) || typeof item !== 'object') return item;
    return Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]]));
  });
}

function authenticateEnvelope(record, key) {
  const { authorityHmac, ...envelope } = record;
  return crypto.createHmac('sha256', key).update(canonicalJson(envelope)).digest('hex');
}

function verifyEnvelope(record, key) {
  if (!key || record?.authorityVersion !== 2 || !/^[a-f0-9]{64}$/.test(record.authorityHmac || '')) return false;
  return crypto.timingSafeEqual(
    Buffer.from(record.authorityHmac, 'hex'), Buffer.from(authenticateEnvelope(record, key), 'hex')
  );
}

// Controller-generated reports are views; release input evidence must not depend on them.
const CONTROLLER_REPORTS = new Set(['ACTIVE_PIPELINE.md', '05_verification_report.md', '07_release_manifest.md']);

const IGNORED_DIRS = new Set([
  '.git',
  '.asef',
  '.data',
  '__pycache__',
  '.pytest_cache',
  '.venv',
  'node_modules',
  'coverage',
  '.cache'
]);

/**
 * Computes deterministic SHA-256 tree hash of all project source code files
 */
function getBuildInputManifest(projectDir = process.cwd(), { bounded = false } = {}) {
  const root = path.resolve(projectDir);
  const fileHashes = [];
  let bytes = 0, count = 0;

  function walk(dir, depth = 0) {
    if (bounded && depth > 32) throw new Error('Isolated build inputs exceed the maximum directory depth.');
    if (!fs.existsSync(dir)) return;
    const entries = fs.readdirSync(dir, { withFileTypes: true });

    entries.sort((a, b) => (a.name < b.name ? -1 : Number(a.name > b.name)));

    for (const entry of entries) {
      if (IGNORED_DIRS.has(entry.name) || (dir === root && CONTROLLER_REPORTS.has(entry.name))) continue;

      const fullPath = path.join(dir, entry.name);
      const relPath = path.relative(root, fullPath).split(path.sep).join('/');
      if (bounded && ++count > 20000) throw new Error('Isolated build inputs exceed the maximum entry count.');
      if (entry.isDirectory()) {
        walk(fullPath, depth + 1);
      } else if (entry.isFile()) {
        const stat = fs.lstatSync(fullPath);
        if (bounded) {
          bytes += stat.size;
          if (!stat.isFile() || stat.nlink !== 1 || stat.size > 64 * 1024 * 1024 || bytes > 256 * 1024 * 1024) {
            throw new Error('Isolated build inputs must be bounded, unlinked files.');
          }
        }
        const hash = crypto.createHash('sha256').update(fs.readFileSync(fullPath)).digest('hex');
        const executable = Boolean(stat.mode & 0o100);
        fileHashes.push([relPath, 'file', executable, hash]);
      } else if (entry.isSymbolicLink()) {
        fileHashes.push([relPath, 'symlink', fs.readlinkSync(fullPath)]);
      } else {
        throw new Error(`Unsupported build input type: "${relPath}"`);
      }
    }
  }

  walk(root);

  return fileHashes;
}

function computeSourceTreeHash(projectDir = process.cwd(), options = {}) {
  return crypto.createHash('sha256').update(JSON.stringify(getBuildInputManifest(projectDir, options))).digest('hex');
}

/**
 * Retrieves the current Git HEAD commit hash if repository is present
 */
function getGitCommitHash(projectDir = process.cwd()) {
  try {
    const gitDir = path.join(projectDir, '.git');
    if (!fs.existsSync(gitDir)) return null;

    const commit = execSync('git rev-parse HEAD', {
      cwd: projectDir,
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
      timeout: 5000
    }).trim();
    return commit || null;
  } catch (e) {
    return null;
  }
}

/**
 * Captures the current execution environment fingerprint
 */
function getEnvironmentFingerprint() {
  return {
    nodeVersion: process.version,
    platform: process.platform,
    arch: process.arch,
    pid: process.pid
  };
}

/**
 * Loads the evidence registry for the project
 */
function loadRegistry(projectDir = process.cwd()) {
  const filePath = path.join(projectDir, EVIDENCE_FILE);
  if (!fs.existsSync(filePath)) {
    return {
      version: '1.0.0',
      lastUpdated: new Date().toISOString(),
      records: []
    };
  }

  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    return JSON.parse(raw);
  } catch (e) {
    return {
      version: '1.0.0',
      lastUpdated: new Date().toISOString(),
      records: []
    };
  }
}

/**
 * Saves evidence registry safely to disk
 */
function saveRegistry(registry, projectDir = process.cwd()) {
  const filePath = path.join(projectDir, EVIDENCE_FILE);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  registry.lastUpdated = new Date().toISOString();
  fs.writeFileSync(filePath, JSON.stringify(registry, null, 2), 'utf8');
}

/**
 * Records a verified evidence record into the registry
 */
function recordEvidence(projectDir, evidenceInput) {
  const registry = loadRegistry(projectDir);
  const currentSourceHash = computeSourceTreeHash(projectDir);
  const currentCommit = getGitCommitHash(projectDir);
  const rawReport = evidenceInput.rawReport || (evidenceInput.details && (evidenceInput.details.rawReport || evidenceInput.details.stdoutSnippet)) || '';
  const rawReportDigest = (evidenceInput.details && evidenceInput.details.rawReportDigest) ||
    crypto.createHash('sha256').update(String(rawReport)).digest('hex');
  const details = {
    ...(evidenceInput.details || {}),
    runnerIdentity: (evidenceInput.details && evidenceInput.details.runnerIdentity) || evidenceInput.runnerIdentity || (evidenceInput.provenance && evidenceInput.provenance.backend) || 'asef-controller',
    rawReportDigest,
    attemptId: (evidenceInput.details && evidenceInput.details.attemptId) || evidenceInput.attemptId || crypto.randomUUID(),
    artifactDigest: (evidenceInput.details && evidenceInput.details.artifactDigest) || evidenceInput.artifactDigest || currentSourceHash,
    requirementCoverage: (evidenceInput.details && evidenceInput.details.requirementCoverage) || evidenceInput.requirementCoverage || []
  };

  const evidenceRecord = {
    id: `EVI-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    type: evidenceInput.type || 'TEST_EXECUTION', // TEST_EXECUTION | SECURITY_SCAN | INDEPENDENT_REVIEW | DEPLOYMENT_CHECK
    timestamp: new Date().toISOString(),
    sourceCommit: currentCommit,
    sourceHash: currentSourceHash,
    sourceTreeHash: currentSourceHash,
    artifactDigest: details.artifactDigest,
    isMock: Boolean(evidenceInput.isMock),
    command: evidenceInput.command || 'none',
    exitCode: evidenceInput.exitCode !== undefined ? evidenceInput.exitCode : 0,
    passed: Boolean(evidenceInput.passed),
    durationMs: evidenceInput.durationMs || 0,
    environmentFingerprint: getEnvironmentFingerprint(),
    details,
    reviewer: evidenceInput.reviewer || null,
    summary: evidenceInput.summary || '',
    provenance: evidenceInput.provenance || {
      agent: evidenceInput.reviewer || 'test_lead',
      backend: evidenceInput.backend || 'native',
      gitCommit: currentCommit,
      loadedSkills: []
    },
    data: evidenceInput.data || details
  };

  const controllerKey = _ensureControllerKey(projectDir);
  evidenceRecord.authorityVersion = 2;
  evidenceRecord.authorityHmac = authenticateEnvelope(evidenceRecord, controllerKey);

  registry.records.push(evidenceRecord);
  saveRegistry(registry, projectDir);
  return evidenceRecord;
}

/**
 * Retrieves valid and fresh evidence for a specified type
 * Automatically invalidates evidence if source code tree hash has changed.
 */
function getValidEvidence(projectDir, evidenceType, options = {}) {
  const registry = loadRegistry(projectDir);
  const currentSourceHash = computeSourceTreeHash(projectDir);

  const matching = registry.records
    .map((record, index) => ({ record, index }))
    .filter(({ record }) => record.type === evidenceType)
    .sort((a, b) => new Date(b.record.timestamp).getTime() - new Date(a.record.timestamp).getTime() || b.index - a.index)
    .map(({ record }) => record);

  if (matching.length === 0) {
    return {
      hasEvidence: false,
      valid: false,
      reason: `No evidence found in registry for type: "${evidenceType}"`
    };
  }

  const latest = matching[0];

  // 1. Controller Cryptographic Signature Invariant (Zero Unauthenticated Forgeries)
  const key = options.hmacKey || _loadControllerKey(projectDir);
  if (!verifyEnvelope(latest, key)) {
    return {
      hasEvidence: true,
      valid: false,
      tampered: true,
      record: latest,
      reason: 'Evidence Authentication Violation: record tampered or forged (HMAC mismatch)'
    };
  }

  // 2. Source Hash Freshness Invariant (Zero Stale Claims)
  if (latest.sourceHash !== currentSourceHash) {
    return {
      hasEvidence: true,
      valid: false,
      stale: true,
      record: latest,
      reason: `Evidence Stale Violation: Source code was modified since test execution (Recorded: ${latest.sourceHash.slice(0, 8)}, Current: ${currentSourceHash.slice(0, 8)})`
    };
  }

  // 2. Mock Mode Quarantine Invariant
  if (latest.isMock) {
    return {
      hasEvidence: true,
      valid: false,
      isMock: true,
      record: latest,
      reason: 'Mock Mode Violation: Mock-generated test output cannot satisfy production release verification'
    };
  }

  // 3. Exit Code Invariant
  if (!latest.passed || latest.exitCode !== 0) {
    return {
      hasEvidence: true,
      valid: false,
      failed: true,
      record: latest,
      reason: `Execution Failed: Command exited with non-zero code ${latest.exitCode}`
    };
  }

  return {
    hasEvidence: true,
    valid: true,
    record: latest
  };
}

module.exports = {
  EVIDENCE_FILE,
  canonicalJson,
  authenticateEnvelope,
  verifyEnvelope,
  computeSourceTreeHash,
  getBuildInputManifest,
  getGitCommitHash,
  getEnvironmentFingerprint,
  loadRegistry,
  saveRegistry,
  recordEvidence,
  getValidEvidence
};
