const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile, spawnSync } = require('node:child_process');
const { promisify } = require('node:util');
const { TaskRepository } = require('../engine/persistence/task-repository');
const { WorkerPool } = require('../engine/runtime/worker-pool');
const { TaskRunner } = require('../engine/runtime/task-runner');
const { ExecutionCoordinator } = require('../engine/orchestrator/execution-coordinator');
const { LifecycleController } = require('../engine/orchestrator/lifecycle-controller');
const { writeArtifactSafely } = require('../cli/artifact-integrity-manager');
const { ToolRegistry } = require('../engine/registries/tool-registry');

const execFileAsync = promisify(execFile);
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

function workspace(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'asef-renewable-lease-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

test('lease renewal extends only the live owner and token, without reviving expired ownership', t => {
  const repository = new TaskRepository(workspace(t));
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  repository.upsertTask({ id: 'RENEW', status: 'RUNNING' });
  const first = repository.claimLease('RENEW', 'worker-a', 1000);
  now += 400;
  const renewed = repository.renewLease('RENEW', 'worker-a', first.fenceToken, 1000);
  assert.equal(renewed.renewed, true);
  assert.equal(renewed.lease.fenceToken, first.fenceToken);
  assert.equal(renewed.lease.acquiredAt, first.lease.acquiredAt);
  assert.equal(renewed.lease.expiresAtMs, first.lease.expiresAtMs + 400);
  const before = fs.readFileSync(repository.tasksFile, 'utf8');
  assert.equal(repository.renewLease('RENEW', 'worker-b', first.fenceToken, 1000).renewed, false);
  assert.equal(repository.renewLease('RENEW', 'worker-a', first.fenceToken + 1, 1000).renewed, false);
  assert.equal(fs.readFileSync(repository.tasksFile, 'utf8'), before);
  now = renewed.lease.expiresAtMs;
  assert.equal(repository.renewLease('RENEW', 'worker-a', first.fenceToken, 1000).renewed, false);
  assert.throws(() => repository.upsertTaskWithFence({ id: 'RENEW', status: 'COMPLETED' }, {
    workerId: 'worker-a', fenceToken: first.fenceToken
  }), /Fencing Violation/);
  assert.equal(repository.reclaimExpiredLeases().length, 1);
  const second = repository.claimLease('RENEW', 'worker-b', 1000);
  assert.equal(second.fenceToken, first.fenceToken + 1);
  assert.equal(repository.renewLease('RENEW', 'worker-a', first.fenceToken, 1000).renewed, false);
  assert.equal(repository.releaseLease('RENEW', 'worker-a', first.fenceToken), false);
  assert.equal(repository.verifyLease('RENEW', 'worker-b', second.fenceToken).valid, true);
  assert.throws(() => repository.renewLease('RENEW', 'worker-b', second.fenceToken, 0), /lease.*TTL/i);
});

test('fenced task updates cannot overwrite a renewal with a stale task snapshot', t => {
  const repository = new TaskRepository(workspace(t));
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const first = repository.claimLease('SNAPSHOT', 'worker', 1000);
  const snapshot = repository.getTask('SNAPSHOT');
  now += 200;
  const renewed = repository.renewLease('SNAPSHOT', 'worker', first.fenceToken, 1000);
  const saved = repository.upsertTaskWithFence({ ...snapshot, status: 'VERIFYING' }, {
    workerId: 'worker', fenceToken: first.fenceToken
  });
  assert.equal(saved.lease.expiresAtMs, renewed.lease.expiresAtMs);
  assert.equal(saved.fenceToken, first.fenceToken);
});

test('healthy tasks remain owned for several TTLs and complete under the original fence', { timeout: 15000 }, async t => {
  const directory = workspace(t);
  const repository = new TaskRepository(directory);
  const pool = new WorkerPool({ taskRepository: repository, concurrencyLimit: 1 });
  const runner = new TaskRunner({ taskRepository: repository, maxRetries: 0 });
  // Real filesystem commits on Windows can consume a subsecond lease. Keep
  // enough I/O headroom while still running for more than three whole TTLs.
  const task = { id: 'LONG', targetFiles: [], lease_ttl_ms: 1500 };
  let originalExpiry;
  const result = await pool.executeBatch([task], (item, workerId, leaseCtx) => {
    originalExpiry = leaseCtx.lease.expiresAtMs;
    return runner.runTask(item, async () => {
      await delay(5000);
      const fresh = new TaskRepository(directory);
      assert.equal(fresh.verifyLease(item.id, workerId, leaseCtx.fenceToken).valid, true);
      assert.ok(fresh.getTask(item.id).lease.expiresAtMs > originalExpiry + 2 * task.lease_ttl_ms);
      assert.equal(fresh.claimLease(item.id, 'contender', 1000).acquired, false);
      return { success: true, collectedFiles: [] };
    }, { workerId, fenceToken: leaseCtx.fenceToken, abortSignal: leaseCtx.signal,
      leaseGuard: leaseCtx.assertLeaseOwned });
  });
  assert.equal(result[0].success, true, result[0].error);
  assert.equal(repository.getTask(task.id).status, 'COMPLETED');
  assert.equal(repository.getTask(task.id).fenceToken, 1);
  assert.equal(repository.getTask(task.id).lease, null);
});

test('normal coordinator forwards lease cancellation and rejects stale generated artifacts', { timeout: 10000 }, async t => {
  const directory = workspace(t);
  const lifecycle = new LifecycleController(directory);
  lifecycle.initializePipeline({ projectId: 'lease-coordinator', problemStatement: 'Return a greeting.' });
  for (const state of ['ANALYZING', 'REQUIREMENTS_READY', 'ARCHITECTURE_READY', 'PLANNED']) lifecycle.transition(state);
  let coordinator;
  let signalWasAborted = false;
  let calls = 0;
  const outer = new AbortController();
  coordinator = new ExecutionCoordinator(directory, lifecycle, {
    backend: 'mock', trustedFixture: true, taskRetries: 0, maxReworkCycles: 0,
    executorFn: async ({ task, abortSignal }) => {
      calls++;
      assert.ok(abortSignal, 'Task cancellation must reach the provider execution boundary');
      const current = coordinator.taskRepo.getTask(task.id);
      assert.equal(coordinator.taskRepo.releaseLease(task.id, current.lease.owner, current.lease.fenceToken), true);
      assert.equal(coordinator.taskRepo.claimLease(task.id, 'replacement-worker', 10000).acquired, true);
      // Allow normal coordinator setup on slower filesystems, then synchronize
      // with ownership-loss cancellation rather than a guessed timer delay.
      await new Promise(resolve => {
        if (abortSignal.aborted) resolve();
        else abortSignal.addEventListener('abort', resolve, { once: true });
      });
      signalWasAborted = abortSignal.aborted;
      return { content: '```filepath:server.js\nmodule.exports = "stale";\n```', actualBackend: 'mock', isMock: false };
    }
  });
  t.mock.method(coordinator.approvalManager, 'checkOrRequestApproval', async () => ({ approved: true }));
  t.mock.method(coordinator.contextBuilder, 'buildPromptContext', () => ({ prompt: 'Fixture task', provenance: null }));
  await assert.rejects(coordinator.runImplementationAndVerification('Return a greeting.', {
    selectedStack: 'nodejs', recommendedSkills: []
  }, [{ id: 'COORDINATED', name: 'Greeting', assignedAgent: 'senior_builder', targetFiles: ['server.js'],
    dependsOn: [], lease_ttl_ms: 5000 }], { taskRetries: 0, maxReworkCycles: 0 }, outer), /Stale Worker Rejected|cancelled/);
  assert.equal(calls, 1);
  assert.equal(signalWasAborted, true);
  assert.equal(outer.signal.aborted, false);
  assert.equal(fs.existsSync(path.join(directory, 'server.js')), false);
  assert.equal(coordinator.taskRepo.getTask('COORDINATED').lease.owner, 'replacement-worker');
});

test('lease loss cancels a provider-slot waiter before dispatch, writes, or completion', { timeout: 10000 }, async t => {
  const directory = workspace(t);
  const repository = new TaskRepository(directory);
  const coordinator = new ExecutionCoordinator(directory, new LifecycleController(directory), {
    backend: 'mock', maxConcurrentPerProvider: 1
  });
  const pool = new WorkerPool({ taskRepository: repository, concurrencyLimit: 1 });
  await coordinator._acquireProviderSlot('fixture');
  const task = { id: 'WAITING', lease_ttl_ms: 450 };
  const started = Promise.withResolvers();
  let dispatches = 0;
  const batch = pool.executeBatch([task], async (item, workerId, leaseCtx) => {
    started.resolve({ workerId, leaseCtx });
    await coordinator._acquireProviderSlot('fixture', leaseCtx.signal);
    try {
      leaseCtx.assertLeaseOwned();
      dispatches++;
      fs.writeFileSync(path.join(directory, 'must-not-exist.js'), 'unsafe');
      repository.upsertTaskWithFence({ id: item.id, status: 'COMPLETED' }, { workerId, fenceToken: leaseCtx.fenceToken });
      return { success: true };
    } finally {
      coordinator._releaseProviderSlot('fixture');
    }
  });
  // Observe rejection immediately; do not leave an unhandled promise while replacing ownership.
  const outcome = batch.then(value => ({ value }), error => ({ error }));
  try {
    const { workerId, leaseCtx } = await started.promise;
    assert.ok(leaseCtx.signal instanceof AbortSignal);
    assert.equal(repository.releaseLease(task.id, workerId, leaseCtx.fenceToken), true);
    const replacement = repository.claimLease(task.id, 'replacement', 5000);
    const result = await outcome;
    assert.match(result.error?.message || '', /Stale Worker Rejected/);
    assert.equal(leaseCtx.signal.aborted, true);
    assert.equal(dispatches, 0);
    assert.equal(fs.existsSync(path.join(directory, 'must-not-exist.js')), false);
    assert.equal(coordinator.providerQueues.get('fixture').length, 0);
    const saved = repository.getTask(task.id);
    assert.equal(saved.lease.owner, 'replacement');
    assert.equal(saved.fenceToken, replacement.fenceToken);
    assert.notEqual(saved.status, 'COMPLETED');
  } finally {
    coordinator._releaseProviderSlot('fixture');
    await outcome;
  }
});

test('separate processes contend with a renewal and reject stale renewal after reclaim', { timeout: 15000 }, async t => {
  const directory = workspace(t);
  const repository = new TaskRepository(directory);
  const childFile = path.join(directory, 'lease-child.cjs');
  fs.writeFileSync(childFile, `
    const { TaskRepository } = require(${JSON.stringify(require.resolve('../engine/persistence/task-repository'))});
    const [directory, operation, workerId, token] = process.argv.slice(2);
    const repository = new TaskRepository(directory);
    const result = operation === 'renew'
      ? repository.renewLease('PROCESS', workerId, Number(token), 10000)
      : repository.claimLease('PROCESS', workerId, 10000);
    process.stdout.write(JSON.stringify(result));
  `);
  const child = async (operation, workerId, token = 0) => {
    const { stdout } = await execFileAsync(process.execPath, [childFile, directory, operation, workerId, String(token)], {
      timeout: 5000, windowsHide: true
    });
    return JSON.parse(stdout);
  };
  const first = repository.claimLease('PROCESS', 'owner', 10000);
  const [renewal, ...contenders] = await Promise.all([
    child('renew', 'owner', first.fenceToken),
    child('claim', 'other-a'), child('claim', 'other-b'), child('claim', 'other-c')
  ]);
  assert.equal(renewal.renewed, true);
  assert.ok(contenders.every(result => result.acquired === false));
  assert.equal(repository.getTask('PROCESS').fenceToken, first.fenceToken);
  assert.equal(repository.releaseLease('PROCESS', 'owner', first.fenceToken), true);
  const claims = await Promise.all([child('claim', 'other-a'), child('claim', 'other-b'), child('claim', 'other-c')]);
  assert.equal(claims.filter(result => result.acquired).length, 1);
  assert.equal(claims.find(result => result.acquired).fenceToken, first.fenceToken + 1);
  assert.equal((await child('renew', 'owner', first.fenceToken)).renewed, false);
});

test('a lease-held artifact commit excludes contenders and stale owners cannot overwrite it', { timeout: 10000 }, t => {
  const directory = workspace(t);
  const repository = new TaskRepository(directory);
  const owner = repository.claimLease('COMMIT', 'owner', 10000);
  const artifact = path.join(directory, 'owned.js');
  fs.writeFileSync(artifact, 'original');
  const childFile = path.join(directory, 'commit-contender.cjs');
  fs.writeFileSync(childFile, `
    const { TaskRepository } = require(${JSON.stringify(require.resolve('../engine/persistence/task-repository'))});
    const { JsonFilePersistenceAdapter } = require(${JSON.stringify(require.resolve('../engine/persistence/persistence-adapter'))});
    const directory = process.argv[2];
    const repository = new TaskRepository(directory, { adapter: new JsonFilePersistenceAdapter(directory, { timeoutMs: 150 }) });
    try { process.stdout.write(JSON.stringify(repository.claimLease('COMMIT', 'contender', 10000))); }
    catch (error) { process.stdout.write(JSON.stringify({ error: error.message })); }
  `);
  let contention;
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (source, destination) => {
    if (destination === artifact) {
      assert.equal(fs.readFileSync(artifact, 'utf8'), 'original', 'Target remains unchanged until the atomic rename');
      const result = spawnSync(process.execPath, [childFile, directory], { encoding: 'utf8', timeout: 3000, windowsHide: true });
      assert.equal(result.status, 0, result.stderr);
      contention = JSON.parse(result.stdout);
    }
    return rename(source, destination);
  });
  const leaseGuard = () => assert.equal(repository.verifyLease('COMMIT', 'owner', owner.fenceToken).valid, true);
  const commitWithLease = fn => repository.withLease('COMMIT', 'owner', owner.fenceToken, fn);
  const tools = new ToolRegistry(directory);
  tools.writeArtifact('builder', 'owned.js', 'committed', { leaseGuard, commitWithLease });
  assert.match(contention?.error || '', /Timed out waiting for lock/);
  assert.equal(fs.readFileSync(artifact, 'utf8'), 'committed');
  repository.releaseLease('COMMIT', 'owner', owner.fenceToken);
  const replacement = repository.claimLease('COMMIT', 'replacement', 10000);
  assert.throws(() => tools.writeArtifact('builder', 'owned.js', 'stale', { commitWithLease }), /Fencing Violation/);
  assert.equal(fs.readFileSync(artifact, 'utf8'), 'committed');
  assert.equal(repository.getTask('COMMIT').lease.fenceToken, replacement.fenceToken);
  let invoked = false;
  assert.throws(() => repository.withLease('COMMIT', 'replacement', replacement.fenceToken, async () => { invoked = true; }), /synchronous/i);
  assert.equal(invoked, false);
  assert.throws(() => repository.withLease('COMMIT', 'replacement', replacement.fenceToken, () => Promise.resolve()), /synchronous/i);
});

