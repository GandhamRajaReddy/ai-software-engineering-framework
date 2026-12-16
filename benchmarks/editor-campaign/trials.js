// Inventory for independent campaign reviewers. A complete file set does not
// authenticate its authors, approve deployments or confer production status.
const fs = require('node:fs');
const path = require('node:path');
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
    let outcome = a.status;
    if (a.status === 'passed') {
      const evidence = ['clientVersion', 'session', 'source', 'acceptance', 'security', 'build'];
      if (trial.interrupt) evidence.push('interruption', 'resume');
      if (trial.staging) evidence.push('staging', 'rollback');
      if (a.repairs) evidence.push('failures');
      if (a.interventions) evidence.push('interventionLog');
      if (!a.elapsedMs || a.elapsedMs > expected.maxMinutes * 60000 || a.repairs > expected.maxRepairs ||
          evidence.some(key => !validDigest(a[key])) ||
          new Set(evidence.map(key => a[key])).size !== evidence.length) {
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
  const signal = AbortSignal.timeout(manifest.maxMinutes * 60000);
  const problem = fs.readFileSync(path.join(__dirname, trial.problem));
  try {
    if (hash(problem) !== trial.problemDigest) throw new Error();
    const response = await start({ ...trial, problem: problem.toString(), campaign,
      archiveDigest: manifest.archiveDigest, maxRepairs: manifest.maxRepairs }, signal);
    const attempt = { ...response, campaign, id, elapsedMs: Date.now() - started };
    if (signal.aborted || hash(fs.readFileSync(archive)) !== manifest.archiveDigest) throw new Error();
    const result = summarize(manifest, [attempt]).trials[0];
    write('.outcome.json', result);
    return result;
  } catch {
    write('.outcome.json', { id, outcome: 'failed', elapsedMs: Date.now() - started });
    throw new Error('Trial failed. Review protected client logs.');
  }
}

if (require.main === module) {
  const [digest, filename] = process.argv.slice(2);
  const manifest = plan(digest);
  const attempts = filename ? JSON.parse(fs.readFileSync(filename, 'utf8')) : [];
  console.log(JSON.stringify({ manifest, ...summarize(manifest, attempts) }, null, 2));
}
module.exports = { plan, summarize, executeTrial };
