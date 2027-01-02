// Inventory for independent campaign reviewers. A complete file set does not
// authenticate its authors, approve deployments or confer production status.
const fs = require('node:fs');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const crypto = require('node:crypto');
const { summarizeUsage } = require('../../engine/editor/native-usage');
const hash = data => crypto.createHash('sha256').update(data).digest('hex');
const clients = ['antigravity', 'codex', 'claude-code', 'github-copilot'];
const problems = ['workshops', 'agrimart', 'reservations'];
const validDigest = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
const outcomes = ['first-pass', 'repaired', 'assisted', 'failed', 'blocked', 'not-run'];

function plan(archiveDigest) {
  if (!validDigest(archiveDigest)) throw new Error('Pin the tested package SHA-256.');
  const trials = [];
  for (const family of problems) {
    const problem = family + '-problem.md';
    const problemDigest = hash(fs.readFileSync(path.join(__dirname, problem)));
    for (const client of clients) for (let repeat = 1; repeat <= 3; repeat++) {
      trials.push({ id: family + '-' + client + '-' + repeat, client, family, problem, problemDigest,
        interrupt: repeat === 3, staging: family !== 'workshops' });
    }
  }
  return { schemaVersion: 1, archiveDigest, maxRepairs: 3, maxMinutes: 120, trials };
}

function summarize(manifest, attempts) {
  const expected = plan(manifest.archiveDigest);
  if (!require('node:util').isDeepStrictEqual(manifest, expected) || !Array.isArray(attempts) ||
      attempts.length > expected.trials.length) throw new Error('Campaign declaration changed.');
  const campaign = hash(JSON.stringify(expected));
  const pending = new Map(expected.trials.map(t => [t.id, t]));
  const counts = Object.fromEntries(outcomes.map(name => [name, 0]));
  const trials = [];
  const logs = new Set();
  const sessions = new Set();
  const receipts = new Set();
  for (const a of attempts) {
    const trial = pending.get(a?.id);
    if (!trial || a.campaign !== campaign || !validDigest(a.log) || logs.has(a.log)) {
      throw new Error('Unknown, unbound or repeated attempt.');
    }
    pending.delete(a.id);
    logs.add(a.log);
    if (!['passed', 'failed', 'blocked'].includes(a.status) ||
        [a.repairs, a.interventions, a.elapsedMs].some(n => !Number.isSafeInteger(n) || n < 0)) {
      throw new Error('Invalid trial outcome or counters.');
    }
    const usage = a.usage == null ? null : summarizeUsage(a.usage);
    if (usage && a.usage.some(r => r.client && r.client !== trial.client)) throw new Error('Client mismatch.');
    for (const sample of a.usage || []) {
      if (!sample.receiptDigest) continue;
      if (receipts.has(sample.receiptDigest)) throw new Error('Repeated client invocation across trials.');
      receipts.add(sample.receiptDigest);
    }
    let outcome = a.status;
    if (a.status === 'passed') {
      const evidence = ['clientVersion', 'session', 'source', 'acceptance', 'security', 'build'];
      if (trial.interrupt) evidence.push('interruption', 'resume');
      if (trial.staging) evidence.push('staging', 'rollback');
      if (a.repairs) evidence.push('failures');
      if (a.interventions) evidence.push('interventionLog');
      if (!a.elapsedMs || a.elapsedMs > expected.maxMinutes * 60000 || a.repairs > expected.maxRepairs ||
          evidence.some(key => !validDigest(a[key])) ||
          new Set([a.log, ...evidence.map(key => a[key])]).size !== evidence.length + 1) {
        throw new Error('Incomplete evidence or exceeded trial budget.');
      }
      if (sessions.has(a.session)) throw new Error('Reused client session.');
      sessions.add(a.session);
      outcome = a.interventions ? 'assisted' : a.repairs ? 'repaired' : 'first-pass';
    }
    counts[outcome]++;
    trials.push({ id: trial.id, outcome, log: a.log, usage, repairs: a.repairs,
      interventions: a.interventions, elapsedMs: a.elapsedMs });
  }
  for (const id of pending.keys()) trials.push({ id, outcome: 'not-run', usage: null });
  counts['not-run'] = pending.size;
  return { campaign, counts, trials, authority: 'inventory-only', productionQualified: false };
}

// Retain just the inputs needed to repeat validation. Adapter-defined fields,
// prompts, raw logs and invocation IDs must never reach the inventory.
function safeAttempt(a) {
  const { campaign, id, status, log, repairs, interventions, elapsedMs } = a;
  const record = { campaign, id, status, log, repairs, interventions, elapsedMs };
  for (const key of ['clientVersion', 'session', 'source', 'acceptance', 'security', 'build',
    'interruption', 'resume', 'staging', 'rollback', 'failures', 'interventionLog']) {
    if (validDigest(a[key])) record[key] = a[key];
  }
  if (a.usage != null && (!Array.isArray(a.usage) || a.usage.length > 10000)) throw new Error('Invalid usage sample.');
  if (a.usage != null) record.usage = a.usage.map(sample => Object.fromEntries(
    ['schemaVersion', 'authority', 'payloadDigest', 'payloadBytes', 'client', 'receiptDigest',
      'inputTokens', 'outputTokens', 'costMicrosUsd'].map(key => [key, sample[key]])));
  return record;
}