test('failed atomic artifact publication preserves prior bytes and removes its temporary file', t => {
  const directory = workspace(t);
  const artifact = path.join(directory, 'owned.js');
  fs.writeFileSync(artifact, 'original');
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (source, destination) => {
    if (destination === artifact) throw new Error('Injected atomic rename failure');
    return rename(source, destination);
  });
  assert.throws(() => writeArtifactSafely('owned.js', 'new content', directory), /Injected atomic rename failure/);
  assert.equal(fs.readFileSync(artifact, 'utf8'), 'original');
  assert.deepEqual(fs.readdirSync(directory), ['owned.js']);
});

test('lease expiry during temporary-file I/O prevents publication even without a separate leaseGuard', t => {
  const directory = workspace(t);
  const repository = new TaskRepository(directory);
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const owner = repository.claimLease('EXPIRE', 'owner', 1000);
  const artifact = path.join(directory, 'owned.js');
  fs.writeFileSync(artifact, 'original');
  const write = fs.writeFileSync;
  t.mock.method(fs, 'writeFileSync', (file, ...args) => {
    const result = write(file, ...args);
    if (typeof file === 'number') now = owner.lease.expiresAtMs;
    return result;
  });
  assert.throws(() => writeArtifactSafely('owned.js', 'expired', directory, {
    commitWithLease: fn => repository.withLease('EXPIRE', 'owner', owner.fenceToken, fn)
  }), /Fencing Violation.*expired/);
  assert.equal(fs.readFileSync(artifact, 'utf8'), 'original');
  assert.ok(fs.readdirSync(directory).every(name => !name.endsWith('.tmp')));
});

