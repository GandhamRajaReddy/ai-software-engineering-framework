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

  static fromDatabaseUrl(connectionString = process.env.DATABASE_URL, projectDir = process.cwd()) {
    if (!connectionString) {
      throw new Error('[PostgresPersistenceAdapter] DATABASE_URL is required to connect to PostgreSQL');
    }
    let pg;
    try {
      pg = require('pg');
    } catch (e) {
      throw new Error('[PostgresPersistenceAdapter] Optional peer module "pg" is not installed; inject an existing pg Pool/Client or install "pg".');
    }
    const pool = new pg.Pool({ connectionString });
    return new PostgresPersistenceAdapter(projectDir, { pool, connectionString });
  }

  async ensureSchema() {
    if (!this.pool) throw new Error('[PostgresPersistenceAdapter] Missing pg pool client');
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS asef_pipelines (
        project_id TEXT PRIMARY KEY,
        lifecycle_state TEXT NOT NULL,
        current_stage_index INTEGER NOT NULL DEFAULT 0,
        state_json JSONB NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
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
        task_json JSONB,
        PRIMARY KEY (project_id, task_id)
      );
    `);
  }

  async savePipelineStateTransactional(projectId, state) {
    if (!this.pool) throw new Error('[PostgresPersistenceAdapter] Missing pg pool client');
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT project_id FROM asef_pipelines WHERE project_id = $1 FOR UPDATE', [projectId]);
      await client.query(
        `INSERT INTO asef_pipelines (project_id, lifecycle_state, current_stage_index, state_json, updated_at)
         VALUES ($1, $2, $3, $4, NOW())
         ON CONFLICT (project_id)
         DO UPDATE SET lifecycle_state = EXCLUDED.lifecycle_state, current_stage_index = EXCLUDED.current_stage_index, state_json = EXCLUDED.state_json, updated_at = NOW()`,
        [projectId, state.lifecycleState, state.currentStageIndex || 0, JSON.stringify(state)]
      );
      await client.query('COMMIT');
      return state;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async loadPipelineState(projectId) {
    if (!this.pool) throw new Error('[PostgresPersistenceAdapter] Missing pg pool client');
    const res = await this.pool.query('SELECT state_json FROM asef_pipelines WHERE project_id = $1', [projectId]);
    if (!res.rows || res.rows.length === 0) return null;
    const raw = res.rows[0].state_json;
    return typeof raw === 'string' ? JSON.parse(raw) : raw;
  }

  async appendEventTransactional(projectId, eventInput = {}) {
    if (!this.pool) throw new Error('[PostgresPersistenceAdapter] Missing pg pool client');
    const crypto = require('crypto');
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      if (eventInput.idempotencyKey) {
        const dup = await client.query(
          'SELECT event_id, sequence, prev_hash, event_hash, type, pipeline_state, stage_index, task_id, actor, idempotency_key, hmac_signature, payload FROM asef_events WHERE project_id = $1 AND idempotency_key = $2',
          [projectId, eventInput.idempotencyKey]
        );
        if (dup.rows && dup.rows.length > 0) {
          await client.query('COMMIT');
          return { duplicate: true, event: dup.rows[0] };
        }
      }

      const lastRes = await client.query(
        'SELECT sequence, event_hash FROM asef_events WHERE project_id = $1 ORDER BY sequence DESC LIMIT 1 FOR UPDATE',
        [projectId]
      );
      const last = lastRes.rows && lastRes.rows[0] ? lastRes.rows[0] : null;
      const sequence = last ? Number(last.sequence) + 1 : 0;
      const prevHash = last ? last.event_hash : null;
      const timestamp = new Date().toISOString();
      const eventId = `EVT-${sequence}-${crypto.randomBytes(4).toString('hex')}`;
      const bodyForHash = {
        event_id: eventId,
        sequence,
        timestamp,
        type: eventInput.type,
        pipeline_state: eventInput.pipelineState || 'CREATED',
        stage_index: eventInput.stageIndex !== undefined ? eventInput.stageIndex : null,
        task_id: eventInput.taskId || null,
        actor: eventInput.actor || 'orchestrator',
        idempotency_key: eventInput.idempotencyKey || null,
        prev_hash: prevHash,
        payload: eventInput.payload || {}
      };
      const eventHash = crypto.createHash('sha256').update(JSON.stringify(bodyForHash)).digest('hex');
      const hmacSig = eventInput.hmacKey
        ? crypto.createHmac('sha256', eventInput.hmacKey).update(eventHash).digest('hex')
        : null;

      await client.query(
        `INSERT INTO asef_events (project_id, sequence, event_id, type, pipeline_state, stage_index, task_id, actor, idempotency_key, prev_hash, event_hash, hmac_signature, payload)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
        [
          projectId, sequence, eventId, bodyForHash.type, bodyForHash.pipeline_state,
          bodyForHash.stage_index, bodyForHash.task_id, bodyForHash.actor,
          bodyForHash.idempotency_key, prevHash, eventHash, hmacSig,
          JSON.stringify(bodyForHash.payload)
        ]
      );
      await client.query('COMMIT');
      return { duplicate: false, event: { ...bodyForHash, event_hash: eventHash, hmac_signature: hmacSig } };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async readEvents(projectId) {
    if (!this.pool) throw new Error('[PostgresPersistenceAdapter] Missing pg pool client');
    const res = await this.pool.query(
      'SELECT event_id, sequence, type, pipeline_state, stage_index, task_id, actor, idempotency_key, prev_hash, event_hash, hmac_signature, payload, created_at FROM asef_events WHERE project_id = $1 ORDER BY sequence ASC',
      [projectId]
    );
    return (res.rows || []).map(r => ({
      ...r,
      payload: typeof r.payload === 'string' ? JSON.parse(r.payload) : r.payload
    }));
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

  async upsertTaskWithFenceTransactional(projectId, taskRecord, { workerId, fenceToken } = {}) {
    if (!this.pool) throw new Error('[PostgresPersistenceAdapter] Missing pg pool client');
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const res = await client.query(
        'SELECT owner, fence_token, expires_at, status, task_json FROM asef_task_leases WHERE project_id = $1 AND task_id = $2 FOR UPDATE',
        [projectId, taskRecord.id]
      );
      const row = res.rows && res.rows[0] ? res.rows[0] : null;
      if (workerId && fenceToken !== undefined && fenceToken !== null) {
        if (!row || !row.owner) {
          throw new Error(`[Fencing Violation] No active lease for task "${taskRecord.id}"`);
        }
        if (row.owner !== workerId) {
          throw new Error(`[Fencing Violation] Task "${taskRecord.id}" lease owned by "${row.owner}", not "${workerId}"`);
        }
        if (Number(row.fence_token) !== Number(fenceToken)) {
          throw new Error(`[Fencing Violation] Stale fenceToken ${fenceToken} for task "${taskRecord.id}" (current token is ${row.fence_token})`);
        }
        if (Number(row.expires_at) <= Date.now()) {
          throw new Error(`[Fencing Violation] Worker "${workerId}" lease expired for task "${taskRecord.id}"`);
        }
      }

      const prevJson = row && row.task_json
        ? (typeof row.task_json === 'string' ? JSON.parse(row.task_json) : row.task_json)
        : {};
      const merged = { ...prevJson, ...taskRecord, updatedAt: new Date().toISOString() };
      const nextStatus = merged.status || (row ? row.status : 'READY');

      await client.query(
        `INSERT INTO asef_task_leases (project_id, task_id, owner, fence_token, expires_at, status, task_json)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (project_id, task_id)
         DO UPDATE SET status = EXCLUDED.status, task_json = EXCLUDED.task_json`,
        [
          projectId,
          taskRecord.id,
          row ? row.owner : (workerId || null),
          row ? Number(row.fence_token) : (fenceToken || 0),
          row ? row.expires_at : null,
          nextStatus,
          JSON.stringify(merged)
        ]
      );
      await client.query('COMMIT');
      return merged;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async reclaimExpiredLeasesTransactional(projectId) {
    if (!this.pool) throw new Error('[PostgresPersistenceAdapter] Missing pg pool client');
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const now = Date.now();
      const res = await client.query(
        `UPDATE asef_task_leases
         SET owner = NULL,
             status = CASE WHEN status IN ('RUNNING', 'VERIFYING') THEN 'READY' ELSE status END
         WHERE project_id = $1 AND owner IS NOT NULL AND expires_at <= $2
         RETURNING task_id, fence_token`,
        [projectId, now]
      );
      await client.query('COMMIT');
      return res.rows || [];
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
