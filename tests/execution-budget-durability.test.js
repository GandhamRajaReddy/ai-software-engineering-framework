const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test } = require('node:test');
const { MetricsCollector } = require('../engine/observability/metrics-collector');
const { TaskRepository } = require('../engine/persistence/task-repository');
const { WorkerPool } = require('../engine/runtime/worker-pool');
const { TaskRunner } = require('../engine/runtime/task-runner');

function workspace(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'asef-budget-authority-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const limits = { taskRetries: 1, maxReworkCycles: 1, tokenBudget: 100, costBudgetUsd: 1, wallClockMs: 60000 };

test('deleting metrics projection preserves spent usage and uncertain reservations', t => {
  const dir = workspace(t);
  let metrics = new MetricsCollector(dir, limits);
  metrics.recordUsage({ usage: { totalTokens: 20 }, costUsd: 0.2 });
  const reservation = metrics.reserveBudget({ estimatedTokens: 70, estimatedCostUsd: 0.7,
    invocation: { provider: 'fixture', model: 'fixed' } });
  metrics.markDispatched(reservation.reservationId);
  fs.rmSync(metrics.metricsFile);
  metrics = new MetricsCollector(dir, limits);
  metrics.recoverInvocations();
  assert.equal(metrics.data.tokens.totalTokens, 20);
  assert.equal(metrics.data.reservedTokens, 70);
  assert.equal(metrics.data.reservations[reservation.reservationId].status, 'UNCERTAIN');
  assert.equal(metrics.reserveBudget({ estimatedTokens: 11 }).allowed, false);
});

test('missing budget authority and legacy counters cannot silently initialize a new allowance', t => {
  const dir = workspace(t);
  const metrics = new MetricsCollector(dir);
  metrics.recordUsage({ usage: { totalTokens: 3 } });
  fs.rmSync(path.join(dir, '.asef', 'execution-budget.jsonl'));
  assert.throws(() => new MetricsCollector(dir), /budget.*(missing|incomplete)|authority/i);
  const legacy = workspace(t);
  fs.mkdirSync(path.join(legacy, '.asef'));
  fs.writeFileSync(path.join(legacy, '.asef', 'metrics.json'), JSON.stringify(metrics.data));
  assert.throws(() => new MetricsCollector(legacy), /legacy|authority|migration/i);
});

test('a real controller crash after journal commit cannot erase consumed tokens', t => {
  const dir = workspace(t);
  const child = spawnSync(process.execPath, ['-e', `
    const fs = require('node:fs');
    const { MetricsCollector } = require(process.argv[1]);
    const metrics = new MetricsCollector(process.argv[2]);
    const rename = fs.renameSync;
    fs.renameSync = (from, to) => {
      if (to === metrics.metricsFile) process.exit(23);
      return rename(from, to);
    };
    metrics.recordUsage({usage:{totalTokens:77},costUsd:0.7});
  `, require.resolve('../engine/observability/metrics-collector'), dir], { encoding: 'utf8', timeout: 10000 });
  assert.equal(child.status, 23, child.stderr);
  assert.equal(new MetricsCollector(dir).data.tokens.totalTokens, 77);
});

test('crash during final task attempt and task snapshot deletion do not reset retries', async t => {
  const dir = workspace(t);
  const child = spawnSync(process.execPath, ['-e', `
    const fs = require('node:fs');
    const path = require('node:path');
    const root = process.argv[1], dir = process.argv[2];
    const { TaskRepository } = require(path.join(root,'engine/persistence/task-repository'));
    const { WorkerPool } = require(path.join(root,'engine/runtime/worker-pool'));
    const { TaskRunner } = require(path.join(root,'engine/runtime/task-runner'));
    const repo = new TaskRepository(dir);
    const runner = new TaskRunner({taskRepository:repo,maxRetries:1,baseBackoffMs:1});
    new WorkerPool({taskRepository:repo}).executeBatch([{id:'task',targetFiles:[]}], (task, workerId, lease) =>
      runner.runTask(task, async (_, context) => {
        fs.appendFileSync(path.join(dir,'attempts.txt'), context.attempt+'\\n');
        if(context.attempt===1) throw new Error('Retry required');
        process.exit(24);
      }, {workerId,fenceToken:lease.fenceToken,executionEpoch:'0:0'}));
  `, path.resolve(__dirname, '..'), dir], { encoding: 'utf8', timeout: 10000 });
  assert.equal(child.status, 24, child.stderr);
  fs.rmSync(path.join(dir, '.asef', 'tasks.json'));
  const repo = new TaskRepository(dir);
  const runner = new TaskRunner({ taskRepository: repo, maxRetries: 1 });
  let calls = 0;
  const [result] = await new WorkerPool({ taskRepository: repo }).executeBatch([{ id: 'task', targetFiles: [] }],
    (task, workerId, lease) => runner.runTask(task, async () => { calls++; return { success: true }; },
      { workerId, fenceToken: lease.fenceToken, executionEpoch: '0:0' }));
  assert.equal(calls, 0);
  assert.equal(result.success, false);
  assert.match(result.error, /attempt.*(exhausted|limit)|retry.*(exhausted|limit)/i);
  assert.deepEqual(fs.readFileSync(path.join(dir, 'attempts.txt'), 'utf8').trim().split('\n'), ['1', '2']);
});

test('run deadlines, retry policy and rework counts remain fixed after restart and projection loss', t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const dir = workspace(t);
  let metrics = new MetricsCollector(dir, limits);
  metrics.admitRun({ ...limits, wallClockMs: 40 });
  metrics.claimRework('verification', 1);
  metrics.claimRework('verification', 1); // same durable transition is idempotent
  fs.rmSync(metrics.metricsFile);
  metrics = new MetricsCollector(dir, limits);
  assert.equal(metrics.reworkCount('verification'), 1);
  assert.throws(() => metrics.claimRework('verification', 2), /rework.*(limit|exhausted)/i);
  assert.throws(() => metrics.admitRun({ ...limits, wallClockMs: 40, taskRetries: 9 }), /policy|limit/i);
  now += 60;
  assert.throws(() => new MetricsCollector(dir, limits).assertRunActive(), /WALL_CLOCK|deadline/i);
});