// Replay after all clients have stopped. A reserved slot cannot be counted
// as unrun just because its client or supervisor crashed.
function inventory(manifest, directory) {
  const { campaign } = summarize(manifest, []);
  const attempts = [];
  const interrupted = new Map();
  function read(name) {
    const filename = path.join(directory, name);
    const stat = fs.lstatSync(filename, { throwIfNoEntry: false });
    if (!stat) return undefined;
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 4194304) throw new Error('Unsafe trial record.');
    try { return JSON.parse(fs.readFileSync(filename, 'utf8')); }
    catch { throw new Error('Invalid trial record.'); }
  }
  if (!fs.lstatSync(directory).isDirectory()) throw new Error('Expected trial directory.');
  for (const { id } of manifest.trials) {
    const base = campaign + '-' + id;
    const start = read(base + '.start.json');
    const end = read(base + '.outcome.json');
    if (start === undefined && end === undefined) continue;
    if (start?.campaign !== campaign || start.id !== id || !Number.isSafeInteger(start.started) || start.started < 0) {
      throw new Error('Missing or inconsistent trial reservation.');
    }
    if (end === undefined) {
      interrupted.set(id, 'missing-outcome');
      continue;
    }
    if (end?.id !== id || end.campaign !== campaign || end.started !== start.started) {
      throw new Error('Unbound or legacy trial outcome.');
    }
    if (end.outcome === 'failed' && end.attempt === undefined) {
      interrupted.set(id, end.reason === 'deadline' ? 'deadline' : 'client-error');
      continue;
    }
    if (end.attempt?.id !== id || end.attempt.campaign !== campaign ||
        summarize(manifest, [end.attempt]).trials[0].outcome !== end.outcome) {
      throw new Error('Inconsistent trial outcome.');
    }
    attempts.push(end.attempt);
  }
  const result = summarize(manifest, attempts);
  for (const item of result.trials) if (interrupted.has(item.id)) {
    item.outcome = 'failed';
    item.reason = interrupted.get(item.id);
    result.counts.failed++;
    result.counts['not-run']--;
  }
  return result;
}

// Trusted campaign supervisor only. The client owns its process and must
// enforce cancellation. Reserve each attempt before sending any work.
async function executeTrial({ archive, id, directory, start }) {
  const manifest = plan(hash(fs.readFileSync(archive)));
  const trial = manifest.trials.find(item => item.id === id);
  if (!trial || typeof start !== 'function') throw new Error('Expected a declared trial and client.');
  const campaign = hash(JSON.stringify(manifest));
  const base = path.join(directory, campaign + '-' + trial.id);
  const write = (suffix, data) => fs.writeFileSync(base + suffix, JSON.stringify(data) + '\n',
    { mode: 0o600, flag: 'wx', flush: true });
  const started = Date.now();
  write('.start.json', { campaign, id, started });
  const controller = new AbortController();
  const budget = manifest.maxMinutes * 60000;
  const began = performance.now();
  const elapsed = () => Math.floor(performance.now() - began);
  const expired = () => controller.signal.aborted || elapsed() >= budget;
  let timer;
  try {
    const problem = fs.readFileSync(path.join(__dirname, trial.problem));
    if (hash(problem) !== trial.problemDigest || expired()) throw new Error();
    // Keep the supervisor alive even when the adapter has no active handles.
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => {
        reject(new Error('Trial expired.'));
        controller.abort();
      }, budget - elapsed());
    });
    const response = await Promise.race([deadline, start({
      ...trial, problem: problem.toString(), campaign,
      archiveDigest: manifest.archiveDigest, maxRepairs: manifest.maxRepairs
    }, controller.signal)]);
    if (expired() || hash(fs.readFileSync(archive)) !== manifest.archiveDigest) throw new Error();
    const attempt = safeAttempt({ ...response, campaign, id, elapsedMs: elapsed() });
    const result = summarize(manifest, [attempt]).trials[0];
    if (expired()) throw new Error();
    write('.outcome.json', { campaign, started, id, outcome: result.outcome, attempt });
    return result;
  } catch {
    const reason = expired() ? 'deadline' : 'client-error';
    controller.abort();
    write('.outcome.json', { campaign, started, id, outcome: 'failed', elapsedMs: elapsed(), reason });
    throw new Error('Trial failed. Review protected client logs.');
  } finally {
    clearTimeout(timer);
  }
}

if (require.main === module) {
  const [digest, filename] = process.argv.slice(2);
  const manifest = plan(digest);
  const report = filename === '--records' ? inventory(manifest, process.argv[4])
    : summarize(manifest, filename ? JSON.parse(fs.readFileSync(filename, 'utf8')) : []);
  console.log(JSON.stringify({ manifest, ...report }, null, 2));
}
module.exports = { plan, summarize, inventory, executeTrial };
