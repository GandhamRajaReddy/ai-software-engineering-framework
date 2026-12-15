const test = require('node:test');
const assert = require('node:assert/strict');
const { IdeAgentBridge } = require('../engine/runtime/ide-agent-bridge');

test('IDE bridge leases one work item and accepts one scoped submission', async () => {
  const bridge = new IdeAgentBridge({ host: 'test-ide', maxInvocations: 2, timeoutMs: 5000 });
  bridge.beginRun();

  const pending = bridge.request({
    prompt: 'Implement REQ-1 using the assigned skill.\n\n```filepath:src/app.js\nmodule.exports = {};\n```',
    stage: { index: 4, id: 'IMPLEMENT', name: 'Implementation' },
    task: { id: 'TASK-1', title: 'Implement route', targetFiles: ['src/app.js'] },
    agentId: 'senior_builder'
  });

  const lease = await bridge.nextWork({ waitMs: 0 });
  assert.equal(lease.status, 'WORK');
  assert.equal(lease.work.stage.agent, 'senior_builder');
  assert.equal(lease.work.task.id, 'TASK-1');
  assert.match(lease.work.prompt, /filepath:src\/app\.js/);

  const submitted = bridge.submitWork({
    workId: lease.work.workId,
    leaseToken: lease.work.leaseToken,
    content: '```filepath:src/app.js\nmodule.exports = {};\n```'
  });
  assert.equal(submitted.accepted, true);

  const result = await pending;
  assert.equal(result.success, true);
  assert.equal(result.provider, 'ide-host');
  assert.equal(result.usageSource, 'host-session-unavailable');
  assert.equal(result.accountingSupported, false);
  assert.equal(result.executionProvider, 'test-ide');
  assert.throws(() => bridge.submitWork({
    workId: lease.work.workId,
    leaseToken: lease.work.leaseToken,
    content: 'replay'
  }), /unknown, expired, or already submitted/);
});

test('IDE bridge rejects unleased submissions and enforces invocation limits', async () => {
  const bridge = new IdeAgentBridge({ maxInvocations: 1, timeoutMs: 5000 });
  bridge.beginRun();
  assert.throws(() => bridge.submitWork({ workId: 'bad', leaseToken: 'x'.repeat(32), content: 'x' }), /unknown/);

  const pending = bridge.request({ prompt: 'perform bounded work' });
  await assert.rejects(bridge.request({ prompt: 'second invocation' }), /invocation limit exceeded/);
  const work = await bridge.nextWork({ waitMs: 0 });
  bridge.failWork({ workId: work.work.workId, leaseToken: work.work.leaseToken, reason: 'test failure' });
  await assert.rejects(pending, /reported task failure/);
});

test('IDE bridge wakes waiting workers when a run finishes and cancels leased work', async () => {
  const bridge = new IdeAgentBridge({ timeoutMs: 5000 });
  bridge.beginRun();
  const waiter = bridge.nextWork({ waitMs: 5000 });
  bridge.finishRun({ success: true, lifecycleState: 'COMPLETED' });
  const terminal = await waiter;
  assert.equal(terminal.status, 'COMPLETED');

  bridge.beginRun();
  const controller = new AbortController();
  const pending = bridge.request({ prompt: 'interrupt me', signal: controller.signal });
  controller.abort(new Error('cancelled by test'));
  await assert.rejects(pending, /cancelled by test/);
});

test('bounded IDE queue rejects excess assignments and checks expiry before the timer fires', async t => {
  const bridge = new IdeAgentBridge({ maxPending: 1, timeoutMs: 5000 });
  bridge.beginRun();
  const pending = bridge.request({ prompt: 'Implement the task' });
  await assert.rejects(bridge.request({ prompt: 'Overflow' }), /queue is full/);
  const { work } = await bridge.nextWork({ waitMs: 0 });
  assert.throws(() => bridge.submitWork({ ...work, leaseToken: 'wrong', content: 'x' }), /invalid/);
  t.mock.method(Date, 'now', () => Date.parse(work.deadline));
  assert.throws(() => bridge.submitWork({ ...work, content: 'late' }), /expired/);
  await assert.rejects(pending, /expired/);
  assert.equal(bridge.getStatus().pendingWork, 0);
});

test('editor batch dispatches only ready tasks and never marks them verified', async t => {
  const { createEditorBatch } = require('../engine/runtime/ide-agent-bridge');
  const context = { goal: 'Implement cart', status: 'ACTIVE', currentStage: 4, stage: { index: 4 }, stale: [],
    readyBatch: [{ id: 'TASK-001', files: ['cart.js'] }, { id: 'TASK-002', files: ['api.py'] }] };
  t.mock.method(require('../engine/editor/workflow'), 'getEditorContext', () => context);
  const { bridge, completion } = createEditorBatch('.');
  const { work } = await bridge.nextWork();
  assert.deepEqual(work.task.targetFiles, ['cart.js']);
  bridge.submitWork({ ...work, content: 'ready for review' });
  bridge.close('Host disconnected');
  const results = await completion;
  assert.deepEqual(results.map(item => item.result.status), ['fulfilled', 'rejected']);
  assert.equal(results[0].result.value.usage, null);
  context.stale.push({ stage: 2 });
  assert.throws(() => createEditorBatch('.'), /No current/);
});
