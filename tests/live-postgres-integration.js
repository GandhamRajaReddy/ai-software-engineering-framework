/**
 * Live Multi-Process PostgreSQL Integration Test for ASEF Control Plane
 * Exercises real PostgreSQL concurrency, row/advisory locking, lease expiry,
 * fencing-token rejection, and AutonomousOrchestrator sync/flush across
 * genuinely separate OS Node processes.
 *
 * Runs actively when DATABASE_URL and `pg` are available (e.g., CI service).
 * Exits cleanly with status 0 if PostgreSQL / `pg` is not provisioned locally.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const { spawn } = require('child_process');

function loadPg() {
  try {
    return require('pg');
  } catch (e) {
    try {
      const resolved = require.resolve('pg', {
        paths: [
          process.cwd(),
          path.join(__dirname, '..', 'examples', 'saas-url-shortener', 'node_modules')
        ]
      });
      return require(resolved);
    } catch (e2) {
      return null;
    }
  }
}

async function runWorker() {
  const mode = process.argv[2];
  const projectId = process.argv[3];
  const workerId = process.argv[4];
  const pgLib = loadPg();
  const { PostgresPersistenceAdapter } = require('../engine/persistence/persistence-adapter');
  const pool = new pgLib.Pool({ connectionString: process.env.DATABASE_URL });
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'asef-pg-worker-'));
  const adapter = new PostgresPersistenceAdapter(tmpDir, { projectId, pool });

  try {
    if (mode === '--worker-claim') {
      const taskId = process.argv[5];
      const ttlMs = parseInt(process.argv[6] || '450', 10);
      const res = await adapter.claimLeaseTransactional(projectId, taskId, workerId, ttlMs);
      console.log(JSON.stringify({ workerId, res }));
    } else if (mode === '--worker-events') {
      const count = parseInt(process.argv[5] || '5', 10);
      const appended = [];
      for (let i = 0; i < count; i++) {
        const ev = await adapter.appendEventTransactional(projectId, {
          type: 'TASK_PROGRESS',
          pipelineState: 'EXECUTING',
          stageIndex: 4,
          actor: workerId,
          idempotencyKey: `${workerId}-ev-${i}`,
          payload: { workerId, seqIndex: i }
        });
        appended.push(ev.event.sequence);
      }
      console.log(JSON.stringify({ workerId, appended }));
    }
  } finally {
    await pool.end();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function spawnWorkerProcess(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [__filename, ...args], {
      env: process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: false
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', d => { stdout += d.toString(); });
    child.stderr.on('data', d => { stderr += d.toString(); });
    child.on('close', code => {
      if (code !== 0) {
        reject(new Error(`Worker ${args.join(' ')} exited ${code}: ${stderr || stdout}`));
        return;
      }
      const lines = stdout.trim().split(/\r?\n/).filter(Boolean);
      resolve(JSON.parse(lines[lines.length - 1]));
    });
  });
}

async function runSuite() {
  if (!process.env.DATABASE_URL) {
    console.log('[live-postgres-integration] Skipping (DATABASE_URL not set).');
    return;
  }
  const pgLib = loadPg();
  if (!pgLib) {
    console.log('[live-postgres-integration] Skipping (`pg` driver unavailable).');
    return;
  }

  const { PostgresPersistenceAdapter } = require('../engine/persistence/persistence-adapter');
  const { AutonomousOrchestrator, PIPELINE_STATES } = require('../engine/orchestrator/pipeline-manager');

  const pool = new pgLib.Pool({ connectionString: process.env.DATABASE_URL });
  const dir1 = fs.mkdtempSync(path.join(os.tmpdir(), 'asef-pg-main-1-'));
  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'asef-pg-main-2-'));
  const projectId = `pg-live-${Date.now()}`;

  try {
    const adapter = new PostgresPersistenceAdapter(dir1, { projectId, pool });
    await adapter.ensureSchema();

    // 1. Multi-process brand-new task claim race across 2 separate OS Node processes
    const taskId = 'TASK-RACE-001';
    const [w1, w2] = await Promise.all([
      spawnWorkerProcess(['--worker-claim', projectId, 'proc-worker-A', taskId, '350']),
      spawnWorkerProcess(['--worker-claim', projectId, 'proc-worker-B', taskId, '350'])
    ]);
    const winners = [w1, w2].filter(w => w.res.acquired);
    const losers = [w1, w2].filter(w => !w.res.acquired);
    assert.equal(winners.length, 1, `Exactly one OS process must win first-time lease claim: ${JSON.stringify([w1, w2])}`);
    assert.equal(losers.length, 1);

    const winner = winners[0];
    const loser = losers[0];

    // 2. Lease expiry reclaim + stale worker fencing violation
    await new Promise(r => setTimeout(r, 450));
    const reclaimed = await adapter.reclaimExpiredLeasesTransactional(projectId);
    assert.equal(reclaimed.length, 1);

    const reclaimByLoser = await adapter.claimLeaseTransactional(projectId, taskId, loser.workerId, 5000);
    assert.equal(reclaimByLoser.acquired, true);
    assert.ok(reclaimByLoser.fenceToken > winner.res.fenceToken);

    await assert.rejects(
      () => adapter.upsertTaskWithFenceTransactional(projectId, { id: taskId, status: 'COMPLETED' }, {
        workerId: winner.workerId,
        fenceToken: winner.res.fenceToken
      }),
      /Fencing Violation/i
    );

    const validUpsert = await adapter.upsertTaskWithFenceTransactional(projectId, { id: taskId, status: 'COMPLETED' }, {
      workerId: loser.workerId,
      fenceToken: reclaimByLoser.fenceToken
    });
    assert.equal(validUpsert.status, 'COMPLETED');

    // 3. Concurrent multi-process hash-chained event appends
    const [eA, eB] = await Promise.all([
      spawnWorkerProcess(['--worker-events', projectId, 'ev-proc-A', '5']),
      spawnWorkerProcess(['--worker-events', projectId, 'ev-proc-B', '5'])
    ]);
    assert.equal(eA.appended.length, 5);
    assert.equal(eB.appended.length, 5);
    const allEvents = await adapter.readEvents(projectId);
    assert.equal(allEvents.length, 10);
    for (let i = 0; i < 10; i++) {
      assert.equal(Number(allEvents[i].sequence), i, `Contiguous event sequence expected at index ${i}`);
      if (i > 0) {
        assert.equal(allEvents[i].prev_hash, allEvents[i - 1].event_hash, `Hash chain mismatch at sequence ${i}`);
      }
    }

    // 4. Full AutonomousOrchestrator pipeline execution with PostgresPersistenceAdapter sync/flush
    const orchProjectId = `pg-orch-${Date.now()}`;
    const orch1 = new AutonomousOrchestrator(dir1, {
      trustedFixture: true,
      backend: 'mock',
      allowMockFallback: true,
      allowMockVerification: true,
      adapterType: 'postgres',
      pool
    });
    const runRes = await orch1.run({
      projectId: orchProjectId,
      problemStatement: 'Build a minimal REST API service',
      deploymentTarget: 'staging',
      ephemeralSigningKey: true,
      dryRunDeployment: true
    });
    assert.equal(runRes.success, true, `Postgres-backed orchestrator run failed: ${JSON.stringify(runRes)}`);
    assert.equal(runRes.lifecycleState, PIPELINE_STATES.COMPLETED);

    // Sync into brand-new clean directory directly from PostgreSQL
    const orch2 = new AutonomousOrchestrator(dir2, {
      trustedFixture: true,
      backend: 'mock',
      allowMockFallback: true,
      allowMockVerification: true,
      adapterType: 'postgres',
      pool
    });
    await orch2.lifecycle.syncFromAdapter(orchProjectId);
    const syncedState = orch2.getStatus();
    assert.equal(syncedState.projectId, orchProjectId);
    assert.equal(syncedState.lifecycleState, PIPELINE_STATES.COMPLETED);
    const pgEvents = await orch2.lifecycle.adapter.readEvents(orchProjectId);
    assert.ok(pgEvents.some(e => e.type === 'STATE_COMPLETED'), 'Postgres must hold STATE_COMPLETED event');
    assert.deepEqual(orch2.lifecycle.eventStore.readAll(), pgEvents);
    assert.equal(orch2.lifecycle.eventStore.verifyIntegrity({ requireNonEmpty: true }).valid, true);

    // Cleanup test rows
    await pool.query('DELETE FROM asef_events WHERE project_id IN ($1, $2)', [projectId, orchProjectId]);
    await pool.query('DELETE FROM asef_task_leases WHERE project_id IN ($1, $2)', [projectId, orchProjectId]);
    await pool.query('DELETE FROM asef_pipelines WHERE project_id IN ($1, $2)', [projectId, orchProjectId]);

    console.log('✅ Live Multi-Process PostgreSQL Integration Suite Passed');
  } finally {
    await pool.end();
    fs.rmSync(dir1, { recursive: true, force: true });
    fs.rmSync(dir2, { recursive: true, force: true });
  }
}

if (process.argv[2] && process.argv[2].startsWith('--worker-')) {
  runWorker().catch(err => {
    console.error(err);
    process.exit(1);
  });
} else {
  runSuite().catch(err => {
    console.error(err);
    process.exit(1);
  });
}
