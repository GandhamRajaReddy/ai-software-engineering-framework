/**
 * Durable Task Repository
 * Persists task definitions, execution state, worker leases (with TTL recovery),
 * idempotency keys, and pre-write file SHA-256 baselines for conflict prevention.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

class TaskRepository {
  constructor(projectDir = process.cwd(), options = {}) {
    this.projectDir = path.resolve(projectDir);
    this.stateDir = path.join(this.projectDir, '.asef');
    this.tasksFile = path.join(this.stateDir, options.filename || 'tasks.json');
    this.defaultLeaseTtlMs = options.defaultLeaseTtlMs || 300000; // 5 minutes
  }

  ensureDir() {
    if (!fs.existsSync(this.stateDir)) {
      fs.mkdirSync(this.stateDir, { recursive: true });
    }
  }

  loadAll() {
    if (!fs.existsSync(this.tasksFile)) {
      return { updatedAt: new Date().toISOString(), tasks: {} };
    }
    try {
      return JSON.parse(fs.readFileSync(this.tasksFile, 'utf8'));
    } catch (e) {
      return { updatedAt: new Date().toISOString(), tasks: {} };
    }
  }

  saveAll(store) {
    this.ensureDir();
    store.updatedAt = new Date().toISOString();
    const tmp = `${this.tasksFile}.tmp.${process.pid}.${Date.now()}`;
    fs.writeFileSync(tmp, JSON.stringify(store, null, 2), 'utf8');
    fs.renameSync(tmp, this.tasksFile);
    return store;
  }

  upsertTask(taskRecord) {
    const store = this.loadAll();
    const existing = store.tasks[taskRecord.id] || {};
    const merged = {
      ...existing,
      ...taskRecord,
      updatedAt: new Date().toISOString()
    };
    // Strip unserializable functions
    delete merged.execute;
    delete merged.verify;
    store.tasks[taskRecord.id] = merged;
    this.saveAll(store);
    return merged;
  }

  getTask(taskId) {
    const store = this.loadAll();
    return store.tasks[taskId] || null;
  }

  /**
   * Checks if task already succeeded under the exact idempotency key
   */
  isIdempotentCompleted(taskId, idempotencyKey) {
    if (!idempotencyKey) return false;
    const task = this.getTask(taskId);
    return Boolean(task && task.status === 'COMPLETED' && task.idempotencyKey === idempotencyKey);
  }

  /**
   * Transactionally claims a task lease for a specific worker
   */
  claimLease(taskId, workerId, leaseTtlMs = this.defaultLeaseTtlMs) {
    const store = this.loadAll();
    const task = store.tasks[taskId] || { id: taskId, status: 'READY' };
    const now = Date.now();

    if (task.lease && task.lease.owner !== workerId && task.lease.expiresAtMs > now) {
      return {
        acquired: false,
        reason: `Task "${taskId}" currently leased by worker "${task.lease.owner}" until ${new Date(task.lease.expiresAtMs).toISOString()}`
      };
    }

    task.lease = {
      owner: workerId,
      acquiredAt: new Date(now).toISOString(),
      expiresAtMs: now + leaseTtlMs,
      expiresAt: new Date(now + leaseTtlMs).toISOString()
    };
    task.updatedAt = new Date(now).toISOString();
    store.tasks[taskId] = task;
    this.saveAll(store);

    return { acquired: true, lease: task.lease };
  }

  /**
   * Releases an active lease upon task settlement
   */
  releaseLease(taskId, workerId = null) {
    const store = this.loadAll();
    const task = store.tasks[taskId];
    if (!task) return;
    if (workerId && task.lease && task.lease.owner !== workerId) {
      return;
    }
    task.lease = null;
    task.updatedAt = new Date().toISOString();
    store.tasks[taskId] = task;
    this.saveAll(store);
  }

  /**
   * Reclaims abandoned tasks whose worker leases expired
   */
  reclaimExpiredLeases() {
    const store = this.loadAll();
    const now = Date.now();
    const reclaimed = [];

    for (const [id, task] of Object.entries(store.tasks)) {
      if (task.lease && task.lease.expiresAtMs <= now) {
        const formerOwner = task.lease.owner;
        task.lease = null;
        if (task.status === 'RUNNING' || task.status === 'VERIFYING') {
          task.status = 'READY';
        }
        task.updatedAt = new Date(now).toISOString();
        reclaimed.push({ taskId: id, formerOwner });
      }
    }

    if (reclaimed.length > 0) {
      this.saveAll(store);
    }

    return reclaimed;
  }

  /**
   * Captures SHA-256 hashes of target files prior to worker execution for optimistic concurrency
   */
  captureFileBaselines(targetFiles = []) {
    const baselines = {};
    for (const rel of targetFiles) {
      const fullPath = path.resolve(this.projectDir, rel);
      if (fs.existsSync(fullPath) && fs.statSync(fullPath).isFile()) {
        const content = fs.readFileSync(fullPath);
        baselines[rel] = crypto.createHash('sha256').update(content).digest('hex');
      } else {
        baselines[rel] = null; // File did not exist before execution
      }
    }
    return baselines;
  }

  /**
   * Detects external or parallel modifications against captured file baselines
   */
  detectFileConflicts(baselines = {}) {
    const conflicts = [];
    for (const [rel, expectedHash] of Object.entries(baselines)) {
      const fullPath = path.resolve(this.projectDir, rel);
      const exists = fs.existsSync(fullPath) && fs.statSync(fullPath).isFile();
      const actualHash = exists
        ? crypto.createHash('sha256').update(fs.readFileSync(fullPath)).digest('hex')
        : null;

      if (actualHash !== expectedHash) {
        conflicts.push({
          file: rel,
          expectedHash,
          actualHash
        });
      }
    }
    return {
      hasConflicts: conflicts.length > 0,
      conflicts
    };
  }
}

module.exports = {
  TaskRepository
};
