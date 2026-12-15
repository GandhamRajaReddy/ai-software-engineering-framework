/**
 * Pluggable Durable Persistence Layer & Atomic File Locking
 * Provides:
 * - FileLock: cross-process exclusive atomic-link locks with dead-owner recovery
 * - atomicWriteFileSync / atomicWriteJsonSync: fsync-flushed write + rename
 * - PersistenceAdapter (base interface)
 * - JsonFilePersistenceAdapter (zero-dependency durable local backend)
 * - PostgresPersistenceAdapter (multi-worker ACID transaction adapter)
 */

const fs = require('fs');
const path = require('path');
const { randomUUID, createHash } = require('node:crypto');

const WAIT_BUF = new Int32Array(new SharedArrayBuffer(4));
const PROCESS_LOCK_DEPTHS = new Map();

function sleepSync(ms) {
  if (ms <= 0) return;
  Atomics.wait(WAIT_BUF, 0, 0, ms);
}

function publishLockOwner(filename, owner) {
  // Publish complete metadata without a window in which an empty owner record
  // could be mistaken for an abandoned lock. link is exclusive at the target.
  const temp = `${filename}.tmp.${owner.token}`;
  try {
    fs.writeFileSync(temp, JSON.stringify(owner), { flag: 'wx', mode: 0o600 });
    fs.linkSync(temp, filename);
  } finally { fs.rmSync(temp, { force: true }); }
}

function readLockOwner(filename) {
  const fd = fs.openSync(filename, 'r');
  try {
    const stat = fs.fstatSync(fd);
    const raw = fs.readFileSync(fd, 'utf8');
    let owner;
    try { owner = JSON.parse(raw); } catch { /* fail closed below */ }
    if (!Number.isSafeInteger(owner?.pid) || owner.pid <= 0) {
      throw new Error(`[FileLock] Invalid owner metadata in "${filename}"; explicit recovery is required.`);
    }
    return { owner, identity: createHash('sha256').update(`${stat.dev}:${stat.ino}:${raw}`).digest('hex') };
  } finally { fs.closeSync(fd); }
}

function lockOwnerIsAlive(pid) {
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code !== 'ESRCH'; }
}

class FileLock {
  constructor(lockFilePath, options = {}) {
    this.lockFilePath = path.resolve(lockFilePath);
    this.staleMs = options.staleMs || 15000;
    this.timeoutMs = options.timeoutMs || 5000;
  }

  acquire() {
    const held = PROCESS_LOCK_DEPTHS.get(this.lockFilePath);
    if (held) {
      let current;
      try { current = readLockOwner(this.lockFilePath).owner; } catch { /* reject below */ }
      if (current?.pid !== process.pid || current?.token !== held.token) {
        throw new Error(`[FileLock] Ownership changed for "${this.lockFilePath}"; reentrant acquisition is fenced.`);
      }
      held.depth++;
      return true;
    }

    fs.mkdirSync(path.dirname(this.lockFilePath), { recursive: true });
    const deadline = Date.now() + this.timeoutMs;
    let attempt = 0;
    let unreadableLock = null;

    while (true) {
      try {
        const token = randomUUID();
        publishLockOwner(this.lockFilePath, { pid: process.pid, token, acquiredAt: Date.now() });
        PROCESS_LOCK_DEPTHS.set(this.lockFilePath, { depth: 1, token });
        return true;
      } catch (err) {
        if (err.code !== 'EEXIST') {
          throw err;
        }

        // Concurrent Windows owners may briefly deny reads while publishing
        // or unlinking the lock. Never infer stale ownership from a read error.
        let stale;
        try {
          stale = readLockOwner(this.lockFilePath);
          unreadableLock = null;
        } catch (error) {
          if (error.code === 'ENOENT') continue;
          if (error.code !== 'EPERM' && error.code !== 'EACCES') throw error;
          unreadableLock = error;
        }
        if (stale && !lockOwnerIsAlive(stale.owner.pid) && this._reclaimDeadOwner(stale)) continue;

        if (Date.now() >= deadline) {
          if (unreadableLock) {
            throw new Error(`[FileLock] Cannot inspect lock "${this.lockFilePath}" (${unreadableLock.code}); ownership unknown after ${this.timeoutMs}ms`, { cause: unreadableLock });
          }
          throw new Error(`[FileLock] Timed out waiting for lock "${this.lockFilePath}" after ${this.timeoutMs}ms`);
        }

        const delay = Math.min(50, 2 * Math.pow(1.4, attempt++)) + Math.floor(Math.random() * 5);
        sleepSync(delay);
      }
    }
  }

