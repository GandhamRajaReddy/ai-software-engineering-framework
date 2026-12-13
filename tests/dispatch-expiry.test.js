const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { ExecutionCoordinator } = require('../engine/orchestrator/execution-coordinator');
const { LifecycleController } = require('../engine/orchestrator/lifecycle-controller');
const { witness, directory } = require('./helpers/checkpoint-witness-fixture');

const limits = { taskRetries: 0, maxReworkCycles: 0, tokenBudget: 100000, costBudgetUsd: 1, wallClockMs: 600000 };
const policy = { provider: 'openai', model: 'fixture-model', pricing: {
  version: 'fixture-v1', provider: 'openai', model: 'fixture-model', inputUsdPerMillion: 1, outputUsdPerMillion: 1
} };

async function setup(t) {
  const remote = await witness(t);
  const projectDir = directory(t, 'asef-dispatch-expiry-');
  const originalCredential = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = 'fixture-only';
  t.after(() => {
    if (originalCredential === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = originalCredential;
  });
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const lifecycle = new LifecycleController(projectDir);
  const coordinator = new ExecutionCoordinator(projectDir, lifecycle, {
    ...limits, backend: 'direct-llm', trustedFixture: false, allowMockFallback: false,
    deploymentTarget: 'production', budgetCheckpoint: remote.config
  });
  coordinator.providerPolicy = policy;
  const run = coordinator.metrics.admitRun(limits);
  const fetch = t.mock.method(global, 'fetch', async () => new Response(JSON.stringify({
    model: policy.model, id: 'fixture-completion', choices: [{ finish_reason: 'stop', message: { content: 'Complete fixture answer.' } }],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }
  }), { headers: { 'x-request-id': 'fixture-request' } }));
  return { remote, projectDir, lifecycle, coordinator, run, fetch, advanceTo: value => { now = value; } };
}

function expireAtCommittedDispatch(t, coordinator, expire) {
  const metrics = coordinator.metrics;
  const checkpoint = metrics.executionBudget.checkpoint;
  const cas = checkpoint.compareAndSet.bind(checkpoint);
  const request = checkpoint._request.bind(checkpoint);
  const mark = metrics.markDispatched.bind(metrics);
  const uncertain = metrics.markUncertain.bind(metrics);
  let marking = false;
  let checkingFinalFence = true;
  let committed = null;
  let freshRequestsAfterCommit = 0;
  t.mock.method(metrics, 'markDispatched', (...args) => {
    marking = true;
    try { return mark(...args); } finally { marking = false; }
  });
  t.mock.method(metrics, 'markUncertain', (...args) => {
    // Failure accounting and later task settlement still require the witness;
    // only the interval from dispatch commit to the final decision must be local.
    checkingFinalFence = false;
    return uncertain(...args);
  });
  t.mock.method(checkpoint, '_request', (...args) => {
    if (committed && checkingFinalFence) freshRequestsAfterCommit++;
    return request(...args);
  });
  t.mock.method(checkpoint, 'compareAndSet', (expected, next) => {
    // This is the real separately running HTTPS service's durable, authenticated
    // CAS acknowledgement. Move the clock while markDispatched is still active.
    const acknowledged = cas(expected, next);
    if (marking && !committed) {
      committed = acknowledged;
      expire();
    }
    return acknowledged;
  });
  return () => {
    checkingFinalFence = false;
    assert.ok(committed, 'The actual dispatch checkpoint must have committed before expiry.');
    assert.equal(freshRequestsAfterCommit, 0, 'The final dispatch fence must not perform another remote lookup.');
    assert.ok(checkpoint.lookup().generation >= committed.generation);
    const authority = metrics.executionBudget.read();
    const reservations = Object.values(authority.metrics.reservations);
    assert.equal(reservations.length, 1);
    assert.equal(reservations[0].status, 'UNCERTAIN');
    assert.equal(authority.metrics.reservedTokens, reservations[0].estimatedTokens);
    assert.ok(authority.metrics.reservedTokens > 0);
    assert.equal(authority.metrics.tokens.totalTokens, 0);
    assert.deepEqual(authority.metrics.invocations || {}, {});
    assert.equal(Object.values(authority.attempts)[0].claimed, 1);
    assert.deepEqual(authority.completedTasks, {});
    return authority;
  };
}

