const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { spawn, spawnSync } = require('node:child_process');
const { LifecycleController, PIPELINE_STATES } = require('../engine/orchestrator/lifecycle-controller');
const { AutonomousOrchestrator } = require('../engine/orchestrator/pipeline-manager');
const { MetricsCollector } = require('../engine/observability/metrics-collector');
const { FileLock } = require('../engine/persistence/persistence-adapter');

function workspace(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'asef-control-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('recovery reconstructs progress and obligations from the journal instead of an ahead snapshot', t => {
  const dir = workspace(t);
  const lifecycle = new LifecycleController(dir);
  lifecycle.initializePipeline({ projectId: 'recovery', problemStatement: 'Build a greeting service.' });
  lifecycle.transition(PIPELINE_STATES.ANALYZING, 'Start analysis', 0);
  lifecycle.markStageCompleted(0, ['00_problem_statement.md']);
  const snapshot = lifecycle.getState();
  snapshot.lifecycleState = 'COMPLETED';
  snapshot.currentStageIndex = 7;
  snapshot.stages.forEach(stage => { stage.status = 'COMPLETED'; });
  snapshot.reworkCount = snapshot.deploymentReworkCount = snapshot.verificationReworkCount = 99;
  snapshot.planDigest = 'unrecorded';
  snapshot.plannedTasks = [{ task_id: 'UNRECORDED' }];
  snapshot.pendingCandidateRework = { cycle: 99 };
  snapshot.releaseReference = { artifactDigest: 'unrecorded' };
  snapshot.verifiedSourceTreeHash = 'unrecorded';
  fs.writeFileSync(lifecycle.pipelineRepo.stateFile, JSON.stringify(snapshot));

  const state = new LifecycleController(dir).recoverIfInterrupted().state;
  assert.equal(state.lifecycleState, 'PAUSED');
  assert.equal(state.pausedFromState, 'ANALYZING');
  assert.equal(state.currentStageIndex, 1);
  assert.equal(state.stages[0].status, 'COMPLETED');
  assert.equal(state.stages[1].status, 'IN_PROGRESS');
  assert.equal(state.stages[5].status, 'PENDING');
  assert.equal(state.reworkCount, 0);
  assert.equal(state.deploymentReworkCount, 0);
  assert.equal(state.verificationReworkCount, 0);
  for (const key of ['planDigest', 'plannedTasks', 'pendingCandidateRework', 'releaseReference', 'verifiedSourceTreeHash']) {
    assert.equal(state[key], undefined, key);
  }
});

test('an interrupted billed invocation cannot be released as unsent work', t => {
  const metrics = new MetricsCollector(workspace(t), { tokenBudget: 100, costBudgetUsd: 1 });
  const reserved = metrics.reserveBudget({ estimatedTokens: 80, estimatedCostUsd: 0.5,
    invocation: { provider: 'fixture', model: 'fixed' } });
  metrics.markDispatched(reserved.reservationId);
  assert.throws(() => metrics.releaseReservation(reserved.reservationId), /dispatched|uncertain/i);
  metrics.markUncertain(reserved.reservationId, { reason: 'Lost response' });
  assert.throws(() => metrics.releaseReservation(reserved.reservationId), /dispatched|uncertain/i);
  assert.throws(() => metrics.releaseReservation(reserved.reservationId, { usage: { totalTokens: 50 }, costUsd: 0.2 }), /complete usage/i);
  assert.throws(() => metrics.releaseReservation(reserved.reservationId, {
    usage: { promptTokens: 30, completionTokens: 20, totalTokens: 50 }
  }), /explicit cost/i);
  assert.equal(metrics.checkBudget().reservedTokens, 80);
  assert.equal(metrics.reconcileInvocation(reserved.reservationId, 50, 0.2), true);
  assert.equal(metrics.checkBudget().tokensUsed, 50);
});

test('budget settlement rejects negative or contradictory usage without clearing its reservation', t => {
  const metrics = new MetricsCollector(workspace(t), { tokenBudget: 100, costBudgetUsd: 1 });
  const reserved = metrics.reserveBudget({ estimatedTokens: 80, estimatedCostUsd: 0.5 });
  for (const actual of [
    { usage: { totalTokens: -1 }, costUsd: 0.1 },
    { usage: { promptTokens: 10, completionTokens: 20, totalTokens: 5 }, costUsd: 0.1 },
    { usage: { totalTokens: 5 }, costUsd: -0.5 }
  ]) assert.throws(() => metrics.releaseReservation(reserved.reservationId, actual), /usage|cost/i);
  assert.equal(metrics.checkBudget().reservedTokens, 80);
  assert.equal(metrics.checkBudget().tokensUsed, 0);
});