  _reclaimDeadOwner(stale) {
    // Every observer of this exact dead owner follows one gate lineage. A
    // crashed reaper gets an immutable successor gate, never a delete/recreate
    // race on its gate. Revalidate the main lock only after owning that lineage.
    let identity = stale.identity;
    const gates = [];
    let retired = false;
    try {
      for (let depth = 0; depth < 16; depth++) {
        const filename = `${this.lockFilePath}.reap-${identity}`;
        const owner = { pid: process.pid, token: randomUUID(), acquiredAt: Date.now() };
        try {
          publishLockOwner(filename, owner);
          gates.push({ filename, owner });
          let current;
          try { current = readLockOwner(this.lockFilePath); }
          catch (error) { if (error.code !== 'ENOENT') throw error; }
          if (!current || current.identity !== stale.identity) {
            retired = true;
            return false;
          }
          if (lockOwnerIsAlive(current.owner.pid)) return false;
          fs.unlinkSync(this.lockFilePath);
          retired = true;
          return true;
        } catch (error) {
          if (error.code !== 'EEXIST') throw error;
          let prior;
          try { prior = readLockOwner(filename); }
          catch (readError) { if (readError.code === 'ENOENT') continue; throw readError; }
          if (lockOwnerIsAlive(prior.owner.pid)) return false;
          gates.push({ filename, owner: prior.owner });
          identity = prior.identity;
        }
      }
      throw new Error('[FileLock] Repeated interrupted lock recovery requires explicit inspection.');
    } finally {
      // Retire gates only after this old main-lock identity no longer exists.
      // Late observers may create a new gate, but its identity check will fail.
      if (retired) for (const gate of gates.reverse()) {
        try {
          const current = readLockOwner(gate.filename).owner;
          if (current.token === gate.owner.token && current.pid === gate.owner.pid) fs.unlinkSync(gate.filename);
        } catch (error) { if (error.code !== 'ENOENT') throw error; }
      }
    }
  }

  release() {
    const held = PROCESS_LOCK_DEPTHS.get(this.lockFilePath);
    if (!held) return;
    if (held.depth > 1) {
      held.depth--;
      return;
    }
    PROCESS_LOCK_DEPTHS.delete(this.lockFilePath);
    try {
      const owner = JSON.parse(fs.readFileSync(this.lockFilePath, 'utf8'));
      if (owner.pid === process.pid && owner.token === held.token) fs.rmSync(this.lockFilePath, { force: true });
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
    const bytes = fs.readFileSync(filePath);
    const raw = bytes.toString('utf8');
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
        const isFinalLine = i === lines.length - 1 && !raw.endsWith('\n');
        if (isFinalLine) {
          // Tolerate torn incomplete trailing line from abrupt process crash
          truncatedTrailingLine = true;
        } else {
          throw new Error(`[EventStore Corruption] Corrupt event record mid-stream at line ${i + 1}: ${err.message}`);
        }
      }
    }

