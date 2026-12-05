/**
 * Deployment Rollback & Snapshot Manager
 * Persists deployment records validated against deployment_record_schema.json
 * and cleanly stops/rolls back containers or processes on failed smoke probes.
 */

const fs = require('fs');
const path = require('path');
const { executeInSandbox } = require('../../cli/execution-sandbox');
const { SchemaValidator } = require('../../cli/schema-validator');

class RollbackManager {
  constructor(projectDir = process.cwd(), options = {}) {
    this.projectDir = path.resolve(projectDir);
    this.recordsFile = path.join(this.projectDir, '.asef', 'deployments.json');
    this.schemaValidator = options.schemaValidator || new SchemaValidator();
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
    const existing = this.loadRecords();
    existing.push(record);
    fs.mkdirSync(path.dirname(this.recordsFile), { recursive: true });
    const tmp = `${this.recordsFile}.tmp.${process.pid}.${Date.now()}`;
    fs.writeFileSync(tmp, JSON.stringify(existing, null, 2), 'utf8');
    fs.renameSync(tmp, this.recordsFile);
    return record;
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
