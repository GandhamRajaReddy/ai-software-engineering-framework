const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createAsefMcpServer, parseArgs } = require('../cli/ide-host-mcp');

function makeWorkspace(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'asef-mcp-workspace-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('ASEF MCP exposes lifecycle tools and negotiates a supported protocol version', async t => {
  const projectDir = makeWorkspace(t);
  const server = createAsefMcpServer({ projectDir, host: 'codex' });
  t.after(() => server.close());

  const init = await server.handleMessage({
    jsonrpc: '2.0', id: 1, method: 'initialize',
    params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1' } }
  });
  assert.equal(init.result.protocolVersion, '2025-03-26');
  assert.equal(init.result.serverInfo.name, 'asef-ide-host');
  assert.equal(init.result.capabilities.tools.listChanged, false);

  const listed = await server.handleMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  const names = listed.result.tools.map(tool => tool.name).sort();
  assert.deepEqual(names, [
    'asef_get_status', 'asef_next_assignment', 'asef_pause_project',
    'asef_resume_project', 'asef_start_project', 'asef_submit_result'
  ]);

  const start = listed.result.tools.find(tool => tool.name === 'asef_start_project');
  assert.ok(start.inputSchema.required.includes('problemStatement'));
  assert.deepEqual(start.inputSchema.properties.deploymentTarget.enum, ['none']);
});

test('ASEF MCP rejects production and malformed starts without creating pipeline state', async t => {
  const projectDir = makeWorkspace(t);
  const server = createAsefMcpServer({ projectDir, host: 'antigravity' });
  t.after(() => server.close());

  const invalid = await server.handleMessage({
    jsonrpc: '2.0', id: 3, method: 'tools/call',
    params: { name: 'asef_start_project', arguments: { problemStatement: 'Build a website', deploymentTarget: 'production' } }
  });
  assert.equal(invalid.result.isError, true);
  assert.match(invalid.result.content[0].text, /workspace and create deployment artifacts only|live staging and production promotion/i);
  assert.equal(fs.existsSync(path.join(projectDir, '.asef', 'pipeline-state.json')), false);

  const empty = await server.handleMessage({
    jsonrpc: '2.0', id: 4, method: 'tools/call',
    params: { name: 'asef_start_project', arguments: { problemStatement: '   ' } }
  });
  assert.equal(empty.result.isError, true);
  assert.match(empty.result.content[0].text, /non-empty string/);
});

test('ASEF MCP requires a live workspace run before polling or submitting', async t => {
  const projectDir = makeWorkspace(t);
  const server = createAsefMcpServer({ projectDir });
  t.after(() => server.close());

  const next = await server.handleMessage({
    jsonrpc: '2.0', id: 5, method: 'tools/call',
    params: { name: 'asef_next_assignment', arguments: { waitMs: 0 } }
  });
  assert.equal(next.result.isError, true);
  assert.match(next.result.content[0].text, /No active run/);

  const submit = await server.handleMessage({
    jsonrpc: '2.0', id: 6, method: 'tools/call',
    params: { name: 'asef_submit_result', arguments: { assignmentId: 'not-valid', content: 'x' } }
  });
  assert.equal(submit.result.isError, true);
});

test('ASEF MCP parses only explicit workspace and IDE arguments', () => {
  const parsed = parseArgs(['--project-dir', '/tmp/product', '--host', 'claude']);
  assert.equal(parsed.projectDir, '/tmp/product');
  assert.equal(parsed.host, 'claude');
  assert.throws(() => parseArgs(['--project-dir']), /requires a path/);
  assert.throws(() => parseArgs(['--not-an-option']), /Unknown ASEF MCP option/);
});