    return {
      events,
      truncatedTrailingLine,
      durableBytes: truncatedTrailingLine ? bytes.lastIndexOf(10) + 1 : bytes.length,
      needsDelimiter: !truncatedTrailingLine && events.length > 0 && !raw.endsWith('\n')
    };
  }

  appendEventRecord(record, filePath = this.eventsFile) {
    // Called while EventStore holds the writer lock.
    const boundary = this.readEventsStrict(filePath);
    if (boundary.truncatedTrailingLine) {
      const fd = fs.openSync(filePath, 'r+');
      try {
        fs.ftruncateSync(fd, boundary.durableBytes);
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
    }
    const prefix = boundary.needsDelimiter ? '\n' : '';
    appendLineDurableSync(filePath, prefix + JSON.stringify(record));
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
 * Implements the complete unified PersistenceAdapter contract (`withLock`, `readEventsStrict`,
 * `appendEventRecord`, `writeJsonAtomic`, `readJsonSafe`, `syncFromBackingStore`, `flush`)
 * plus direct ACID SQL row-locking primitives (`asef_pipelines`, `asef_events`, `asef_task_leases`).
 */
class PostgresPersistenceAdapter extends JsonFilePersistenceAdapter {
  constructor(projectDir = process.cwd(), options = {}) {
    super(projectDir, options);
    this.kind = 'postgresql';
    this.pool = options.pool || null;
    this.connectionString = options.connectionString || process.env.DATABASE_URL || null;
    this.projectId = options.projectId || path.basename(this.projectDir);
    this._schemaEnsured = false;
    this._writeQueue = Promise.resolve();
  }

  static fromDatabaseUrl(connectionString = process.env.DATABASE_URL, projectDir = process.cwd(), options = {}) {
    if (!connectionString) {
      throw new Error('[PostgresPersistenceAdapter] DATABASE_URL is required to connect to PostgreSQL');
    }
    let pg;
    try {
      pg = require('pg');
    } catch (e) {
      try {
        const shortenerPg = path.resolve(__dirname, '..', '..', 'examples', 'saas-url-shortener', 'node_modules', 'pg');
        pg = require(shortenerPg);
      } catch (e2) {
        throw new Error('[PostgresPersistenceAdapter] Optional peer module "pg" is not installed; inject an existing pg Pool/Client or install "pg".');
      }
    }
    const pool = new pg.Pool({ connectionString });
    return new PostgresPersistenceAdapter(projectDir, { ...options, pool, connectionString });
  }

  _enqueueSqlWrite(fn) {
    if (!this.pool) return;
    this._writeQueue = this._writeQueue.then(() => fn());
  }

  async flush() {
    await this._writeQueue;
  }

  appendEventRecord(record, filePath = this.eventsFile) {
    const out = super.appendEventRecord(record, filePath);
    if (this.pool && path.resolve(filePath) === path.resolve(this.eventsFile)) {
      const pid = (record.payload && record.payload.projectId) || this.projectId;
      this._enqueueSqlWrite(async () => {
        if (!this._schemaEnsured) await this.ensureSchema();
        await this.appendExactEventTransactional(pid, record);
      });
    }
    return out;
  }

  writeJsonAtomic(filePath, data) {
    super.writeJsonAtomic(filePath, data);
    if (!this.pool) return;
    const resolved = path.resolve(filePath);
    if (resolved === path.resolve(this.stateFile) && data && data.projectId) {
      this.projectId = data.projectId;
      this._enqueueSqlWrite(async () => {
        if (!this._schemaEnsured) await this.ensureSchema();
        await this.savePipelineStateTransactional(data.projectId, data);
      });
    } else if (resolved === path.resolve(this.tasksFile) && data && data.tasks) {
      this._enqueueSqlWrite(async () => {
        if (!this._schemaEnsured) await this.ensureSchema();
        for (const t of Object.values(data.tasks)) {
          if (!t || !t.id) continue;
          await this.syncTaskSnapshotTransactional(this.projectId, t);
        }
      });
    }
  }

  async syncFromBackingStore(projectId = this.projectId) {
    if (projectId) this.projectId = projectId;
    if (!this.pool) return null;
    if (!this._schemaEnsured) await this.ensureSchema();
    const state = await this.loadPipelineState(projectId);
    const events = await this.readEvents(projectId);
    if (events.length > 0) {
      fs.mkdirSync(path.dirname(this.eventsFile), { recursive: true });
      const lines = events.map(e => JSON.stringify(e)).join('\n') + '\n';
      atomicWriteFileSync(this.eventsFile, lines);
    }
    if (state) {
      super.writeJsonAtomic(this.stateFile, state);
    }
    return { state, events };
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
      ALTER TABLE asef_events ADD COLUMN IF NOT EXISTS event_record TEXT;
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
    this._schemaEnsured = true;
  }

  async _acquireProjectTxLock(client, projectId) {
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [String(projectId)]);
  }

  async savePipelineStateTransactional(projectId, state) {
    if (!this.pool) throw new Error('[PostgresPersistenceAdapter] Missing pg pool client');
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await this._acquireProjectTxLock(client, `pipeline:${projectId}`);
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

  /**
   * Atomically appends an authoritative event AND projects pipeline state in ONE PostgreSQL transaction
   */
  async appendEventAndSaveStateTransactional(projectId, eventInput, nextState) {
    if (!this.pool) throw new Error('[PostgresPersistenceAdapter] Missing pg pool client');
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await this._acquireProjectTxLock(client, `event:${projectId}`);
      const evRes = await this._insertEventInClient(client, projectId, eventInput);
      if (nextState) {
        await client.query(
          `INSERT INTO asef_pipelines (project_id, lifecycle_state, current_stage_index, state_json, updated_at)
           VALUES ($1, $2, $3, $4, NOW())
           ON CONFLICT (project_id)
           DO UPDATE SET lifecycle_state = EXCLUDED.lifecycle_state, current_stage_index = EXCLUDED.current_stage_index, state_json = EXCLUDED.state_json, updated_at = NOW()`,
          [projectId, nextState.lifecycleState, nextState.currentStageIndex || 0, JSON.stringify(nextState)]
        );
      }
      await client.query('COMMIT');
      return evRes;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async appendExactEventTransactional(projectId, record) {
    if (!this.pool) throw new Error('[PostgresPersistenceAdapter] Missing pg pool client');
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await this._acquireProjectTxLock(client, `event:${projectId}`);
      await client.query(
        `INSERT INTO asef_events (project_id, sequence, event_id, type, pipeline_state, stage_index, task_id, actor, idempotency_key, prev_hash, event_hash, hmac_signature, payload, event_record, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
         ON CONFLICT (event_id) DO NOTHING`,
        [
          projectId, record.sequence, record.event_id, record.type, record.pipeline_state,
          record.stage_index !== undefined ? record.stage_index : null,
          record.task_id || null, record.actor || 'orchestrator',
          record.idempotency_key || null, record.prev_hash || null, record.event_hash,
          record.hmac_signature || null, JSON.stringify(record.payload || {}), JSON.stringify(record), record.timestamp
        ]
      );
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async _insertEventInClient(client, projectId, eventInput = {}) {
    const crypto = require('crypto');
    if (eventInput.idempotencyKey) {
      const dup = await client.query(
        'SELECT event_id, sequence, prev_hash, event_hash, type, pipeline_state, stage_index, task_id, actor, idempotency_key, hmac_signature, payload, event_record FROM asef_events WHERE project_id = $1 AND idempotency_key = $2',
        [projectId, eventInput.idempotencyKey]
      );
      if (dup.rows && dup.rows.length > 0) {
        return { duplicate: true, event: this._restoreEvent(dup.rows[0]) };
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

    const record = { ...bodyForHash, event_hash: eventHash };
    if (hmacSig) record.hmac_signature = hmacSig;
    await client.query(
      `INSERT INTO asef_events (project_id, sequence, event_id, type, pipeline_state, stage_index, task_id, actor, idempotency_key, prev_hash, event_hash, hmac_signature, payload, event_record, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)`,
      [
        projectId, sequence, eventId, bodyForHash.type, bodyForHash.pipeline_state,
        bodyForHash.stage_index, bodyForHash.task_id, bodyForHash.actor,
        bodyForHash.idempotency_key, prevHash, eventHash, hmacSig,
        JSON.stringify(bodyForHash.payload), JSON.stringify(record), record.timestamp
      ]
    );
    return { duplicate: false, event: record };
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
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await this._acquireProjectTxLock(client, `event:${projectId}`);
      const res = await this._insertEventInClient(client, projectId, eventInput);
      await client.query('COMMIT');
      return res;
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
      'SELECT event_id, sequence, type, pipeline_state, stage_index, task_id, actor, idempotency_key, prev_hash, event_hash, hmac_signature, payload, created_at, event_record FROM asef_events WHERE project_id = $1 ORDER BY sequence ASC',
      [projectId]
    );
    return (res.rows || []).map(row => this._restoreEvent(row));
  }

  _restoreEvent(row) {
    if (!row.event_record) {
      throw new Error(`Event ${row.event_id} lacks the original serialized record. Restore it from an intact JSONL backup.`);
    }
    const event = JSON.parse(row.event_record);
    const { event_hash: hash, hmac_signature: signature, ...body } = event;
    const recomputed = require('node:crypto').createHash('sha256').update(JSON.stringify(body)).digest('hex');
    if (event.event_id !== row.event_id || hash !== row.event_hash || recomputed !== hash) {
      throw new Error(`Serialized event ${row.event_id} failed integrity validation.`);
    }
    return event;
  }

  /**
   * Race-free PostgreSQL lease claiming:
   * Inserts a placeholder row ON CONFLICT DO NOTHING FIRST so SELECT ... FOR UPDATE always locks
   * an existing tuple even when two processes race to claim a brand-new task simultaneously.
   */
  async claimLeaseTransactional(projectId, taskId, workerId, ttlMs = 300000) {
    if (!this.pool) throw new Error('[PostgresPersistenceAdapter] Missing pg pool client');
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `INSERT INTO asef_task_leases (project_id, task_id, owner, fence_token, expires_at, status)
         VALUES ($1, $2, NULL, 0, NULL, 'READY')
         ON CONFLICT (project_id, task_id) DO NOTHING`,
        [projectId, taskId]
      );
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
        `UPDATE asef_task_leases
         SET owner = $3, fence_token = $4, expires_at = $5, status = 'RUNNING'
         WHERE project_id = $1 AND task_id = $2`,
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

  async syncTaskSnapshotTransactional(projectId, taskRecord) {
    if (!this.pool) return taskRecord;
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `INSERT INTO asef_task_leases (project_id, task_id, owner, fence_token, expires_at, status, task_json)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (project_id, task_id)
         DO UPDATE SET owner = EXCLUDED.owner, fence_token = GREATEST(asef_task_leases.fence_token, EXCLUDED.fence_token), expires_at = EXCLUDED.expires_at, status = EXCLUDED.status, task_json = EXCLUDED.task_json`,
        [
          projectId,
          taskRecord.id,
          taskRecord.lease ? taskRecord.lease.owner : null,
          taskRecord.fenceToken || 0,
          taskRecord.lease ? taskRecord.lease.expiresAtMs : null,
          taskRecord.status || 'READY',
          JSON.stringify(taskRecord)
        ]
      );
      await client.query('COMMIT');
      return taskRecord;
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
      await client.query(
        `INSERT INTO asef_task_leases (project_id, task_id, owner, fence_token, expires_at, status)
         VALUES ($1, $2, NULL, 0, NULL, 'READY')
         ON CONFLICT (project_id, task_id) DO NOTHING`,
        [projectId, taskRecord.id]
      );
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
        `UPDATE asef_task_leases
         SET status = $3, task_json = $4
         WHERE project_id = $1 AND task_id = $2`,
        [projectId, taskRecord.id, nextStatus, JSON.stringify(merged)]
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

  async close() {
    await this.flush();
    if (this.pool && typeof this.pool.end === 'function') {
      await this.pool.end();
    }
  }
}

function createPersistenceAdapter(projectDir = process.cwd(), options = {}) {
  if (options.adapter) return options.adapter;
  const pool = options.postgresPool || options.pool || null;
  const backend = options.persistenceBackend || options.adapterType || process.env.ASEF_PERSISTENCE || (pool ? 'postgresql' : 'json-file');
  if (backend === 'postgresql' || backend === 'postgres') {
    if (pool) {
      return new PostgresPersistenceAdapter(projectDir, { ...options, pool });
    }
    return PostgresPersistenceAdapter.fromDatabaseUrl(
      options.databaseUrl || process.env.DATABASE_URL,
      projectDir,
      options
    );
  }
  return new JsonFilePersistenceAdapter(projectDir, options);
}

module.exports = {
  FileLock,
  PersistenceAdapter,
  JsonFilePersistenceAdapter,
  PostgresPersistenceAdapter,
  createPersistenceAdapter,
  atomicWriteFileSync,
  appendLineDurableSync
};
