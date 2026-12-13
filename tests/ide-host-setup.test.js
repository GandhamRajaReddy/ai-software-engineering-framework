const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { configureIdeHost } = require('../cli/ide-host-setup');

function makeRoots(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'asef-ide-setup-'));
  const project = path.join(root, 'product');
  const framework = path.join(root, 'framework');
  fs.mkdirSync(project, { recursive: true });
  fs.mkdirSync(path.join(framework, 'bin'), { recursive: true });
  fs.writeFileSync(path.join(framework, 'bin', 'asef-mcp.js'), '#!/usr/bin/env node\n');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, project, framework };
}

test('IDE init merges all host MCP configurations and preserves existing servers', t => {
  const { project, framework } = makeRoots(t);
  fs.writeFileSync(path.join(project, '.mcp.json'), JSON.stringify({
    mcpServers: { existing: { command: 'existing-tool', args: ['--keep'] } },
    customSetting: true
  }, null, 2));
  fs.mkdirSync(path.join(project, '.codex'), { recursive: true });
  fs.writeFileSync(path.join(project, '.codex', 'config.toml'), 'model = "existing-model"\n');

  const result = configureIdeHost(project, framework, 'all', { runnerImage: 'node@sha256:' + 'a'.repeat(64) });
  assert.deepEqual(result.hosts, ['antigravity', 'codex', 'claude']);

  const claude = JSON.parse(fs.readFileSync(path.join(project, '.mcp.json'), 'utf8'));
  assert.equal(claude.customSetting, true);
  assert.equal(claude.mcpServers.existing.command, 'existing-tool');
  assert.equal(claude.mcpServers.asef.args[0], path.join(framework, 'bin', 'asef-mcp.js'));
  assert.equal(claude.mcpServers.asef.args[1], '--project-dir');

  const antigravity = JSON.parse(fs.readFileSync(path.join(project, '.agents', 'mcp_config.json'), 'utf8'));
  assert.equal(antigravity.mcpServers.asef.env.ASEF_IDE_HOST, 'antigravity');

  const codex = fs.readFileSync(path.join(project, '.codex', 'config.toml'), 'utf8');
  assert.match(codex, /model = "existing-model"/);
  assert.match(codex, /\[mcp_servers\.asef\]/);
  assert.match(codex, /ASEF_RUNNER_IMAGE/);

  for (const file of ['AGENTS.md', 'GEMINI.md', 'CLAUDE.md']) {
    assert.match(fs.readFileSync(path.join(project, file), 'utf8'), /ASEF-managed software engineering workflow/);
  }

  configureIdeHost(project, framework, 'all', { runnerImage: 'node@sha256:' + 'a'.repeat(64) });
  const repeated = fs.readFileSync(path.join(project, 'AGENTS.md'), 'utf8');
  assert.equal((repeated.match(/ASEF:BEGIN/g) || []).length, 1);
  const repeatedToml = fs.readFileSync(path.join(project, '.codex', 'config.toml'), 'utf8');
  assert.equal((repeatedToml.match(/ASEF MANAGED MCP SERVER/g) || []).length, 2);
});

test('IDE init refuses malformed user configuration instead of replacing it', t => {
  const { project, framework } = makeRoots(t);
  const file = path.join(project, '.mcp.json');
  fs.writeFileSync(file, '{invalid');
  assert.throws(() => configureIdeHost(project, framework, 'claude'), /Cannot safely merge/);
  assert.equal(fs.readFileSync(file, 'utf8'), '{invalid');
});

test('IDE init rejects invalid host names and unmanaged Codex ASEF entries', t => {
  const { project, framework } = makeRoots(t);
  assert.throws(() => configureIdeHost(project, framework, 'cursor'), /Unsupported IDE host/);
  fs.mkdirSync(path.join(project, '.codex'), { recursive: true });
  const codex = path.join(project, '.codex', 'config.toml');
  fs.writeFileSync(codex, '[mcp_servers.asef]\ncommand = "user-command"\n');
  assert.throws(() => configureIdeHost(project, framework, 'codex'), /unmanaged/);
  assert.match(fs.readFileSync(codex, 'utf8'), /user-command/);
});
