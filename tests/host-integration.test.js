const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { connectProject } = require('../cli/host-integration');

function tempProject(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'asef-host-connect-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

test('connectProject generates all native host configurations without overwriting existing project instructions', t => {
  const root = tempProject(t);
  fs.writeFileSync(path.join(root, 'AGENTS.md'), '# Existing project rules\n\nKeep the existing rules.\n');
  fs.writeFileSync(path.join(root, '.mcp.json'), JSON.stringify({ mcpServers: { other: { command: 'other-server' } } }, null, 2));

  const result = connectProject(root);
  assert.equal(result.projectDir, fs.realpathSync(root));
  assert.ok(fs.existsSync(path.join(root, 'AI_ENTRYPOINT.md')));
  assert.ok(fs.readFileSync(path.join(root, 'AGENTS.md'), 'utf8').includes('Keep the existing rules.'));
  assert.ok(fs.readFileSync(path.join(root, 'AGENTS.md'), 'utf8').includes('ASEF workflow'));
  assert.ok(fs.existsSync(path.join(root, 'CLAUDE.md')));
  assert.ok(fs.existsSync(path.join(root, 'GEMINI.md')));

  const claude = JSON.parse(fs.readFileSync(path.join(root, '.mcp.json'), 'utf8'));
  const antigravity = JSON.parse(fs.readFileSync(path.join(root, '.agents/mcp_config.json'), 'utf8'));
  assert.equal(claude.mcpServers.other.command, 'other-server');
  assert.equal(claude.mcpServers.asef.type, 'stdio');
  assert.equal(claude.mcpServers.asef.command, process.execPath);
  assert.equal(antigravity.mcpServers.asef.env.ASEF_AGENT_HOST, 'antigravity');
  assert.match(fs.readFileSync(path.join(root, '.codex/config.toml'), 'utf8'), /\[mcp_servers\.asef\]/);
  assert.ok(fs.readFileSync(path.join(root, '.gitignore'), 'utf8').includes('.codex/config.toml'));
});

test('connectProject is idempotent and updates only its managed instructions', t => {
  const root = tempProject(t);
  connectProject(root);
  fs.appendFileSync(path.join(root, 'AGENTS.md'), '\n\nUser-owned note.\n');
  connectProject(root);

  const agents = fs.readFileSync(path.join(root, 'AGENTS.md'), 'utf8');
  const ignore = fs.readFileSync(path.join(root, '.gitignore'), 'utf8');
  const codex = fs.readFileSync(path.join(root, '.codex/config.toml'), 'utf8');
  assert.ok(agents.includes('User-owned note.'));
  assert.equal((agents.match(/ASEF_IDE_HOST:BEGIN/g) || []).length, 1);
  assert.equal((ignore.match(/ASEF machine-local IDE bridge configuration/g) || []).length, 1);
  assert.equal((codex.match(/\[mcp_servers\.asef\]/g) || []).length, 1);
});

test('connectProject refuses to follow a symlink parent outside the project', t => {
  const root = tempProject(t);
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'asef-host-outside-'));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  fs.symlinkSync(outside, path.join(root, '.agents'), process.platform === 'win32' ? 'junction' : 'dir');

  assert.throws(() => connectProject(root), /symlink|non-directory parent/i);
  assert.equal(fs.existsSync(path.join(outside, 'mcp_config.json')), false);
});
