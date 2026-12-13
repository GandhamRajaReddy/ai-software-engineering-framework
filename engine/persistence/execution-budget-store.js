/** Controller-owned execution authority. Snapshots never grant an allowance. */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { FileLock, atomicWriteFileSync } = require('./persistence-adapter');

function syncDirectory(directory) {
  // Windows does not support opening directories through this fs API.
  if (process.platform === 'win32') return;
  const fd = fs.openSync(directory, 'r');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}
function signature(value, key) {
  return crypto.createHmac('sha256', key).update(JSON.stringify(value)).digest('hex');
}
function matches(actual, expected) {
  if (typeof actual !== 'string') return false;
  const a = Buffer.from(actual), b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
function emptyState() {
  return { version: 1, metrics: null, run: null, rework: { verification: 0, deployment: 0 },
    attempts: {}, completedTasks: {} };
}

class ExecutionBudgetStore {
  constructor(projectDir, { mustExist = false } = {}) {
    this.directory = path.join(path.resolve(projectDir), '.asef');
    this.journalFile = path.join(this.directory, 'execution-budget.jsonl');
    this.keyFile = path.join(this.directory, 'execution-budget.key');
    this.anchorFile = path.join(this.directory, 'execution-budget-anchor.json');
    this.lock = new FileLock(this.journalFile + '.lock');
    this.mustExist = mustExist;
  }

  _initialize() {
    const paths = [this.journalFile, this.keyFile, this.anchorFile];
    const present = paths.map(file => fs.existsSync(file));
    if (present.every(Boolean)) return;
    if (present.some(Boolean)) throw new Error('Execution budget authority is incomplete or missing; restore its journal, key and anchor.');
    if (this.mustExist || fs.existsSync(path.join(this.directory, 'metrics.json'))) {
      throw new Error('Execution budget authority is missing. Legacy metrics require explicit operator-reviewed migration; allowances cannot be reset.');
    }
    const events = path.join(this.directory, 'events.jsonl');
    if (fs.existsSync(events) && /"executionBudgetVersion"\s*:\s*1/.test(fs.readFileSync(events, 'utf8'))) {
      throw new Error('The admitted run is missing its execution budget authority. Restore it before resuming.');
    }
    fs.mkdirSync(this.directory, { recursive: true });
    const key = crypto.randomBytes(32);
    const fd = fs.openSync(this.keyFile, 'wx', 0o600);
    try { fs.writeFileSync(fd, key); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    syncDirectory(this.directory);
    this._append(emptyState(), { sequence: -1, hash: null, key });
  }

  _append(state, previous) {
    const body = { version: 1, sequence: previous.sequence + 1, previousHash: previous.hash,
      timestamp: new Date().toISOString(), state };
    const hash = crypto.createHash('sha256').update(JSON.stringify(body)).digest('hex');
    const record = { ...body, hash, hmac: signature({ hash }, previous.key) };
    const bytes = Buffer.from(JSON.stringify(record) + '\n');
    const fd = fs.openSync(this.journalFile, 'a', 0o600);
    try {
      let offset = 0;
      while (offset < bytes.length) {
        const written = fs.writeSync(fd, bytes, offset, bytes.length - offset);
        if (written <= 0) throw new Error('Execution budget journal write made no progress.');
        offset += written;
      }
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    syncDirectory(this.directory);
    // The record is authoritative before updating the durable high-water mark.
    // A crash here may consume an allowance conservatively, never grant it again.
    const anchor = { version: 1, sequence: record.sequence, hash };
    atomicWriteFileSync(this.anchorFile, JSON.stringify({ ...anchor, hmac: signature(anchor, previous.key) }));
    syncDirectory(this.directory);
    return record;
  }

  _load() {
    this._initialize();
    for (const file of [this.journalFile, this.keyFile, this.anchorFile]) {
      if (!fs.lstatSync(file).isFile()) throw new Error('Execution budget authority must contain regular files.');
    }
    const key = fs.readFileSync(this.keyFile);
    if (key.length !== 32) throw new Error('Invalid execution budget authority key.');
    let anchor;
    try { anchor = JSON.parse(fs.readFileSync(this.anchorFile, 'utf8')); }
    catch { throw new Error('Invalid execution budget authority anchor.'); }
    const { hmac, ...anchorBody } = anchor;
    if (!Number.isSafeInteger(anchor.sequence) || anchor.sequence < 0 ||
        !matches(hmac, signature(anchorBody, key))) throw new Error('Execution budget anchor authentication failed.');
    const raw = fs.readFileSync(this.journalFile);
    const lastNewline = raw.lastIndexOf(10);
    const complete = raw.subarray(0, lastNewline + 1).toString('utf8').split('\n');
    complete.pop();
    let previous = null;
    let anchorFound = false;
    for (let i = 0; i < complete.length; i++) {
      let record;
      try { record = JSON.parse(complete[i]); } catch { throw new Error('Execution budget journal is corrupt.'); }
      const { hash, hmac: recordHmac, ...body } = record;
      const computed = crypto.createHash('sha256').update(JSON.stringify(body)).digest('hex');
      if (record.version !== 1 || record.sequence !== i || record.previousHash !== (previous?.hash || null) ||
          hash !== computed || !matches(recordHmac, signature({ hash }, key)) || record.state?.version !== 1) {
        throw new Error('Execution budget journal authentication or sequence validation failed.');
      }
      if (i === anchor.sequence && hash === anchor.hash) anchorFound = true;
      previous = record;
    }
    if (!previous || !anchorFound) throw new Error('Execution budget authority is missing committed records; restore the journal.');
    if (lastNewline + 1 !== raw.length) {
      // Only an unacknowledged trailing append may be discarded, after validating
      // the committed anchor. No provider dispatch can precede its durable claim.
      const fd = fs.openSync(this.journalFile, 'r+');
      try { fs.ftruncateSync(fd, lastNewline + 1); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    }
    return { state: previous.state, sequence: previous.sequence, hash: previous.hash, key };
  }

  read() {
    if (this.mustExist && !fs.existsSync(this.journalFile)) throw new Error('Execution budget authority is missing.');
    return this.lock.withLock(() => this._load().state);
  }

  transact(change) {
    return this.lock.withLock(() => {
      const previous = this._load();
      const state = structuredClone(previous.state);
      const result = change(state);
      if (JSON.stringify(state) !== JSON.stringify(previous.state)) this._append(state, previous);
      return result;
    });
  }

  admitRun(policy) {
    for (const name of ['taskRetries', 'maxReworkCycles', 'tokenBudget', 'wallClockMs']) {
      if (!Number.isSafeInteger(policy[name]) || policy[name] < (name === 'wallClockMs' ? 1 : 0)) {
        throw new Error(`Invalid execution budget policy: ${name}.`);
      }
    }
    if (!Number.isFinite(policy.costBudgetUsd) || policy.costBudgetUsd < 0) throw new Error('Invalid execution cost budget policy.');
    const pinned = Object.fromEntries(['taskRetries', 'maxReworkCycles', 'tokenBudget', 'costBudgetUsd', 'wallClockMs']
      .map(name => [name, policy[name]]));
    return this.transact(state => {
      if (state.run) {
        if (JSON.stringify(state.run.policy) !== JSON.stringify(pinned)) throw new Error('Execution budget policy cannot change on resume.');
      } else {
        const startedAtMs = Date.now();
        const deadlineAtMs = startedAtMs + pinned.wallClockMs;
        if (!Number.isSafeInteger(deadlineAtMs)) throw new Error('Invalid execution wall-clock limit.');
        state.run = { policy: pinned, startedAtMs, deadlineAtMs };
      }
      return state.run;
    });
  }

  assertRunActive(state = this.read()) {
    if (state.run && Date.now() >= state.run.deadlineAtMs) {
      throw new Error('WALL_CLOCK_EXCEEDED: The original execution deadline expired; resume cannot extend it.');
    }
  }

  claimRework(kind, cycle) {
    return this.transact(state => {
      this.assertRunActive(state);
      if (!['verification', 'deployment'].includes(kind) || !Number.isSafeInteger(cycle) || cycle < 1 || !state.run) {
        throw new Error('A valid rework claim requires an admitted run.');
      }
      const count = state.rework[kind];
      if (cycle > state.run.policy.maxReworkCycles) throw new Error('Rework cycle limit exhausted.');
      if (cycle === count) return count;
      if (cycle !== count + 1) throw new Error('Rework claims must be sequential.');
      state.rework[kind] = cycle;
      if (state.metrics) state.metrics.reworkCycles += 1;
      return cycle;
    });
  }

  _attemptKey(taskId, epoch) {
    return crypto.createHash('sha256').update(JSON.stringify([taskId, epoch])).digest('hex');
  }

  attemptCount(taskId, epoch) { return this.read().attempts[this._attemptKey(taskId, epoch)]?.claimed || 0; }

  claimAttempt(taskId, epoch, maxAttempts) {
    return this.transact(state => {
      this.assertRunActive(state);
      if (typeof taskId !== 'string' || !taskId || typeof epoch !== 'string' ||
          !Number.isSafeInteger(maxAttempts) || maxAttempts < 1) throw new Error('Invalid durable task attempt claim.');
      if (state.run && maxAttempts !== state.run.policy.taskRetries + 1) throw new Error('Task retry policy differs from admitted limits.');
      if (state.run && epoch !== `${state.rework.deployment}:${state.rework.verification}`) {
        throw new Error('Task execution epoch differs from the durable rework authority.');
      }
      const key = this._attemptKey(taskId, epoch);
      const task = state.attempts[key] ||= { taskId, epoch, maxAttempts, claimed: 0, records: [] };
      if (task.maxAttempts !== maxAttempts) throw new Error('Task attempt limit cannot change within an execution epoch.');
      if (task.claimed >= maxAttempts) throw new Error(`Task attempt limit exhausted for ${taskId} in epoch ${epoch}.`);
      const attempt = { id: crypto.randomUUID(), attempt: ++task.claimed, status: 'CLAIMED', claimedAt: new Date().toISOString() };
      task.records.push(attempt);
      return attempt;
    });
  }

  settleAttempt(taskId, epoch, attemptId, status, completedTask = null) {
    return this.transact(state => {
      const attempt = state.attempts[this._attemptKey(taskId, epoch)]?.records.find(item => item.id === attemptId);
      if (!attempt || attempt.status !== 'CLAIMED') throw new Error('Task attempt is missing or already settled.');
      attempt.status = status;
      attempt.completedAt = new Date().toISOString();
      if (status === 'AWAITING_APPROVAL') {
        // The controller's governance check returned before execution. Retain the
        // wait record, but do not charge a model/implementation attempt for it.
        const task = state.attempts[this._attemptKey(taskId, epoch)];
        if (task.claimed !== attempt.attempt) throw new Error('Cannot release an obsolete governance wait.');
        task.claimed--;
      }
      if (completedTask) state.completedTasks[this._attemptKey(taskId, 'completed')] = completedTask;
    });
  }

  completedTask(taskId) { return this.read().completedTasks[this._attemptKey(taskId, 'completed')] || null; }
}

module.exports = { ExecutionBudgetStore };
