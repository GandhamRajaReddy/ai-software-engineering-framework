const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn, spawnSync } = require('node:child_process');
const { once } = require('node:events');
const { test } = require('node:test');
const { MetricsCollector } = require('../engine/observability/metrics-collector');
const { RemoteBudgetCheckpoint, configuredCheckpoint } = require('../engine/persistence/execution-budget-checkpoint');
const { witness, directory } = require('./helpers/checkpoint-witness-fixture');

const limits = { taskRetries: 1, maxReworkCycles: 1, tokenBudget: 100, costBudgetUsd: 1, wallClockMs: 60000 };

function backupAuthority(dir) {
  return Object.fromEntries(fs.readdirSync(path.join(dir, '.asef')).filter(name => !name.includes('.lock'))
    .map(name => [name, fs.readFileSync(path.join(dir, '.asef', name))]));
}
function restoreAuthority(dir, backup) {
  fs.rmSync(path.join(dir, '.asef'), { recursive: true });
  fs.mkdirSync(path.join(dir, '.asef'));
  for (const [name, bytes] of Object.entries(backup)) fs.writeFileSync(path.join(dir, '.asef', name), bytes);
}

test('a separately running witness rejects restoration of the complete old local authority', async t => {
  const remote = await witness(t);
  const dir = directory(t);
  const options = { ...limits, budgetCheckpoint: remote.config, requireBudgetCheckpoint: true };
  const metrics = new MetricsCollector(dir, options);
  metrics.admitRun(limits);
  const backup = backupAuthority(dir);
  const reservation = metrics.reserveBudget({ estimatedTokens: 70, estimatedCostUsd: 0.7,
    invocation: { provider: 'fixture', model: 'fixed' } });
  metrics.markDispatched(reservation.reservationId);
  metrics.claimStageAttempt('1:requirements');
  restoreAuthority(dir, backup);
  assert.throws(() => new MetricsCollector(dir, options), /checkpoint.*(rollback|ahead|diverg|history)/i);
});

test('strict admission requires configuration and a witnessed authority cannot downgrade after config loss', async t => {
  assert.throws(() => new MetricsCollector(directory(t), { requireBudgetCheckpoint: true }), /checkpoint.*config/i);
  const remote = await witness(t);
  const dir = directory(t);
  const metrics = new MetricsCollector(dir, { ...limits, budgetCheckpoint: remote.config });
  const run = metrics.admitRun(limits);
  assert.equal(run.checkpointPolicy.mode, 'remote-monotonic');
  assert.throws(() => new MetricsCollector(dir), /checkpoint.*config/i);
  assert.throws(() => new MetricsCollector(dir, { budgetCheckpoint: { ...remote.config, controllerId: 'different-controller' } }),
    /checkpoint.*(binding|policy|identity)/i);
});

test('witness deletion and outage never reprovision a controller or acknowledge new work', async t => {
  const remote = await witness(t);
  const dir = directory(t);
  const metrics = new MetricsCollector(dir, { budgetCheckpoint: remote.config });
  fs.renameSync(path.join(remote.stateDir, 'checkpoint-state.json'), path.join(remote.stateDir, 'saved-state.json'));
  assert.throws(() => metrics.reserveBudget({ estimatedTokens: 1 }), /checkpoint/i);
  assert.equal(fs.existsSync(path.join(remote.stateDir, 'checkpoint-state.json')), false);
  remote.child.kill('SIGKILL');
  await once(remote.child, 'exit');
  assert.throws(() => metrics.recordUsage({ usage: { totalTokens: 1 } }), /checkpoint/i);
});