test('a zero token cap refuses paid reservations and corrupt accounting fails closed', t => {
  const dir = workspace(t);
  const metrics = new MetricsCollector(dir, { tokenBudget: 0 });
  assert.equal(metrics.reserveBudget({ estimatedTokens: 1 }).allowed, false);
  const data = JSON.parse(fs.readFileSync(metrics.metricsFile, 'utf8'));
  data.reservedTokens = -1;
  fs.writeFileSync(metrics.metricsFile, JSON.stringify(data));
  assert.throws(() => new MetricsCollector(dir), /budget|reservation/i);
});

test('an old live process lock is retained and a crashed owner is reclaimed', t => {
  const dir = workspace(t);
  const lockPath = path.join(dir, 'control.lock');
  const modulePath = require.resolve('../engine/persistence/persistence-adapter');
  const lock = new FileLock(lockPath);
  lock.acquire();
  try {
    const owner = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
    fs.writeFileSync(lockPath, JSON.stringify({ ...owner, acquiredAt: Date.now() - 60000 }));
    const contender = spawnSync(process.execPath, ['-e', `
      const { FileLock } = require(process.argv[1]);
      const lock = new FileLock(process.argv[2], { staleMs: 10, timeoutMs: 75 });
      try { lock.withLock(() => process.stdout.write('stolen')); }
      catch (error) { if (!/Timed out/.test(error.message)) throw error; process.stdout.write('blocked'); }
    `, modulePath, lockPath], { encoding: 'utf8', timeout: 10000 });
    assert.equal(contender.status, 0, contender.stderr);
    assert.equal(contender.stdout, 'blocked');
    assert.equal(JSON.parse(fs.readFileSync(lockPath, 'utf8')).token, owner.token);
  } finally { lock.release(); }

  const abandoned = spawnSync(process.execPath, ['-e', `
    const { FileLock } = require(process.argv[1]);
    new FileLock(process.argv[2]).acquire();
  `, modulePath, lockPath], { encoding: 'utf8', timeout: 10000 });
  assert.equal(abandoned.status, 0, abandoned.stderr);
  new FileLock(lockPath, { timeoutMs: 75 }).withLock(() => {
    assert.equal(JSON.parse(fs.readFileSync(lockPath, 'utf8')).pid, process.pid);
  });
  assert.equal(fs.existsSync(lockPath), false);
});

test('malformed execution control cannot be reclaimed as an idle workspace', t => {
  const lifecycle = new LifecycleController(workspace(t));
  fs.mkdirSync(path.dirname(lifecycle.controlFile), { recursive: true });
  fs.writeFileSync(lifecycle.controlFile, '{"owner":');
  assert.throws(() => lifecycle.claimExecution(true), /control.*malformed/i);
  assert.equal(fs.readFileSync(lifecycle.controlFile, 'utf8'), '{"owner":');
});

test('a displaced execution owner cannot append its next stage transition', async t => {
  const orchestrator = new AutonomousOrchestrator(workspace(t), { backend: 'mock' });
  let release;
  const held = new Promise(resolve => { release = resolve; });
  const run = orchestrator._withExecution(async () => {
    orchestrator.lifecycle.initializePipeline({ projectId: 'fence' });
    await held;
    orchestrator.lifecycle.transition(PIPELINE_STATES.ANALYZING, 'An obsolete owner must not commit');
  });
  const replacement = { owner: { id: 'replacement-owner', pid: process.pid }, request: null };
  fs.writeFileSync(orchestrator.lifecycle.controlFile, JSON.stringify(replacement));
  release();
  await assert.rejects(run, /ownership changed/i);
  assert.equal(orchestrator.lifecycle.eventStore.readVerified().some(event => event.type === 'STATE_ANALYZING'), false);
  assert.deepEqual(orchestrator.lifecycle.readControl(), replacement);
});