test('tiny positive reservations and repeated costs are not rounded out of the cap', t => {
  const metrics = new MetricsCollector(workspace(t), { tokenBudget: 100, costBudgetUsd: 0.0000001 });
  assert.equal(metrics.reserveBudget({ estimatedCostUsd: 0.00000049 }).allowed, false);
  assert.equal(metrics.reserveBudget({ estimatedCostUsd: 0.00000004 }).allowed, true);
  assert.equal(metrics.reserveBudget({ estimatedCostUsd: 0.00000004 }).allowed, true);
  assert.equal(metrics.reserveBudget({ estimatedCostUsd: 0.00000004 }).allowed, false);
});

test('journal commit survives a real crash before advancing its anchor', t => {
  const dir = workspace(t);
  const child = spawnSync(process.execPath, ['-e', `
    const fs = require('node:fs');
    const { MetricsCollector } = require(process.argv[1]);
    const metrics = new MetricsCollector(process.argv[2]);
    const rename = fs.renameSync;
    fs.renameSync = (from, to) => {
      if (to === metrics.executionBudget.anchorFile) process.exit(25);
      return rename(from, to);
    };
    metrics.recordUsage({usage:{totalTokens:41},costUsd:0.4});
  `, require.resolve('../engine/observability/metrics-collector'), dir], { encoding: 'utf8', timeout: 10000 });
  assert.equal(child.status, 25, child.stderr);
  assert.equal(new MetricsCollector(dir).data.tokens.totalTokens, 41);
});

test('only an uncommitted torn tail is recoverable; committed truncation and tampering fail closed', t => {
  const dir = workspace(t);
  const metrics = new MetricsCollector(dir);
  metrics.recordUsage({ usage: { totalTokens: 7 } });
  const journal = metrics.executionBudget.journalFile;
  const valid = fs.readFileSync(journal, 'utf8');
  fs.appendFileSync(journal, '{"version":1,"sequence":');
  assert.equal(new MetricsCollector(dir).data.tokens.totalTokens, 7);
  assert.equal(fs.readFileSync(journal, 'utf8'), valid);
  const records = valid.trimEnd().split('\n');
  fs.writeFileSync(journal, records.slice(0, -1).join('\n') + '\n');
  assert.throws(() => new MetricsCollector(dir), /missing committed|authority/i);
  fs.writeFileSync(journal, valid.replace('"totalTokens":7', '"totalTokens":0'));
  assert.throws(() => new MetricsCollector(dir), /authentication|journal/i);
});

test('an admitted run cannot recreate all missing budget authority files from a surviving snapshot or journal', t => {
  const dir = workspace(t);
  const metrics = new MetricsCollector(dir, limits);
  metrics.admitRun(limits);
  fs.writeFileSync(path.join(dir, '.asef', 'events.jsonl'), JSON.stringify({
    type: 'PIPELINE_CREATED', payload: { manifest: { intent: { runPolicy: { executionBudgetVersion: 1 } } } }
  }) + '\n');
  for (const file of [metrics.metricsFile, metrics.executionBudget.journalFile,
    metrics.executionBudget.anchorFile, metrics.executionBudget.keyFile]) fs.rmSync(file);
  assert.throws(() => new MetricsCollector(dir), /missing.*authority/i);
});

