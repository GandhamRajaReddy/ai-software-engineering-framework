/**
 * Durable Task Repository
 * Persists task definitions, execution state, locked atomic worker leases with
 * monotonic fencing tokens, TTL recovery, and SHA-256 file baselines.
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { validatePathContainment } = require('../../cli/artifact-integrity-manager');
const { JsonFilePersistenceAdapter } = require('./persistence-adapter');

function _isPidAlive(pid) {
  if (!pid || !Number.isInteger(Number(pid))) return false;
  try {
    process.kill(Number(pid), 0);
    return true;
  } catch (e) {
    return e && e.code === 'EPERM';
  }
}

class TaskRepository {
  constructor(projectDir = process.cwd(), options = {}) {
    this.projectDir = path.resolve(projectDir);
    this.stateDir = path.join(this.projectDir, '.asef');
    this.tasksFilename = options.filename || 'tasks.json';
    this.tasksFile = path.join(this.stateDir, this.tasksFilename);
    this.defaultLeaseTtlMs = options.defaultLeaseTtlMs || 300000; // 5 minutes
    this.adapter = options.adapter || new JsonFilePersistenceAdapter(this.projectDir, {
      tasksFilename: this.tasksFilename
    });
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
    const store = JSON.parse(fs.readFileSync(this.tasksFile, 'utf8'));
    if (!store?.tasks || Array.isArray(store.tasks) || typeof store.tasks !== 'object') {
      throw new Error('Task state is malformed.');
    }
    return store;
  }

  saveAll(store) {
    this.ensureDir();
    store.updatedAt = new Date().toISOString();
    this.adapter.writeJsonAtomic(this.tasksFile, store);
    return store;
  }

  upsertTask(taskRecord) {
    return this.adapter.withLock(() => {
      const store = this.loadAll();
      const existing = store.tasks[taskRecord.id] || {};
      const merged = {
        ...existing,
        ...taskRecord,
        updatedAt: new Date().toISOString()
      };
      delete merged.execute;
      delete merged.verify;
      store.tasks[taskRecord.id] = merged;
      this.saveAll(store);
      return merged;
    });
  }

  /**
   * Atomically updates task state only if the caller still holds the valid lease & fencing token
   */
  upsertTaskWithFence(taskRecord, { workerId, fenceToken } = {}) {
    return this.adapter.withLock(() => {
      const store = this.loadAll();
      const existing = store.tasks[taskRecord.id];
      if (workerId && fenceToken !== undefined && fenceToken !== null) {
        const leaseCheck = this._checkLeaseObject(taskRecord.id, existing, workerId, fenceToken);
        if (!leaseCheck.valid) {
          throw new Error(`[Fencing Violation] ${leaseCheck.reason}`);
        }
      }

      const merged = {
        ...(existing || {}),
        ...taskRecord,
        updatedAt: new Date().toISOString()
      };
      delete merged.execute;
      delete merged.verify;
      store.tasks[taskRecord.id] = merged;
      this.saveAll(store);
      return merged;
    });
  }

  getTask(taskId) {
    const store = this.loadAll();
    return store.tasks[taskId] || null;
  }

  isIdempotentCompleted(taskId, idempotencyKey) {
    if (!idempotencyKey) return false;
    const task = this.getTask(taskId);
    return Boolean(task && task.status === 'COMPLETED' && task.idempotencyKey === idempotencyKey);
  }

  _checkLeaseObject(taskId, task, workerId, fenceToken) {
    if (!task || !task.lease) {
      return { valid: false, reason: `No active lease for task "${taskId}" (worker "${workerId}" rejected)` };
    }
    if (task.lease.owner !== workerId) {
      return {
        valid: false,
        reason: `Task "${taskId}" lease owned by "${task.lease.owner}", not "${workerId}"`
      };
    }
    if (fenceToken !== undefined && fenceToken !== null && task.lease.fenceToken !== fenceToken) {
      return {
        valid: false,
        reason: `Stale fenceToken ${fenceToken} for task "${taskId}" (current token is ${task.lease.fenceToken})`
      };
    }
    if (task.lease.expiresAtMs <= Date.now()) {
      return {
        valid: false,
        reason: `Worker "${workerId}" lease on task "${taskId}" expired at ${new Date(task.lease.expiresAtMs).toISOString()}`
      };
    }
    return { valid: true, lease: task.lease };
  }

  /**
   * Verifies that a worker still holds a valid non-expired lease with matching fencing token
   */
  verifyLease(taskId, workerId, fenceToken) {
    return this.adapter.withLock(() => {
      const store = this.loadAll();
      return this._checkLeaseObject(taskId, store.tasks[taskId], workerId, fenceToken);
    });
  }

  /**
   * Atomically claims a task lease with a monotonically increasing fencing token
   */
  claimLease(taskId, workerId, leaseTtlMs = this.defaultLeaseTtlMs) {
    return this.adapter.withLock(() => {
      const store = this.loadAll();
      const task = store.tasks[taskId] || { id: taskId, status: 'READY', fenceToken: 0 };
      const now = Date.now();

      if (task.lease && task.lease.owner !== workerId && task.lease.expiresAtMs > now) {
        return {
          acquired: false,
          reason: `Task "${taskId}" currently leased by worker "${task.lease.owner}" until ${new Date(task.lease.expiresAtMs).toISOString()}`
        };
      }

      const nextFenceToken = (typeof task.fenceToken === 'number' ? task.fenceToken : 0) + 1;
      task.fenceToken = nextFenceToken;
      task.lease = {
        owner: workerId,
        ownerPid: process.pid,
        ownerHost: os.hostname(),
        fenceToken: nextFenceToken,
        acquiredAt: new Date(now).toISOString(),
        expiresAtMs: now + leaseTtlMs,
        expiresAt: new Date(now + leaseTtlMs).toISOString()
      };
      task.updatedAt = new Date(now).toISOString();
      store.tasks[taskId] = task;
      this.saveAll(store);

      return { acquired: true, fenceToken: nextFenceToken, lease: task.lease };
    });
  }

  /**
   * Releases an active lease upon task settlement (enforces owner & fenceToken when provided)
   */
  releaseLease(taskId, workerId = null, fenceToken = null) {
    return this.adapter.withLock(() => {
      const store = this.loadAll();
      const task = store.tasks[taskId];
      if (!task || !task.lease) return false;
      if (workerId && task.lease.owner !== workerId) {
        return false;
      }
      if (fenceToken !== null && fenceToken !== undefined && task.lease.fenceToken !== fenceToken) {
        return false;
      }
      task.lease = null;
      task.updatedAt = new Date().toISOString();
      store.tasks[taskId] = task;
      this.saveAll(store);
      return true;
    });
  }

  /**
   * Reclaims abandoned tasks whose worker leases expired
   */
  reclaimExpiredLeases() {
    return this.adapter.withLock(() => {
      const store = this.loadAll();
      const now = Date.now();
      const reclaimed = [];

      for (const [id, task] of Object.entries(store.tasks)) {
        if (task.lease && task.lease.expiresAtMs <= now) {
          const formerOwner = task.lease.owner;
          const staleToken = task.lease.fenceToken;
          task.lease = null;
          if (task.status === 'RUNNING' || task.status === 'VERIFYING') {
            task.status = 'READY';
          }
          task.updatedAt = new Date(now).toISOString();
          reclaimed.push({ taskId: id, formerOwner, staleToken });
        }
      }

      if (reclaimed.length > 0) {
        this.saveAll(store);
      }

      return reclaimed;
    });
  }

  /**
   * Reclaims abandoned tasks whose worker leases expired OR whose owning local OS process crashed
   */
  reclaimAbandonedLeases() {
    return this.adapter.withLock(() => {
      const store = this.loadAll();
      const now = Date.now();
      const localHost = os.hostname();
      const reclaimed = [];

      for (const [id, task] of Object.entries(store.tasks)) {
        if (!task.lease) continue;
        const expired = task.lease.expiresAtMs <= now;
        const deadLocalOwner = Boolean(
          task.lease.ownerHost === localHost &&
          task.lease.ownerPid &&
          Number(task.lease.ownerPid) !== process.pid &&
          !_isPidAlive(task.lease.ownerPid)
        );
        if (expired || deadLocalOwner) {
          const formerOwner = task.lease.owner;
          const staleToken = task.lease.fenceToken;
          task.lease = null;
          if (task.status === 'RUNNING' || task.status === 'VERIFYING') {
            task.status = 'READY';
          }
          task.updatedAt = new Date(now).toISOString();
          reclaimed.push({ taskId: id, formerOwner, staleToken, reason: expired ? 'expired' : 'dead-owner-pid' });
        }
      }

      if (reclaimed.length > 0) {
        this.saveAll(store);
      }

      return reclaimed;
    });
  }

  captureFileBaselines(targetFiles = []) {
    const baselines = Object.create(null);
    for (const rel of targetFiles) {
      const fullPath = validatePathContainment(rel, this.projectDir).absolutePath;
      if (fs.existsSync(fullPath) && fs.statSync(fullPath).isFile()) {
        const content = fs.readFileSync(fullPath);
        baselines[rel] = crypto.createHash('sha256').update(content).digest('hex');
      } else {
        baselines[rel] = null;
      }
    }
    return baselines;
  }

  detectFileConflicts(baselines = {}) {
    const conflicts = [];
    for (const [rel, expectedHash] of Object.entries(baselines)) {
      const fullPath = validatePathContainment(rel, this.projectDir).absolutePath;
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
    return conflicts;
  }
}

module.exports = {
  TaskRepository
};