test('two stale reapers cannot unlink a newly acquired live owner', { timeout: 15000 }, async t => {
  const dir = workspace(t);
  const lockPath = path.join(dir, 'reaper.lock');
  const modulePath = require.resolve('../engine/persistence/persistence-adapter');
  const abandoned = spawnSync(process.execPath, ['-e', `
    const { FileLock } = require(process.argv[1]); new FileLock(process.argv[2]).acquire();
  `, modulePath, lockPath], { encoding: 'utf8', timeout: 10000 });
  assert.equal(abandoned.status, 0, abandoned.stderr);
  const deadPid = JSON.parse(fs.readFileSync(lockPath, 'utf8')).pid;
  const script = `
    const fs = require('node:fs'); const path = require('node:path');
    const { FileLock } = require(process.argv[1]);
    const [lockPath, dir, role, stalePid] = process.argv.slice(2);
    const wait = new Int32Array(new SharedArrayBuffer(4));
    const file = name => path.join(dir, name + '-' + role);
    const nativeKill = process.kill; let observed = false;
    process.kill = (pid, signal) => {
      if (pid === Number(stalePid) && !observed) {
        observed = true;
        fs.writeFileSync(file('observed'), 'old owner read');
        while (!fs.existsSync(file('continue'))) Atomics.wait(wait, 0, 0, 10);
      }
      return nativeKill(pid, signal);
    };
    try {
      new FileLock(lockPath, { timeoutMs: 350 }).withLock(() => {
        fs.writeFileSync(file('held'), 'acquired');
        if (role === 'A') while (!fs.existsSync(file('finish'))) Atomics.wait(wait, 0, 0, 10);
      });
    } catch (error) {
      if (role !== 'B' || !/Timed out/.test(error.message)) throw error;
      fs.writeFileSync(file('blocked'), 'retained the live owner');
    }
  `;
  const children = ['A', 'B'].map(role => {
    const child = spawn(process.execPath, ['-e', script, modulePath, lockPath, dir, role, String(deadPid)],
      { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', chunk => { stderr += chunk; });
    const exited = new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', (code, signal) => resolve({ code, signal, stderr }));
    });
    return { child, exited };
  });
  t.after(async () => {
    for (const { child } of children) if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await Promise.all(children.map(item => item.exited));
  });
  const until = async filename => {
    const deadline = Date.now() + 6000;
    while (!fs.existsSync(path.join(dir, filename))) {
      assert.ok(Date.now() < deadline, 'Timed out waiting for ' + filename);
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  };
  await Promise.all(['observed-A', 'observed-B'].map(until));
  fs.writeFileSync(path.join(dir, 'continue-A'), 'go');
  await until('held-A');
  const liveOwner = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
  fs.writeFileSync(path.join(dir, 'continue-B'), 'go');
  const contender = await children[1].exited;
  assert.equal(contender.code, 0, contender.stderr);
  assert.equal(fs.existsSync(path.join(dir, 'held-B')), false, 'The second stale observer stole the new lock.');
  assert.equal(fs.existsSync(path.join(dir, 'blocked-B')), true);
  assert.equal(JSON.parse(fs.readFileSync(lockPath, 'utf8')).token, liveOwner.token);
  fs.writeFileSync(path.join(dir, 'finish-A'), 'go');
  const first = await children[0].exited;
  assert.equal(first.code, 0, first.stderr);
});

test('a crashed reaper is recovered through its own exclusive successor gate', t => {
  const dir = workspace(t);
  const lockPath = path.join(dir, 'reaper-crash.lock');
  const modulePath = require.resolve('../engine/persistence/persistence-adapter');
  const orphan = spawnSync(process.execPath, ['-e', `
    const { FileLock } = require(process.argv[1]); new FileLock(process.argv[2]).acquire();
  `, modulePath, lockPath], { encoding: 'utf8', timeout: 10000 });
  assert.equal(orphan.status, 0, orphan.stderr);
  const reaper = spawnSync(process.execPath, ['-e', `
    const fs = require('node:fs'); const { FileLock } = require(process.argv[1]);
    const unlink = fs.unlinkSync;
    fs.unlinkSync = filename => { if (filename === process.argv[2]) process.exit(111); return unlink(filename); };
    new FileLock(process.argv[2]).acquire();
  `, modulePath, lockPath], { encoding: 'utf8', timeout: 10000 });
  assert.equal(reaper.status, 111, reaper.stderr);
  assert.ok(fs.readdirSync(dir).some(name => name.includes('.reap-')));
  new FileLock(lockPath).withLock(() => {
    assert.equal(JSON.parse(fs.readFileSync(lockPath, 'utf8')).pid, process.pid);
  });
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('process-local reentrancy rejects a replaced on-disk lock', t => {
  const lockPath = path.join(workspace(t), 'reentrant.lock');
  const lock = new FileLock(lockPath);
  lock.acquire();
  try {
    fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, token: 'replacement', acquiredAt: Date.now() }));
    assert.throws(() => new FileLock(lockPath).acquire(), /ownership changed.*reentrant/i);
  } finally { lock.release(); }
  assert.equal(JSON.parse(fs.readFileSync(lockPath, 'utf8')).token, 'replacement');
});
