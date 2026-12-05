/**
 * Pluggable Durable Persistence Layer & Atomic File Locking
 * Provides:
 * - FileLock: cross-process exclusive O_EXCL locks with stale-lock recovery
 * - atomicWriteFileSync / atomicWriteJsonSync: fsync-flushed write + rename
 * - PersistenceAdapter (base interface)
 * - JsonFilePersistenceAdapter (zero-dependency durable local backend)
 * - PostgresPersistenceAdapter (multi-worker ACID transaction adapter)
 */

const fs = require('fs');
const path = require('path');

const WAIT_BUF = new Int32Array(new SharedArrayBuffer(4));
const PROCESS_LOCK_DEPTHS = new Map();

function sleepSync(ms) {
  if (ms <= 0) return;
  Atomics.wait(WAIT_BUF, 0, 0, ms);
}

class FileLock {
  constructor(lockFilePath, options = {}) {
    this.lockFilePath = path.resolve(lockFilePath);
    this.staleMs = options.staleMs || 15000;
    this.timeoutMs = options.timeoutMs || 5000;
  }

  acquire() {
    const curDepth = PROCESS_LOCK_DEPTHS.get(this.lockFilePath) || 0;
    if (curDepth > 0) {
      PROCESS_LOCK_DEPTHS.set(this.lockFilePath, curDepth + 1);
      return true;
    }

    fs.mkdirSync(path.dirname(this.lockFilePath), { recursive: true });
    const deadline = Date.now() + this.timeoutMs;
    let attempt = 0;

    while (true) {
      try {
        const fd = fs.openSync(this.lockFilePath, 'wx');
        try {
          const meta = JSON.stringify({ pid: process.pid, acquiredAt: Date.now() });
          fs.writeSync(fd, meta, 0, 'utf8');
        } finally {
          fs.closeSync(fd);
        }
        PROCESS_LOCK_DEPTHS.set(this.lockFilePath, 1);
        return true;
      } catch (err) {
        if (err.code !== 'EEXIST') {
          throw err;
        }

        // Reclaim stale lock if previous holder crashed
        try {
          const stat = fs.statSync(this.lockFilePath);
          let acquiredAt = stat.mtimeMs;
          try {
            const parsed = JSON.parse(fs.readFileSync(this.lockFilePath, 'utf8'));
            if (parsed && typeof parsed.acquiredAt === 'number') {
              acquiredAt = parsed.acquiredAt;
            }
          } catch (e) { /* incomplete lock metadata */ }

          if ((Date.now() - acquiredAt) > this.staleMs) {
            fs.rmSync(this.lockFilePath, { force: true });
            continue;
          }
        } catch (statErr) {
          if (statErr.code === 'ENOENT') continue;
        }

        if (Date.now() >= deadline) {
          throw new Error(`[FileLock] Timed out waiting for lock "${this.lockFilePath}" after ${this.timeoutMs}ms`);
        }

        const delay = Math.min(50, 2 * Math.pow(1.4, attempt++)) + Math.floor(Math.random() * 5);
        sleepSync(delay);
      }
    }
  }

  release() {
    const curDepth = PROCESS_LOCK_DEPTHS.get(this.lockFilePath) || 0;
    if (curDepth > 1) {
      PROCESS_LOCK_DEPTHS.set(this.lockFilePath, curDepth - 1);
      return;
    }
    PROCESS_LOCK_DEPTHS.delete(this.lockFilePath);
    try {
      fs.rmSync(this.lockFilePath, { force: true });
    } catch (e) {
      // Best-effort unlock
    }
  }

  withLock(fn) {
    this.acquire();
    try {
      return fn();
    } finally {
      this.release();
    }
  }
}

