/**
 * Deployment Rollback & Snapshot Manager
 * Persists deployment records validated against deployment_record_schema.json,
 * stores runnable healthy application snapshots for rollback restoration,
 * and tears down failed containers or processes cleanly.
 */

const fs = require('fs');
const path = require('path');
const { executeInSandbox } = require('../../cli/execution-sandbox');
const { SchemaValidator } = require('../../cli/schema-validator');
const { JsonFilePersistenceAdapter } = require('../persistence/persistence-adapter');

const SNAPSHOT_SKIP_DIRS = new Set(['.git', 'node_modules', '.asef', '__pycache__', '.venv', '.data']);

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
  _copySnapshotTree(srcDir, targetDir) {
    for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
      if (SNAPSHOT_SKIP_DIRS.has(entry.name)) continue;
      const srcFull = path.join(srcDir, entry.name);
      const dstFull = path.join(targetDir, entry.name);
      if (entry.isDirectory()) {
        fs.mkdirSync(dstFull, { recursive: true });
        this._copySnapshotTree(srcFull, dstFull);
      } else if (entry.isFile()) {
        fs.copyFileSync(srcFull, dstFull);
      }
    }
  }

  /**
   * Captures a runnable snapshot of the current healthy application for future verified rollback
   */
  saveHealthySnapshot(deploymentId) {
    const destDir = path.join(this.snapshotsDir, deploymentId);
    fs.rmSync(destDir, { recursive: true, force: true });
    fs.mkdirSync(destDir, { recursive: true });
    this._copySnapshotTree(this.projectDir, destDir);
    return destDir;
  }

  /**
   * Restores a captured healthy snapshot back into the active project workspace
   */
  restoreHealthySnapshot(deploymentId) {
    const snapDir = this.getHealthySnapshotDir(deploymentId);
    if (!snapDir) return false;
    this._copySnapshotTree(snapDir, this.projectDir);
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

  getLastHealthyDeployment() {
    const records = this.loadRecords();
    return records.filter(r => r.status === 'HEALTHY').pop() || null;
  }
}

module.exports = {
  RollbackManager
};
