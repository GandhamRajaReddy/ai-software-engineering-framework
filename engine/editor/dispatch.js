// Native clients receive separate, bounded, in-memory text workspaces. Only the
// trusted coordinator owns a checkout and may apply the merged proposal.
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID, createHash } = require('node:crypto');
const { FileLock } = require('../persistence/persistence-adapter');
const { containsCredential } = require('./secret-policy');
const { SOURCE_EXCLUSIONS } = require('./observations');
const { meter } = require('./native-usage');
const { performance } = require('node:perf_hooks');
const active = new Set();
const digest = data => createHash('sha256').update(data).digest('hex');
const excluded = new Set(SOURCE_EXCLUSIONS.map(name => name.toLowerCase()));
const limit = 1024 * 1024;

function text(value) {
  if (typeof value !== 'string' || Buffer.byteLength(value) > limit ||
      value.includes('\0') || !value.isWellFormed() || containsCredential(value)) {
    throw new Error('Unsafe or oversized task text.');
  }
  return value;
}

function checkPaths(tasks) {
  const paths = [];
  for (const task of tasks) for (const name of task.files) {
    const key = name.normalize('NFC').toLowerCase();
    if (paths.length >= 128 || key.split('/').some(part => excluded.has(part) || part.startsWith('.') ||
        /^(credentials|secrets|auth)\.json$|\.(pem|key|p12|pfx|env)$|^id_(rsa|dsa|ecdsa|ed25519)/.test(part)) ||
        paths.some(file => file === key || file.startsWith(key + '/') || key.startsWith(file + '/'))) {
      throw new Error('Overlapping or private task paths.');
    }
    paths.push(key);
  }
}

async function dispatch(p, { client, run, timeoutMs = 300000 }, snapshot, finalize) {
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 900000) throw new Error('Invalid dispatch timeout.');
  if (typeof run !== 'function') throw new Error('Native task adapter required.');
  const parallel = client?.parallel === true && client?.isolatedWorkspaces === true;
  if (active.has(p.projectDir)) throw new Error('Active editor dispatch.');
  const lock = new FileLock(p.dispatchLock);
  lock.acquire();
  active.add(p.projectDir);
  const lease = randomUUID();
  const controller = new AbortController();
  let timer;
  const record = { schemaVersion: 1, lease, parallel, tasks: [], outcome: 'rejected' };
  try {
    const { tasks, contract, binding, read, approved } = snapshot();
    checkPaths(tasks);
    record.binding = binding;
    // A synchronous adapter can monopolize the event loop until after the
    // deadline. A resolved promise can then beat the overdue timer.
    const expiresAt = performance.now() + timeoutMs;
    function checkDeadline() {
      if (controller.signal.aborted || performance.now() >= expiresAt) {
        controller.abort();
        throw new Error('Dispatch expired.');
      }
    }
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new Error('Dispatch expired.'));
      }, timeoutMs);
    });
    let outputBytes = 0;
    const work = tasks.map(task => {
      const files = Object.fromEntries(task.files.map(name => [name, read(name)]));
      const item = { id: task.id, skillBundle: task.skillBundle, skillReads: [], outcome: 'pending' };
      record.tasks.push(item);
      return async () => {
        checkDeadline();
        const payload = structuredClone({ lease, binding, task, contract, files });
        const usage = meter(payload);
        let closed = false;
        let skillBytes = 0;
        const readSkill = id => {
          if (closed || controller.signal.aborted || typeof id !== 'string' || !approved.get(task.id).has(id)) {
            throw new Error('Skill unavailable for this task.');
          }
          checkDeadline();
          const content = text(approved.get(task.id).get(id));
          const bytes = Buffer.byteLength(content);
          const sha256 = digest(content);
          if (item.skillReads.length >= 64 || skillBytes + bytes > limit ||
              !task.skillManifest.some(entry => entry.dir === id && entry.sha256 === sha256)) {
            throw new Error('Skill digest mismatch or retrieval limit exceeded.');
          }
          skillBytes += bytes;
          item.skillReads.push({ id, sha256, bytes });
          return content;
        };
        try {
          checkDeadline();
          item.startedAt = new Date().toISOString();
          const result = await Promise.race([
            run(payload, controller.signal, usage.report, readSkill), deadline
          ]);
          checkDeadline();
          if (result?.lease !== lease || result?.binding !== binding || result?.id !== task.id ||
              !result.files || Object.keys(result.files).length !== task.files.length ||
              task.files.some(name => !Object.hasOwn(result.files, name))) {
            throw new Error('Wrong lease or file ownership.');
          }
          const entries = task.files.map(name => [name, text(result.files[name])]);
          for (const [, value] of entries) outputBytes += Buffer.byteLength(value);
          if (outputBytes > 8 * limit) throw new Error('Oversized dispatch.');
          item.outputDigest = digest(JSON.stringify(entries));
          checkDeadline();
          item.outcome = 'proposed';
          return entries;
        } catch {
          item.outcome = 'rejected';
          throw new Error('Task output rejected: ' + task.id);
        } finally {
          closed = true;
          item.usage = usage.finish();
          item.finishedAt = new Date().toISOString();
        }
      };
    });
    let groups = [];
    if (parallel) {
      const results = await Promise.allSettled(work.map(start => start()));
      const failure = results.find(result => result.status === 'rejected');
      if (failure) throw failure.reason;
      groups = results.map(result => result.value);
    } else {
      for (const start of work) groups.push(await start());
    }
    const entries = groups.flat();
    const proposal = { lease, binding, files: Object.fromEntries(entries), digest: digest(JSON.stringify(entries)) };
    checkDeadline();
    finalize(binding);
    checkDeadline();
    record.digest = proposal.digest;
    record.outcome = 'proposed';
    return proposal;
  } finally {
    clearTimeout(timer);
    try {
      for (const item of record.tasks) {
        if (item.outcome === 'pending') item.outcome = 'not-started';
      }
      fs.writeFileSync(path.join(p.workflowDir, 'dispatch-' + lease + '.json'),
        JSON.stringify(record) + '\n', { mode: 0o600, flag: 'wx' });
    } finally { active.delete(p.projectDir); lock.release(); }
  }
}

module.exports = { dispatch, text };