test('original run deadline expiring inside the final durable dispatch commit prevents provider transport', { timeout: 30000 }, async t => {
  const f = await setup(t);
  const abortController = new AbortController();
  const inspect = expireAtCommittedDispatch(t, f.coordinator, () => {
    assert.equal(abortController.signal.aborted, false, 'Timer cancellation has not run inside the synchronous commit.');
    f.advanceTo(f.run.deadlineAtMs);
  });
  await assert.rejects(f.coordinator._dispatchAgentCall({ stage: { index: 2, agent: 'architect' },
    agentId: 'architect', prompt: 'Build a stateless greeting API.', abortController }), /WALL_CLOCK_EXCEEDED/);
  assert.equal(f.fetch.mock.callCount(), 0, 'An acknowledged dispatch reservation does not authorize work after the original deadline.');
  const authority = inspect();
  assert.equal(authority.run.deadlineAtMs, f.run.deadlineAtMs);
  assert.deepEqual(authority.run.policy, limits);
});

test('normal coordinator worker expiry inside the final durable dispatch commit blocks transport and keeps its reservation', { timeout: 30000 }, async t => {
  const f = await setup(t);
  f.lifecycle.initializePipeline({ projectId: 'dispatch-expiry', problemStatement: 'Return a greeting.' });
  for (const state of ['ANALYZING', 'REQUIREMENTS_READY', 'ARCHITECTURE_READY', 'PLANNED']) f.lifecycle.transition(state);
  t.mock.method(f.coordinator.approvalManager, 'checkOrRequestApproval', async () => ({ approved: true }));
  t.mock.method(f.coordinator.contextBuilder, 'buildPromptContext', () => ({ prompt: 'Build the greeting response.', provenance: null }));
  const task = { id: 'EXPIRING', name: 'Greeting', assignedAgent: 'senior_builder', targetFiles: ['server.js'],
    dependsOn: [], lease_ttl_ms: 60000 };
  let expiredFence;
  const inspect = expireAtCommittedDispatch(t, f.coordinator, () => {
    const lease = f.coordinator.taskRepo.getTask(task.id).lease;
    assert.ok(lease?.owner);
    expiredFence = lease.fenceToken;
    assert.ok(lease.expiresAtMs < f.run.deadlineAtMs);
    f.advanceTo(lease.expiresAtMs);
  });
  await assert.rejects(f.coordinator.runImplementationAndVerification('Return a greeting.', {
    selectedStack: 'nodejs', recommendedSkills: []
  }, [task], { taskRetries: 0, maxReworkCycles: 0 }, new AbortController()), /Stale Worker Rejected|lease.*expired|PIPELINE_ABORTED: task cancelled/i);
  assert.equal(f.fetch.mock.callCount(), 0, 'Expired worker ownership must be rechecked after the final witness commit.');
  inspect();
  const saved = f.coordinator.taskRepo.getTask(task.id);
  assert.equal(saved.fenceToken, expiredFence);
  assert.notEqual(saved.status, 'COMPLETED');
  assert.equal(fs.existsSync(path.join(f.projectDir, 'server.js')), false);
});

test('a private leased dispatch cannot omit the separate local ownership fence', { timeout: 30000 }, async t => {
  const f = await setup(t);
  await assert.rejects(f.coordinator._dispatchAgentCall({ stage: { index: 2, agent: 'architect' },
    agentId: 'architect', prompt: 'Build a stateless greeting API.', leaseGuard: () => {} }), /local dispatch lease guard/i);
  assert.equal(f.fetch.mock.callCount(), 0);
  const authority = f.coordinator.metrics.executionBudget.read();
  assert.deepEqual(authority.metrics.reservations, {});
  assert.equal(Object.values(authority.metrics.invocations)[0].status, 'NOT_DISPATCHED');
});
