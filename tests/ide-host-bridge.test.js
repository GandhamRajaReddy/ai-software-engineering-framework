const test = require('node:test');
const assert = require('node:assert/strict');
const { IdeHostExecutionBridge } = require('../cli/ide-host-bridge');

test('IDE bridge queues a real coordinator assignment and resolves only the matching result', async () => {
  const bridge = new IdeHostExecutionBridge({ host: 'codex', timeoutMs: 5000 });
  const dispatched = bridge.dispatch({
    stage: { index: 1, id: '01_REQUIREMENTS', name: 'Requirements' },
    task: { id: 'TASK-1', name: 'Write requirements', targetFiles: ['01_requirements_spec.md'] },
    agentId: 'requirements_analyst',
    skills: ['evidence-based-stack-selection'],
    prompt: 'Return a complete requirements specification.'
  });
  const next = await bridge.nextAssignment(100);
  assert.equal(next.status, 'assignment');
  assert.equal(next.assignment.host, 'codex');
  assert.equal(next.assignment.agentId, 'requirements_analyst');
  assert.equal(next.assignment.task.id, 'TASK-1');
  assert.match(next.assignment.prompt, /requirements specification/);

  assert.throws(() => bridge.submitResult('wrong-assignment', 'content'), /unknown|expired|duplicated|cross-session/i);
  const accepted = bridge.submitResult(next.assignment.assignmentId, 'filepath:01_requirements_spec.md\n# Requirements');
  assert.equal(accepted.accepted, true);
  assert.equal(accepted.accounting, 'HOST_MANAGED_USAGE_NOT_EXPOSED');

  const result = await dispatched;
  assert.equal(result.content.includes('# Requirements'), true);
  assert.equal(result.provider, 'ide-host');
  assert.equal(result.executionProvider, 'codex');
  assert.equal(result.usage, null);
  assert.equal(result.accountingSupported, false);
  assert.equal(result.isMock, false);
  assert.equal(bridge.getStatus().pendingAssignments, 0);
  bridge.close();
});

test('IDE bridge wakes an idle assignment waiter when the coordinator dispatches work', async () => {
  const bridge = new IdeHostExecutionBridge({ host: 'claude', timeoutMs: 5000 });
  const waiting = bridge.nextAssignment(2000);
  const dispatched = bridge.dispatch({ prompt: 'Do one bounded task.', agentId: 'senior_builder' });
  const next = await waiting;
  assert.equal(next.status, 'assignment');
  bridge.submitResult(next.assignment.assignmentId, 'Complete response');
  assert.equal((await dispatched).content, 'Complete response');
  bridge.close();
});

test('IDE bridge rejects aborted, expired-session, and over-capacity assignments', async () => {
  const bridge = new IdeHostExecutionBridge({ host: 'antigravity', timeoutMs: 5000, maxPending: 1 });
  const controller = new AbortController();
  const first = bridge.dispatch({ prompt: 'Pending prompt', abortSignal: controller.signal });
  await assert.rejects(bridge.dispatch({ prompt: 'Overflow prompt' }), /queue is full/);
  controller.abort(new Error('Operator cancelled assignment'));
  await assert.rejects(first, /Operator cancelled assignment/);
  assert.equal(bridge.getStatus().pendingAssignments, 0);
  assert.throws(() => bridge.submitResult('stale-id', 'result'), /unknown|expired|duplicated|cross-session/i);
  bridge.close();
});

test('IDE bridge close settles pending model dispatches and idle assignment waiters', async () => {
  const bridge = new IdeHostExecutionBridge({ host: 'codex', timeoutMs: 5000 });
  const dispatch = bridge.dispatch({ prompt: 'Pending task' });
  bridge.close('Host disconnected');
  await assert.rejects(dispatch, /Host disconnected/);
  assert.equal(bridge.getStatus().closed, true);

  const idleBridge = new IdeHostExecutionBridge({ host: 'codex', timeoutMs: 5000 });
  const waiting = idleBridge.nextAssignment(5000);
  idleBridge.close('Host disconnected');
  assert.deepEqual(await waiting, { status: 'closed', reason: 'Host disconnected' });
});
