const test = require('node:test');
const assert = require('node:assert/strict');
const { ProviderExecutionManager } = require('../cli/provider-execution-manager');

test('ProviderExecutionManager routes ide-host work to the active IDE session with no provider fallback', async () => {
  let dispatches = 0;
  const manager = new ProviderExecutionManager({
    backend: 'ide-host',
    allowMockFallback: false,
    hostAgentBridge: {
      host: 'codex',
      request: async input => ({
        success: true,
        content: '```filepath:src/index.js\nmodule.exports = {};\n```',
        executionProvider: 'codex',
        requestId: 'work-1',
        completionId: 'completion-1',
        finishReason: 'end_turn',
        usage: null,
        usageSource: 'host-session-unavailable',
        accountingSupported: false
      })
    }
  });

  const result = await manager.execute('Implement the assigned work', { index: 4, agent: 'builder' }, {
    task: { id: 'TASK-1' },
    onDispatch: () => { dispatches += 1; },
    timeoutMs: 5000
  });
  assert.equal(dispatches, 1);
  assert.equal(result.actualBackend, 'ide-host');
  assert.equal(result.provider, 'ide-host');
  assert.equal(result.executionProvider, 'codex');
  assert.equal(result.usage, null);
  assert.equal(result.accountingSupported, false);
  assert.equal(result.isMock, false);
  assert.equal(result.fallbackChain.length, 1);
});

test('ProviderExecutionManager rejects ide-host mode without the active bridge', async () => {
  const manager = new ProviderExecutionManager({ backend: 'ide-host', allowMockFallback: false });
  await assert.rejects(manager.execute('task', { index: 1 }), /requires an active ASEF IDE work bridge/);
});
