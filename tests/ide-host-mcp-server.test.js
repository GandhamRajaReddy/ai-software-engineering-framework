const test = require('node:test');
const assert = require('node:assert/strict');
const { createProtocolServer, TOOL_DEFINITIONS, PROTOCOL_VERSION } = require('../cli/ide-host-mcp-server');

test('ASEF MCP protocol negotiates initialize and exposes only workflow tools', async () => {
  const runtime = {
    getTools: () => TOOL_DEFINITIONS,
    callTool: async (name, args) => ({ name, accepted: args.problemStatement === 'Build an application' })
  };
  const server = createProtocolServer(runtime);
  const initialized = await server.dispatch({
    jsonrpc: '2.0', id: 1, method: 'initialize',
    params: { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'test', version: '1' } }
  });
  assert.equal(initialized.result.protocolVersion, PROTOCOL_VERSION);
  assert.ok(initialized.result.capabilities.tools);

  const listed = await server.dispatch({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  assert.deepEqual(listed.result.tools.map(tool => tool.name), [
    'asef_start_project', 'asef_next_work', 'asef_submit_work',
    'asef_fail_work', 'asef_project_status', 'asef_pause_project', 'asef_resume_project'
  ]);
  const called = await server.dispatch({
    jsonrpc: '2.0', id: 3, method: 'tools/call',
    params: { name: 'asef_start_project', arguments: { problemStatement: 'Build an application' } }
  });
  assert.deepEqual(called.result.structuredContent, { name: 'asef_start_project', accepted: true });
});

test('ASEF MCP protocol handles notifications, invalid methods and tool errors', async () => {
  const server = createProtocolServer({
    getTools: () => TOOL_DEFINITIONS,
    callTool: async () => { throw new Error('tool rejected'); }
  });
  await server.dispatch({ jsonrpc: '2.0', method: 'notifications/initialized' });
  const badMethod = await server.dispatch({ jsonrpc: '2.0', id: 1, method: 'unknown/method' });
  assert.equal(badMethod.error.code, -32601);
  const failure = await server.dispatch({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'x', arguments: {} } });
  assert.equal(failure.result.isError, true);
  assert.match(failure.result.content[0].text, /tool rejected/);
});