test('stage dispatch allowance survives controller exit and deadline cannot be extended by a fresh collector', t => {
  const dir = workspace(t);
  const child = spawnSync(process.execPath, ['-e', `
    const { MetricsCollector } = require(process.argv[1]);
    const metrics = new MetricsCollector(process.argv[2], ${JSON.stringify(limits)});
    metrics.admitRun(${JSON.stringify(limits)});
    metrics.claimStageAttempt('1:requirements');
    metrics.claimStageAttempt('1:requirements');
    process.exit(26);
  `, require.resolve('../engine/observability/metrics-collector'), dir], { encoding: 'utf8', timeout: 10000 });
  assert.equal(child.status, 26, child.stderr);
  const metrics = new MetricsCollector(dir);
  assert.throws(() => metrics.claimStageAttempt('1:requirements'), /attempt.*exhausted/i);
  assert.throws(() => metrics.claimStageAttempt('1:requirements', 'invented-epoch'), /epoch.*authority/i);
  assert.throws(() => metrics.admitRun({ ...limits, wallClockMs: 120000 }), /policy/i);
  assert.equal(metrics.tokenBudget, limits.tokenBudget);
  assert.equal(metrics.costBudgetUsd, limits.costBudgetUsd);
});

test('rework metrics are counted exactly once and cached counters cannot reset authority', t => {
  const dir = workspace(t);
  const metrics = new MetricsCollector(dir, limits);
  metrics.admitRun(limits);
  metrics.claimRework('verification', 1);
  metrics.claimRework('verification', 1);
  metrics.claimRework('deployment', 1);
  const stale = { ...metrics.data, reworkCycles: 0 };
  fs.writeFileSync(metrics.metricsFile, JSON.stringify(stale));
  assert.equal(new MetricsCollector(dir).data.reworkCycles, 2);
  assert.equal(MetricsCollector.readAuthority(dir).reworkCycles, 2);
});

test('completed task projection is rebuilt from authenticated completion without another execution', async t => {
  const dir = workspace(t);
  const repo = new TaskRepository(dir);
  let calls = 0;
  const task = { id: 'completed-task', name: 'Build output', targetFiles: ['output.js'], expected_artifacts: ['output.js'] };
  const runner = () => new TaskRunner({ taskRepository: repo, maxRetries: 0,
    independentVerifier: { verifyTask: async () => ({ passed: true }) } });
  const run = () => new WorkerPool({ taskRepository: repo }).executeBatch([task], (item, workerId, lease) =>
    runner().runTask(item, async () => {
      calls++;
      fs.writeFileSync(path.join(dir, 'output.js'), 'module.exports = 7;\n');
      return { success: true, collectedFiles: ['output.js'] };
    }, { workerId, fenceToken: lease.fenceToken }));
  assert.equal((await run())[0].success, true);
  fs.rmSync(repo.tasksFile);
  const replay = (await run())[0];
  assert.equal(replay.idempotentReplay, true);
  assert.equal(calls, 1);
  assert.equal(repo.getTask(task.id).status, 'COMPLETED');
});

test('post-completion projection and telemetry failures require recovery without another attempt', async t => {
  for (const boundary of ['projection', 'telemetry']) await t.test(boundary, async nested => {
    const dir = workspace(nested);
    const repo = new TaskRepository(dir);
    const metrics = new MetricsCollector(dir);
    let calls = 0;
    let interrupted = false;
    const originalUpdate = repo.upsertTaskWithFence.bind(repo);
    repo.upsertTaskWithFence = (record, lease) => {
      if (boundary === 'projection' && record.status === 'COMPLETED' && !interrupted) {
        interrupted = true;
        throw Object.assign(new Error('Injected completed projection EIO'), { code: 'EIO' });
      }
      return originalUpdate(record, lease);
    };
    const originalOutcome = metrics.recordTaskOutcome.bind(metrics);
    metrics.recordTaskOutcome = outcome => {
      if (boundary === 'telemetry' && outcome.success && !interrupted) {
        interrupted = true;
        throw Object.assign(new Error('Injected completion telemetry EIO'), { code: 'EIO' });
      }
      return originalOutcome(outcome);
    };
    const task = { id: 'committed-task', name: 'Build output', targetFiles: ['output.js'], expected_artifacts: ['output.js'] };
    const run = () => new WorkerPool({ taskRepository: repo }).executeBatch([task], (item, workerId, lease) => {
      const runner = new TaskRunner({ taskRepository: repo, metricsCollector: metrics, maxRetries: 1,
        independentVerifier: { verifyTask: async () => ({ passed: true }) } });
      return runner.runTask(item, async () => {
        calls++;
        fs.writeFileSync(path.join(dir, 'output.js'), 'module.exports = 7;\n');
        return { success: true, collectedFiles: ['output.js'] };
      }, { workerId, fenceToken: lease.fenceToken });
    });
    await assert.rejects(run(), error => error.code === 'TASK_COMMIT_RECOVERY_REQUIRED');
    assert.equal(calls, 1);
    assert.equal(Object.values(metrics.executionBudget.read().attempts)[0].claimed, 1);
    const replay = (await run())[0];
    assert.equal(replay.idempotentReplay, true);
    assert.equal(calls, 1);
    assert.equal(repo.getTask(task.id).status, 'COMPLETED');
  });
});