function atomicWriteFileSync(targetPath, content) {
  const resolved = path.resolve(targetPath);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  const tmp = `${resolved}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}`;
  const fd = fs.openSync(tmp, 'w');
  try {
    fs.writeSync(fd, content, 0, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, resolved);
}

function appendLineDurableSync(targetPath, line) {
  const resolved = path.resolve(targetPath);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  const fd = fs.openSync(resolved, 'a');
  try {
    fs.writeSync(fd, line + '\n', null, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

class PersistenceAdapter {
  constructor(projectDir = process.cwd()) {
    this.projectDir = path.resolve(projectDir);
    this.kind = 'base';
  }

  withLock(fn) {
    return fn();
  }
}

class JsonFilePersistenceAdapter extends PersistenceAdapter {
  constructor(projectDir = process.cwd(), options = {}) {
    super(projectDir);
    this.kind = 'json-file';
    this.stateDir = path.join(this.projectDir, '.asef');
    this.lock = new FileLock(path.join(this.stateDir, options.lockFilename || 'state.lock'), options);
    this.eventsFile = path.join(this.stateDir, options.eventsFilename || 'events.jsonl');
    this.stateFile = path.join(this.stateDir, options.stateFilename || 'pipeline-state.json');
    this.tasksFile = path.join(this.stateDir, options.tasksFilename || 'tasks.json');
  }

  withLock(fn) {
    return this.lock.withLock(fn);
  }

  /**
   * Reads JSONL event records strictly:
   * - Allows an incomplete trailing line caused by mid-write crash (records salvageable warning).
   * - Throws immediately on mid-stream corruption so silent log loss cannot occur.
   */
  readEventsStrict(filePath = this.eventsFile) {
    if (!fs.existsSync(filePath)) {
      return { events: [], truncatedTrailingLine: false };
    }
    const raw = fs.readFileSync(filePath, 'utf8');
    const lines = raw.split(/\r?\n/);
    // Remove purely empty trailing newline segments after the last real line
    while (lines.length > 0 && lines[lines.length - 1].trim() === '') {
      lines.pop();
    }

    const events = [];
    let truncatedTrailingLine = false;

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (!line.trim()) {
        throw new Error(`[EventStore Corruption] Unexpected blank line at event line ${i + 1}`);
      }
      try {
        events.push(JSON.parse(line));
      } catch (err) {
        const isFinalLine = i === lines.length - 1;
        if (isFinalLine) {
          // Tolerate torn incomplete trailing line from abrupt process crash
          truncatedTrailingLine = true;
        } else {
          throw new Error(`[EventStore Corruption] Corrupt event record mid-stream at line ${i + 1}: ${err.message}`);
        }
      }
    }

    return { events, truncatedTrailingLine };
  }

  appendEventRecord(record, filePath = this.eventsFile) {
    appendLineDurableSync(filePath, JSON.stringify(record));
    return record;
  }

  writeJsonAtomic(filePath, data) {
    atomicWriteFileSync(filePath, JSON.stringify(data, null, 2));
  }

  readJsonSafe(filePath, fallback = null) {
    if (!fs.existsSync(filePath)) return fallback;
    const raw = fs.readFileSync(filePath, 'utf8');
    return JSON.parse(raw);
  }
}

/**
 * Multi-worker PostgreSQL Persistence Adapter
 * Accepts any pg-compatible Pool/Client (`pool.query(sql, params)`) for distributed ACID locking.
 */
class PostgresPersistenceAdapter extends PersistenceAdapter {
  constructor(projectDir = process.cwd(), options = {}) {
    super(projectDir);
    this.kind = 'postgresql';
    this.pool = options.pool || null;
    this.connectionString = options.connectionString || process.env.DATABASE_URL || null;
  }

  async ensureSchema() {
    if (!this.pool) throw new Error('[PostgresPersistenceAdapter] Missing pg pool client');
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS asef_events (
        project_id TEXT NOT NULL,
        sequence INTEGER NOT NULL,
        event_id TEXT PRIMARY KEY,
        type TEXT NOT NULL,
        pipeline_state TEXT NOT NULL,
        stage_index INTEGER,
        task_id TEXT,
        actor TEXT NOT NULL,
        idempotency_key TEXT,
        prev_hash TEXT,
        event_hash TEXT NOT NULL,
        hmac_signature TEXT,
        payload JSONB NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (project_id, sequence),
        UNIQUE (project_id, idempotency_key)
      );
      CREATE TABLE IF NOT EXISTS asef_task_leases (
        project_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        owner TEXT,
        fence_token INTEGER NOT NULL DEFAULT 0,
        expires_at BIGINT,
        status TEXT NOT NULL,
        PRIMARY KEY (project_id, task_id)
      );
    `);
  }

  async claimLeaseTransactional(projectId, taskId, workerId, ttlMs = 300000) {
    if (!this.pool) throw new Error('[PostgresPersistenceAdapter] Missing pg pool client');
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const res = await client.query(
        'SELECT owner, fence_token, expires_at FROM asef_task_leases WHERE project_id = $1 AND task_id = $2 FOR UPDATE',
        [projectId, taskId]
      );
      const now = Date.now();
      const row = res.rows[0];
      if (row && row.owner && row.owner !== workerId && Number(row.expires_at) > now) {
        await client.query('ROLLBACK');
        return { acquired: false, reason: `Task "${taskId}" leased by "${row.owner}"` };
      }
      const nextToken = (row ? Number(row.fence_token) : 0) + 1;
      const expiresAt = now + ttlMs;
      await client.query(
        `INSERT INTO asef_task_leases (project_id, task_id, owner, fence_token, expires_at, status)
         VALUES ($1, $2, $3, $4, $5, 'RUNNING')
         ON CONFLICT (project_id, task_id)
         DO UPDATE SET owner = EXCLUDED.owner, fence_token = EXCLUDED.fence_token, expires_at = EXCLUDED.expires_at, status = 'RUNNING'`,
        [projectId, taskId, workerId, nextToken, expiresAt]
      );
      await client.query('COMMIT');
      return { acquired: true, fenceToken: nextToken, lease: { owner: workerId, fenceToken: nextToken, expiresAtMs: expiresAt } };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }
}

module.exports = {
  FileLock,
  PersistenceAdapter,
  JsonFilePersistenceAdapter,
  PostgresPersistenceAdapter,
  atomicWriteFileSync,
  appendLineDurableSync
};