test('read-only external configuration preflight never creates a budget or binds a virgin controller', async t => {
  const remote = await witness(t);
  const dir = directory(t);
  const previousConfig = process.env.ASEF_BUDGET_CHECKPOINT_CONFIG;
  process.env.ASEF_BUDGET_CHECKPOINT_CONFIG = remote.configFile;
  t.after(() => {
    if (previousConfig === undefined) delete process.env.ASEF_BUDGET_CHECKPOINT_CONFIG;
    else process.env.ASEF_BUDGET_CHECKPOINT_CONFIG = previousConfig;
  });
  const client = configuredCheckpoint(dir, { requireBudgetCheckpoint: true });
  assert.equal(client.policy.transport, 'https');
  assert.deepEqual(client.lookup(), { authorityId: null, generation: -1, historyHash: null });
  assert.equal(fs.existsSync(path.join(dir, '.asef')), false);
  const missingRoot = path.join(dir, 'not-yet-created');
  const byPath = configuredCheckpoint(missingRoot, { budgetCheckpoint: remote.configFile, requireBudgetCheckpoint: true });
  assert.equal(byPath.lookup().generation, -1);
  assert.equal(fs.existsSync(missingRoot), false);
  const unknown = new RemoteBudgetCheckpoint({ ...remote.config, controllerId: 'unprovisioned' }, { projectDir: dir, required: true });
  assert.throws(() => unknown.lookup(), /checkpoint/i);
  assert.equal(client.lookup().generation, -1);
});

test('missing all local files, pre-witness backups and coherent foreign keys cannot reset a bound authority', async t => {
  const remote = await witness(t);
  const dir = directory(t);
  const options = { budgetCheckpoint: remote.config, requireBudgetCheckpoint: true };
  new MetricsCollector(dir, options);
  const backup = backupAuthority(dir);
  fs.rmSync(path.join(dir, '.asef'), { recursive: true });
  assert.throws(() => new MetricsCollector(dir, options), /checkpoint.*(ahead|missing|restore)/i);
  assert.equal(fs.existsSync(path.join(dir, '.asef', 'execution-budget.key')), false);
  restoreAuthority(dir, backup);
  // Replace the key and authenticate an internally coherent chain with it.
  // The remote binding still names the original authority, so this cannot pass.
  const key = crypto.randomBytes(32);
  let previousHash = null;
  const records = fs.readFileSync(path.join(dir, '.asef', 'execution-budget.jsonl'), 'utf8').trim().split('\n').map(line => {
    const record = JSON.parse(line);
    const { hash, hmac, ...body } = record;
    body.previousHash = previousHash;
    const nextHash = crypto.createHash('sha256').update(JSON.stringify(body)).digest('hex');
    previousHash = nextHash;
    return { ...body, hash: nextHash, hmac: crypto.createHmac('sha256', key).update(JSON.stringify({ hash: nextHash })).digest('hex') };
  });
  fs.writeFileSync(path.join(dir, '.asef', 'execution-budget.key'), key);
  fs.writeFileSync(path.join(dir, '.asef', 'execution-budget.jsonl'), records.map(record => JSON.stringify(record)).join('\n') + '\n');
  const anchor = { version: 1, sequence: records.length - 1, hash: previousHash };
  fs.writeFileSync(path.join(dir, '.asef', 'execution-budget-anchor.json'), JSON.stringify({ ...anchor,
    hmac: crypto.createHmac('sha256', key).update(JSON.stringify(anchor)).digest('hex') }));
  assert.throws(() => new MetricsCollector(dir, options), /checkpoint.*(authority key|binding)/i);
  const legacy = directory(t);
  new MetricsCollector(legacy);
  restoreAuthority(dir, backupAuthority(legacy));
  assert.throws(() => new MetricsCollector(dir, options), /checkpoint.*migration/i);
});

