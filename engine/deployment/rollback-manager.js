/**
 * Deployment Rollback & Snapshot Manager
 * Persists deployment records validated against deployment_record_schema.json,
 * stores runnable healthy application snapshots for rollback restoration,
 * and tears down failed containers or processes cleanly.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { executeInSandbox } = require('../../cli/execution-sandbox');
const { SchemaValidator } = require('../../cli/schema-validator');
const { JsonFilePersistenceAdapter } = require('../persistence/persistence-adapter');

const SNAPSHOT_SKIP_DIRS = new Set(['.git', 'node_modules', '.asef', '__pycache__', '.venv', '.data']);
const ROLLBACK_MANIFEST_FILE = 'rollback_manifest.json';

class RollbackManager {
  constructor(projectDir = process.cwd(), options = {}) {
    this.projectDir = path.resolve(projectDir);
    this.recordsFile = path.join(this.projectDir, '.asef', 'deployments.json');
    this.snapshotsDir = path.join(this.projectDir, '.asef', 'snapshots');
    this.schemaValidator = options.schemaValidator || new SchemaValidator();
    this.adapter = options.adapter || new JsonFilePersistenceAdapter(this.projectDir);
  }

  loadRecords() {
    if (!fs.existsSync(this.recordsFile)) return [];
    try {
      return JSON.parse(fs.readFileSync(this.recordsFile, 'utf8'));
    } catch (e) {
      return [];
    }
  }

  recordDeployment(record) {
    const validation = this.schemaValidator.validate(record, 'deployment_record_schema.json');
    if (!validation.valid) {
      throw new Error(`[RollbackManager] Invalid deployment record: ${validation.errors.join('; ')}`);
    }
    return this.adapter.withLock(() => {
      const existing = this.loadRecords();
      existing.push(record);
      this.adapter.writeJsonAtomic(this.recordsFile, existing);
      return record;
    });
  }

  /**
   * Shared directory-tree copy helper skipping volatile runtime directories
   */
  _copySnapshotTree(srcDir, targetDir, skipNames = SNAPSHOT_SKIP_DIRS) {
    for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
      if (skipNames.has(entry.name)) continue;
      const srcFull = path.join(srcDir, entry.name);
      const dstFull = path.join(targetDir, entry.name);
      if (entry.isDirectory()) {
        fs.mkdirSync(dstFull, { recursive: true });
        this._copySnapshotTree(srcFull, dstFull, skipNames);
      } else if (entry.isFile()) {
        fs.copyFileSync(srcFull, dstFull);
      }
    }
  }

  _collectManifestMetadata(rootDir, extra = {}) {
    const schemaFiles = {};
    const configHashes = {};
    const envContractKeys = [];
    const configNames = new Set(['package.json', 'requirements.txt', 'dockerfile', 'docker-compose.yml', 'pyproject.toml']);

    const walk = (dir) => {
      if (!fs.existsSync(dir)) return;
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (SNAPSHOT_SKIP_DIRS.has(entry.name) || entry.name === ROLLBACK_MANIFEST_FILE) continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
          continue;
        }
        if (!entry.isFile()) continue;
        const rel = path.relative(rootDir, full).replace(/\\/g, '/');
        const lower = rel.toLowerCase();
        const buf = fs.readFileSync(full);
        const hash = crypto.createHash('sha256').update(buf).digest('hex');

        if (lower.endsWith('.sql') || lower.includes('migration') || lower.includes('alembic')) {
          schemaFiles[rel] = hash;
        }
        if (configNames.has(path.basename(lower))) {
          configHashes[rel] = hash;
        }
        if (path.basename(lower) === '.env.example' || path.basename(lower) === '.env.template') {
          for (const line of buf.toString('utf8').split(/\r?\n/)) {
            const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=/);
            if (m && !envContractKeys.includes(m[1])) envContractKeys.push(m[1]);
          }
        }
      }
    };
    walk(rootDir);

    return {
      capturedAt: new Date().toISOString(),
      sourceTreeHash: extra.sourceTreeHash || null,
      imageDigest: extra.imageDigest || null,
      imageTag: extra.imageTag || null,
      immutableTag: extra.immutableTag || null,
      schemaFiles,
      configHashes,
      envContractKeys: envContractKeys.sort()
    };
  }

  _removeExtraFilesNotInSnapshot(activeDir, snapDir) {
    if (!fs.existsSync(activeDir)) return;
    for (const entry of fs.readdirSync(activeDir, { withFileTypes: true })) {
      if (SNAPSHOT_SKIP_DIRS.has(entry.name)) continue;
      const activeFull = path.join(activeDir, entry.name);
      const snapFull = path.join(snapDir, entry.name);
      if (!fs.existsSync(snapFull)) {
        fs.rmSync(activeFull, { recursive: true, force: true });
      } else if (entry.isDirectory()) {
        this._removeExtraFilesNotInSnapshot(activeFull, snapFull);
      }
    }
  }

  /**
   * Checks schema & environment-contract compatibility between a prior healthy snapshot
   * and the current failing deployment before/during rollback.
   */
  checkRollbackCompatibility(deploymentId) {
    const snapDir = this.getHealthySnapshotDir(deploymentId);
    if (!snapDir) {
      return { checked: false, schemaCompatible: true, envContractCompatible: true, compatibilityWarnings: ['No snapshot directory available'] };
    }
    const manifestPath = path.join(snapDir, ROLLBACK_MANIFEST_FILE);
    if (!fs.existsSync(manifestPath)) {
      return { checked: false, schemaCompatible: true, envContractCompatible: true, compatibilityWarnings: [] };
    }
    const prevManifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    const curManifest = this._collectManifestMetadata(this.projectDir);

    const schemaChanges = [];
    const allSchemaKeys = new Set([...Object.keys(prevManifest.schemaFiles || {}), ...Object.keys(curManifest.schemaFiles || {})]);
    for (const k of allSchemaKeys) {
      if ((prevManifest.schemaFiles || {})[k] !== (curManifest.schemaFiles || {})[k]) {
        schemaChanges.push(k);
      }
    }

    const prevEnv = new Set(prevManifest.envContractKeys || []);
    const curEnv = new Set(curManifest.envContractKeys || []);
    const envDiffs = [];
    for (const k of curEnv) { if (!prevEnv.has(k)) envDiffs.push(`+${k}`); }
    for (const k of prevEnv) { if (!curEnv.has(k)) envDiffs.push(`-${k}`); }

    const configChanges = [];
    const allConfigKeys = new Set([...Object.keys(prevManifest.configHashes || {}), ...Object.keys(curManifest.configHashes || {})]);
    for (const k of allConfigKeys) {
      if ((prevManifest.configHashes || {})[k] !== (curManifest.configHashes || {})[k]) {
        configChanges.push(k);
      }
    }

    const warnings = [];
    if (schemaChanges.length > 0) {
      warnings.push(`Database schema/migration files modified between releases (${schemaChanges.join(', ')}); verify DB downgrade/backward compatibility.`);
    }
    if (envDiffs.length > 0) {
      warnings.push(`Environment contract keys changed between releases (${envDiffs.join(', ')}).`);
    }
    if (configChanges.length > 0) {
      warnings.push(`Configuration manifests changed between releases (${configChanges.join(', ')}).`);
    }

    let rollbackScope = 'application-only-data-unverified';
    if (schemaChanges.length > 0) {
      rollbackScope = 'BLOCKED_SCHEMA_INCOMPATIBLE';
    } else if (configChanges.length === 0 && envDiffs.length === 0) {
      rollbackScope = 'application-and-config';
    }

    return {
      checked: true,
      schemaCompatible: schemaChanges.length === 0,
      envContractCompatible: envDiffs.length === 0,
      configCompatible: configChanges.length === 0,
      rollbackScope,
      schemaChanges,
      envDiffs,
      configChanges,
      compatibilityWarnings: warnings
    };
  }

  /**
   * Captures a runnable snapshot and release compatibility manifest for future verified rollback
   */
  saveHealthySnapshot(deploymentId, meta = {}) {
    const destDir = path.join(this.snapshotsDir, deploymentId);
    fs.rmSync(destDir, { recursive: true, force: true });
    fs.mkdirSync(destDir, { recursive: true });
    this._copySnapshotTree(this.projectDir, destDir);
    const manifest = {
      deploymentId,
      ...this._collectManifestMetadata(this.projectDir, meta)
    };
    fs.writeFileSync(path.join(destDir, ROLLBACK_MANIFEST_FILE), JSON.stringify(manifest, null, 2), 'utf8');
    return destDir;
  }

  /**
   * Restores a captured healthy snapshot and cleans up un-snapshotted files added in a failed release
   */
  restoreHealthySnapshot(deploymentId) {
    const snapDir = this.getHealthySnapshotDir(deploymentId);
    if (!snapDir) return false;
    this._removeExtraFilesNotInSnapshot(this.projectDir, snapDir);
    const skipWithManifest = new Set([...SNAPSHOT_SKIP_DIRS, ROLLBACK_MANIFEST_FILE]);
    this._copySnapshotTree(snapDir, this.projectDir, skipWithManifest);
    return true;
  }

  getHealthySnapshotDir(deploymentId) {
    if (!deploymentId) return null;
    const candidate = path.join(this.snapshotsDir, deploymentId);
    return fs.existsSync(candidate) ? candidate : null;
  }

  async teardownContainer(containerName) {
    if (!containerName) return;
    try {
      await executeInSandbox(`docker stop ${containerName}`, { projectDir: this.projectDir, timeoutMs: 10000 });
      await executeInSandbox(`docker rm ${containerName}`, { projectDir: this.projectDir, timeoutMs: 10000 });
    } catch (e) {
      // Ignore cleanup errors
    }
  }

  getLastHealthyDeployment({ target, projectId } = {}) {
    return this.loadRecords().findLast(record => record.status === 'HEALTHY' &&
      (!target || record.target === target) && (!projectId || record.project_id === projectId)) || null;
  }
}

module.exports = {
  RollbackManager
};
