/**
 * Install local IDE-host integration files into an application workspace.
 * The generated stdio configurations invoke this ASEF checkout directly and
 * therefore do not require a second provider credential or a globally named
 * "asef" executable.
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

function assertSafeParent(root, filePath) {
  const relative = path.relative(root, path.dirname(filePath));
  if (path.isAbsolute(relative) || relative === '..' || relative.startsWith('..' + path.sep)) {
    throw new Error('ASEF integration path escapes the selected project directory.');
  }
  let current = root;
  for (const component of relative.split(path.sep).filter(Boolean)) {
    current = path.join(current, component);
    try {
      const stat = fs.lstatSync(current);
      if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error('ASEF integration refuses symlink or non-directory parent paths.');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      fs.mkdirSync(current, { mode: 0o700 });
    }
  }
}

function atomicWrite(filePath, content, root) {
  if (root) assertSafeParent(root, filePath);
  else fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const temp = filePath + '.asef-tmp-' + process.pid + '-' + crypto.randomUUID();
  fs.writeFileSync(temp, content, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
  try {
    fs.renameSync(temp, filePath);
  } catch (error) {
    try { fs.unlinkSync(temp); } catch {}
    throw error;
  }
}

function mergeJsonServer(filePath, serverConfig, root) {
  let config = { mcpServers: {} };
  if (fs.existsSync(filePath)) {
    const stat = fs.lstatSync(filePath);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`Refusing to overwrite non-regular MCP config: ${filePath}`);
    try { config = JSON.parse(fs.readFileSync(filePath, 'utf8')); }
    catch (error) { throw new Error(`Cannot safely merge invalid JSON in ${filePath}: ${error.message}`); }
  }
  if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error(`Invalid MCP config object: ${filePath}`);
  config.mcpServers ||= {};
  if (typeof config.mcpServers !== 'object' || Array.isArray(config.mcpServers)) throw new Error(`Invalid mcpServers object: ${filePath}`);
  const existing = config.mcpServers.asef;
  if (existing && JSON.stringify(existing) !== JSON.stringify(serverConfig)) {
    throw new Error(`An existing ASEF MCP server entry differs in ${filePath}; reconcile it manually instead of overwriting it.`);
  }
  config.mcpServers.asef = serverConfig;
  atomicWrite(filePath, JSON.stringify(config, null, 2) + '\n', root);
  return existing ? 'updated' : 'created';
}

function mergeManagedMarkdown(filePath, marker, block, root) {
  let current = '';
  if (fs.existsSync(filePath)) {
    const stat = fs.lstatSync(filePath);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`Refusing to modify non-regular instruction file: ${filePath}`);
    current = fs.readFileSync(filePath, 'utf8');
  }
  const begin = `<!-- ${marker}:BEGIN -->`;
  const end = `<!-- ${marker}:END -->`;
  const managed = `${begin}\n${block.trim()}\n${end}`;
  let next;
  if (current.includes(begin) && current.includes(end)) {
    next = current.replace(new RegExp(escapeRegExp(begin) + '[\\s\\S]*?' + escapeRegExp(end)), managed);
  } else if (current.includes(begin) || current.includes(end)) {
    throw new Error(`Incomplete ASEF managed block in ${filePath}; repair its markers manually.`);
  } else {
    next = current.trim() ? current.trimEnd() + '\n\n' + managed + '\n' : managed + '\n';
  }
  atomicWrite(filePath, next, root);
  return current ? 'updated' : 'created';
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function mergeTomlServer(filePath, serverConfig, root) {
  let current = '';
  if (fs.existsSync(filePath)) {
    const stat = fs.lstatSync(filePath);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`Refusing to modify non-regular Codex config: ${filePath}`);
    current = fs.readFileSync(filePath, 'utf8');
  }
  const marker = '# ASEF IDE HOST MCP SERVER';
  const section = '[mcp_servers.asef]';
  if (current.includes(section) && !current.includes(marker)) {
    throw new Error(`An existing ${section} configuration was found in ${filePath}; reconcile it manually.`);
  }
  const tomlString = value => JSON.stringify(value);
  const block = [
    marker,
    section,
    `command = ${tomlString(serverConfig.command)}`,
    `args = [${serverConfig.args.map(tomlString).join(', ')}]`,
    `cwd = ${tomlString(serverConfig.cwd)}`,
    ''
  ].join('\n');
  let next;
  if (current.includes(marker)) {
    next = current.replace(new RegExp(escapeRegExp(marker) + '[\\s\\S]*?' + escapeRegExp(section) + '[\\s\\S]*?(?=\\n\\[|$)'), block.trimEnd());
  } else {
    next = current.trim() ? current.trimEnd() + '\n\n' + block : block;
  }
  atomicWrite(filePath, next, root);
  return current ? 'updated' : 'created';
}

function connectProject(projectDir = process.cwd(), options = {}) {
  const resolved = path.resolve(projectDir);
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
    throw new Error('The target application workspace must already exist.');
  }
  const root = fs.realpathSync(resolved);
  const frameworkRoot = path.resolve(__dirname, '..');
  const entrySource = path.join(frameworkRoot, 'AI_ENTRYPOINT.md');
  const entryTarget = path.join(root, 'AI_ENTRYPOINT.md');
  const changes = [];

  if (!fs.existsSync(entryTarget)) {
    atomicWrite(entryTarget, fs.readFileSync(entrySource, 'utf8'), root);
    changes.push({ path: 'AI_ENTRYPOINT.md', status: 'created' });
  } else {
    changes.push({ path: 'AI_ENTRYPOINT.md', status: 'preserved-existing' });
  }

  const node = process.execPath;
  const asefBin = path.join(frameworkRoot, 'bin', 'asef.js');
  const baseServer = { command: node, args: [asefBin, 'mcp', '--dir', root] };
  const antigravityServer = { ...baseServer, env: { ASEF_AGENT_HOST: 'antigravity' } };
  const claudeServer = { type: 'stdio', ...baseServer, env: { ASEF_AGENT_HOST: 'claude-code' } };
  const codexServer = { ...baseServer, cwd: root, env: { ASEF_AGENT_HOST: 'codex' } };

  const add = (relative, status) => changes.push({ path: relative, status });
  add('.agents/mcp_config.json', mergeJsonServer(path.join(root, '.agents', 'mcp_config.json'), antigravityServer, root));
  add('.mcp.json', mergeJsonServer(path.join(root, '.mcp.json'), claudeServer, root));
  add('.codex/config.toml', mergeTomlServer(path.join(root, '.codex', 'config.toml'), codexServer, root));

  const instructions = [
    '### ASEF workflow',
    '',
    'Read `AI_ENTRYPOINT.md` before implementing application changes.',
    'For a request to build or materially change this product, start the workflow with the `asef_start_project` MCP tool and the user\'s actual problem statement. Do not silently switch to a separate direct-provider/API-key workflow.',
    'After starting, repeatedly call `asef_next_work`, execute the exact assigned specialist prompt, and submit the complete result with `asef_submit_work`. Use the requested `filepath:` fenced artifact format. Call `asef_fail_work` when unable to complete an assignment; do not fabricate successful output.',
    'ASEF owns lifecycle state, task dependencies, skill/template selection, retry limits, evidence and release gates. Do not bypass its assigned work, write unrequested files, alter `.asef` authority state, or represent model output as independent verification.',
    'Continue the work loop until `asef_project_status` reports a terminal state. ASEF must execute independent tests and security checks; never claim success from reasoning or generated test files alone.',
    'Default deployment target is `none`: prepare and verify the product without claiming that it is live. Production promotion is restricted to an admitted release profile and requires the separate operator approval process.'
  ].join('\n');

  for (const file of ['AGENTS.md', 'CLAUDE.md', 'GEMINI.md']) {
    add(file, mergeManagedMarkdown(path.join(root, file), 'ASEF_IDE_HOST', instructions, root));
  }

  if (options.ignoreLocalConfig !== false) {
    const gitignore = path.join(root, '.gitignore');
    let current = '';
    if (fs.existsSync(gitignore)) {
      const stat = fs.lstatSync(gitignore);
      if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Refusing to modify non-regular .gitignore.');
      current = fs.readFileSync(gitignore, 'utf8');
    }
    const patterns = ['.mcp.json', '.agents/mcp_config.json', '.codex/config.toml'];
    const existingLines = new Set(current.split(/\r?\n/));
    const missing = patterns.filter(pattern => !existingLines.has(pattern));
    if (missing.length) {
      const additions = ['# ASEF machine-local IDE bridge configuration', ...missing];
      atomicWrite(gitignore, current.trimEnd() + (current.trim() ? '\n\n' : '') + additions.join('\n') + '\n', root);
      add('.gitignore', current ? 'updated' : 'created');
    }
  }

  return {
    projectDir: root,
    frameworkRoot,
    hostConfigs: ['Antigravity (.agents/mcp_config.json)', 'Codex (.codex/config.toml)', 'Claude Code (.mcp.json)'],
    changes
  };
}

module.exports = { connectProject };