test('batch cancellation during temporary-file I/O prevents publication through the commit boundary', async t => {
  const directory = workspace(t);
  const repository = new TaskRepository(directory);
  const pool = new WorkerPool({ taskRepository: repository });
  const controller = new AbortController();
  const artifact = path.join(directory, 'owned.js');
  fs.writeFileSync(artifact, 'original');
  const write = fs.writeFileSync;
  t.mock.method(fs, 'writeFileSync', (file, ...args) => {
    const result = write(file, ...args);
    if (typeof file === 'number') controller.abort(new Error('Injected batch cancellation'));
    return result;
  });
  await assert.rejects(pool.executeBatch([{ id: 'CANCEL' }], (_task, _workerId, leaseCtx) => {
    writeArtifactSafely('owned.js', 'cancelled', directory, { commitWithLease: leaseCtx.withLease });
    return { success: true };
  }, { abortSignal: controller.signal }), /Injected batch cancellation/);
  assert.equal(fs.readFileSync(artifact, 'utf8'), 'original');
  assert.ok(fs.readdirSync(directory).every(name => !name.endsWith('.tmp')));
});

test('heartbeat failure aborts work, stops renewal, and releases transient execution for recovery', { timeout: 10000 }, async t => {
  const directory = workspace(t);
  const repository = new TaskRepository(directory);
  repository.upsertTask({ id: 'HEARTBEAT', status: 'RUNNING' });
  let renewals = 0;
  t.mock.method(repository, 'renewLease', () => { renewals++; throw new Error('Injected persistence failure'); });
  const pool = new WorkerPool({ taskRepository: repository });
  await assert.rejects(pool.executeBatch([{ id: 'HEARTBEAT', lease_ttl_ms: 450 }], async (_task, _workerId, leaseCtx) => {
    await new Promise((resolve, reject) => leaseCtx.signal.addEventListener('abort', () => reject(leaseCtx.signal.reason), { once: true }));
  }), /Stale Worker Rejected.*Injected persistence failure/);
  assert.equal(repository.getTask('HEARTBEAT').lease, null);
  assert.equal(repository.getTask('HEARTBEAT').status, 'READY');
  await delay(200);
  assert.equal(renewals, 1);
});