test('real controller exits before journal, before anchor, and either side of CAS preserve conservative charges', async t => {
  const remote = await witness(t);
  const dir = directory(t);
  const options = { budgetCheckpoint: remote.config, requireBudgetCheckpoint: true };
  new MetricsCollector(dir, options);
  let charged = 0;
  for (const point of ['before-journal', 'before-anchor', 'before-cas', 'after-cas']) {
    const child = spawnSync(process.execPath, ['-e', `
      const fs = require('node:fs');
      const { MetricsCollector } = require(process.argv[1]);
      const metrics = new MetricsCollector(process.argv[2], {
        budgetCheckpoint: JSON.parse(fs.readFileSync(process.argv[3], 'utf8')), requireBudgetCheckpoint: true
      });
      const point = process.argv[4];
      if (point === 'before-journal') {
        const open = fs.openSync;
        fs.openSync = (file, flags, ...rest) => {
          if (file === metrics.executionBudget.journalFile && flags === 'a') process.exit(61);
          return open(file, flags, ...rest);
        };
      } else if (point === 'before-anchor') {
        const rename = fs.renameSync;
        fs.renameSync = (from, to) => {
          if (to === metrics.executionBudget.anchorFile) process.exit(61);
          return rename(from, to);
        };
      } else {
        const cas = metrics.executionBudget.checkpoint.compareAndSet.bind(metrics.executionBudget.checkpoint);
        metrics.executionBudget.checkpoint.compareAndSet = (...args) => {
          if (point === 'after-cas') cas(...args);
          process.exit(61);
        };
      }
      metrics.recordUsage({usage:{totalTokens:7},costUsd:0.01});
    `, require.resolve('../engine/observability/metrics-collector'), dir, remote.configFile, point],
    { encoding: 'utf8', timeout: 15000 });
    assert.equal(child.status, 61, point + ': ' + child.stderr);
    if (point !== 'before-journal') charged += 7;
    const recovered = new MetricsCollector(dir, options);
    assert.equal(recovered.data.tokens.totalTokens, charged, point);
    assert.equal(recovered.executionBudget.checkpoint.lookup().generation,
      fs.readFileSync(recovered.executionBudget.journalFile, 'utf8').trim().split('\n').length - 1);
  }
});

test('a real witness crash after durable CAS but before response recovers idempotently', async t => {
  const remote = await witness(t, { faults: true });
  const dir = directory(t);
  const options = { budgetCheckpoint: remote.config, requireBudgetCheckpoint: true };
  const metrics = new MetricsCollector(dir, options);
  fs.writeFileSync(remote.faultFile, JSON.stringify({ mode: 'crash-after-cas' }));
  assert.throws(() => metrics.recordUsage({ usage: { totalTokens: 19 } }), /checkpoint.*(failed|unavailable)/i);
  fs.rmSync(remote.faultFile);
  await remote.restart();
  const recovered = new MetricsCollector(dir, options);
  assert.equal(recovered.data.tokens.totalTokens, 19);
  const generation = recovered.executionBudget.checkpoint.lookup().generation;
  assert.equal(new MetricsCollector(dir, options).data.tokens.totalTokens, 19);
  assert.equal(recovered.executionBudget.checkpoint.lookup().generation, generation);
});

test('fresh nonce-bound receipts reject replay, controller substitution and bad signatures over HTTPS', async t => {
  const remote = await witness(t, { faults: true });
  const dir = directory(t);
  const options = { budgetCheckpoint: remote.config, requireBudgetCheckpoint: true };
  const metrics = new MetricsCollector(dir, options);
  for (const mode of ['replay', 'wrong-controller', 'invalid-signature']) {
    metrics.executionBudget.read();
    fs.writeFileSync(remote.faultFile, JSON.stringify({ mode }));
    assert.throws(() => metrics.executionBudget.read(), /checkpoint.*(authentication|nonce|binding)/i, mode);
    fs.rmSync(remote.faultFile);
  }
});

test('atomic service CAS chooses one competing process and only exact duplicate retry is idempotent', async t => {
  const remote = await witness(t);
  const dir = directory(t);
  const client = new RemoteBudgetCheckpoint(remote.config, { projectDir: dir, required: true });
  const expected = client.lookup();
  const authorityId = crypto.randomBytes(32).toString('hex');
  const children = Array.from({ length: 4 }, () => {
    const child = spawn(process.execPath, ['-e', `
      const fs = require('node:fs');
      const crypto = require('node:crypto');
      const { RemoteBudgetCheckpoint } = require(process.argv[1]);
      const client = new RemoteBudgetCheckpoint(JSON.parse(fs.readFileSync(process.argv[2],'utf8')), {projectDir:process.argv[3],required:true});
      try {
        client.compareAndSet(JSON.parse(process.argv[4]), {
          authorityId:process.argv[5],generation:0,historyHash:crypto.randomBytes(32).toString('hex')
        });
      } catch(error) { if(error.code==='BUDGET_CHECKPOINT_CONFLICT') process.exitCode=2; else throw error; }
    `, require.resolve('../engine/persistence/execution-budget-checkpoint'), remote.configFile, dir,
    JSON.stringify(expected), authorityId], { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', data => { stderr += data; });
    return once(child, 'exit').then(([code]) => ({ code, stderr }));
  });
  const outcomes = await Promise.all(children);
  assert.deepEqual(outcomes.map(item => item.code).sort(), [0, 2, 2, 2], JSON.stringify(outcomes));
  const head = client.lookup();
  assert.deepEqual(client.compareAndSet(expected, head), head);
  const next = { ...head, generation: 1, historyHash: crypto.randomBytes(32).toString('hex') };
  client.compareAndSet(head, next);
  assert.throws(() => client.compareAndSet(expected, head), /checkpoint.*(diverg|committed)/i);
});

test('strict client rejects insecure transport, untrusted TLS, wrong witness pin and controller-local credentials', async t => {
  const remote = await witness(t);
  const dir = directory(t);
  assert.throws(() => new RemoteBudgetCheckpoint({ ...remote.config,
    endpoint: remote.config.endpoint.replace('https:', 'http:'), allowInsecureLoopback: true }, { projectDir: dir, required: true }),
  /checkpoint.*(HTTPS|strict)/i);
  const noCa = new RemoteBudgetCheckpoint({ ...remote.config, caFile: undefined }, { projectDir: dir, required: true });
  assert.throws(() => noCa.lookup(), /checkpoint.*(failed|unavailable)/i);
  const { publicKey } = crypto.generateKeyPairSync('ed25519');
  const wrongKey = new RemoteBudgetCheckpoint({ ...remote.config,
    witnessPublicKey: publicKey.export({ type: 'spki', format: 'pem' }) }, { projectDir: dir, required: true });
  assert.throws(() => wrongKey.lookup(), /checkpoint.*authentication/i);
  const localToken = path.join(dir, 'token');
  fs.copyFileSync(remote.tokenFile, localToken);
  assert.throws(() => new RemoteBudgetCheckpoint({ ...remote.config, authTokenFile: localToken }, { projectDir: dir, required: true }),
    /checkpoint.*outside.*backup root/i);
  const before = fs.readFileSync(path.join(remote.stateDir, 'checkpoint-state.json'));
  const duplicate = spawnSync(process.execPath, [remote.cli, 'provision', '--state-dir', remote.stateDir,
    '--signing-key', remote.signingKey, '--controller-id', 'controller-a', '--token-file', remote.tokenFile], { encoding: 'utf8' });
  assert.equal(duplicate.status, 1);
  assert.deepEqual(fs.readFileSync(path.join(remote.stateDir, 'checkpoint-state.json')), before);
});

test('watchdog checks the original deadline without a network request or granting an allowance', async t => {
  const remote = await witness(t);
  const dir = directory(t);
  const metrics = new MetricsCollector(dir, { budgetCheckpoint: remote.config, requireBudgetCheckpoint: true });
  metrics.admitRun(limits);
  const lookup = t.mock.method(metrics.executionBudget.checkpoint, 'lookup', () => { throw new Error('Witness unavailable'); });
  metrics.assertRunDeadline();
  assert.equal(lookup.mock.callCount(), 0);
  assert.throws(() => metrics.reserveBudget({ estimatedTokens: 1 }), /Witness unavailable/);
  t.mock.method(Date, 'now', () => metrics.executionBudget.admittedDeadlineAtMs);
  assert.throws(() => metrics.assertRunDeadline(), /WALL_CLOCK_EXCEEDED/);
});

test('controller configuration and credentials reject final symlinks and unsafe POSIX ownership or permissions', async t => {
  const remote = await witness(t);
  const dir = directory(t);
  const link = path.join(remote.root, 'token-link');
  const linkType = process.platform === 'win32' ? 'junction' : 'file';
  fs.symlinkSync(process.platform === 'win32' ? remote.root : remote.tokenFile, link, linkType);
  assert.throws(() => configuredCheckpoint(dir, { budgetCheckpoint: { ...remote.config, authTokenFile: link }, requireBudgetCheckpoint: true }),
    /checkpoint.*(regular|symlink)/i);
  const configLink = path.join(remote.root, 'config-link');
  fs.symlinkSync(process.platform === 'win32' ? remote.root : remote.configFile, configLink, linkType);
  assert.throws(() => configuredCheckpoint(dir, { budgetCheckpoint: configLink, requireBudgetCheckpoint: true }),
    /checkpoint.*(regular|symlink)/i);
  if (process.platform !== 'win32') {
    fs.chmodSync(remote.tokenFile, 0o644);
    assert.throws(() => configuredCheckpoint(dir, { budgetCheckpoint: remote.config, requireBudgetCheckpoint: true }),
      /checkpoint.*(private|permission)/i);
    fs.chmodSync(remote.tokenFile, 0o600);
    fs.chmodSync(remote.configFile, 0o644);
    assert.throws(() => configuredCheckpoint(dir, { budgetCheckpoint: remote.configFile, requireBudgetCheckpoint: true }),
      /checkpoint.*(private|permission)/i);
    fs.chmodSync(remote.configFile, 0o600);
    fs.chmodSync(remote.tlsCert, 0o666);
    assert.throws(() => configuredCheckpoint(dir, { budgetCheckpoint: remote.config, requireBudgetCheckpoint: true }),
      /checkpoint.*(writable|permission)/i);
    fs.chmodSync(remote.tlsCert, 0o644);
    if (process.getuid() === 0) {
      fs.chownSync(remote.tokenFile, 1, 1);
      assert.throws(() => configuredCheckpoint(dir, { budgetCheckpoint: remote.config, requireBudgetCheckpoint: true }),
        /checkpoint.*(owner|UID)/i);
      fs.chownSync(remote.tokenFile, process.getuid(), process.getgid());
    }
  }
  fs.linkSync(remote.tokenFile, path.join(dir, 'aliased-token'));
  assert.throws(() => configuredCheckpoint(dir, { budgetCheckpoint: remote.config, requireBudgetCheckpoint: true }),
    /checkpoint.*link/i);
});

test('a witness-ahead torn restore is rejected without discarding potentially committed tail evidence', async t => {
  const remote = await witness(t);
  const dir = directory(t);
  const options = { budgetCheckpoint: remote.config, requireBudgetCheckpoint: true };
  const metrics = new MetricsCollector(dir, options);
  const oldAnchor = fs.readFileSync(metrics.executionBudget.anchorFile);
  metrics.recordUsage({ usage: { totalTokens: 13 } });
  const journal = fs.readFileSync(metrics.executionBudget.journalFile, 'utf8');
  const start = journal.lastIndexOf('\n', journal.length - 2) + 1;
  const torn = journal.slice(0, start + 20);
  fs.writeFileSync(metrics.executionBudget.journalFile, torn);
  fs.writeFileSync(metrics.executionBudget.anchorFile, oldAnchor);
  assert.throws(() => new MetricsCollector(dir, options), /checkpoint.*(ahead|history)/i);
  assert.equal(fs.readFileSync(metrics.executionBudget.journalFile, 'utf8'), torn);
});

test('HTTPS transport rejects redirects and oversized responses and bounds an unresponsive service', async t => {
  const remote = await witness(t, { faults: true });
  const dir = directory(t);
  const client = new RemoteBudgetCheckpoint({ ...remote.config, timeoutMs: 250 }, { projectDir: dir, required: true });
  for (const mode of ['redirect', 'oversized', 'stall']) {
    fs.writeFileSync(remote.faultFile, JSON.stringify({ mode }));
    const started = Date.now();
    assert.throws(() => client.lookup(), /checkpoint/i, mode);
    assert.ok(Date.now() - started < 5000, 'Transport must finish within the hard subprocess bound.');
    if (mode === 'redirect') assert.deepEqual(fs.readFileSync(remote.faultFile + '.requests', 'utf8').trim().split('\n'), ['/v1/checkpoint']);
    fs.rmSync(remote.faultFile);
  }
  // The 250 ms client above deliberately tests fault termination. Recovery is
  // an availability assertion, so use the ordinary fixture transport budget
  // rather than requiring a healthy TLS round trip to win that stress deadline.
  const recovered = new RemoteBudgetCheckpoint(remote.config, { projectDir: dir, required: true });
  assert.equal(recovered.lookup().generation, -1);
});
