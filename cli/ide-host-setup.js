'use strict';

const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_RUNNER_IMAGE = 'node@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070';
const IDE_HOSTS = new Set(['antigravity', 'codex', 'claude']);
const START_MARKER = '<!-- ASEF:BEGIN -->';
const END_MARKER = '<!-- ASEF:END -->';
const TOML_START = '# >>> ASEF MANAGED MCP SERVER >>>';
const TOML_END = '# <<< ASEF MANAGED MCP SERVER <<<';

function atomicWrite(file, contents) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = file + '.asef-' + process.pid + '.tmp';
  fs.writeFileSync(temp, contents, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
  try {
    fs.renameSync(temp, file);
  } catch (error) {
    try { fs.unlinkSync(temp); } catch {}
    throw error;
  }
}

function mergeInstruction(file, body) {
  const current = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  const start = current.indexOf(START_MARKER);
  const end = current.indexOf(END_MARKER);
  if ((start === -1) !== (end === -1) || (start !== -1 && end < start)) {
    throw new Error('Malformed ASEF managed instruction block in ' + file + '. Repair the markers before running init again.');
  }
  const block = START_MARKER + '\n' + body.trim() + '\n' + END_MARKER;
  let next;
  if (start !== -1) {
    next = current.slice(0, start) + block + current.slice(end + END_MARKER.length);
  } else {
    next = (current.trimEnd() ? current.trimEnd() + '\n\n' : '') + block + '\n';
  }
  if (next !== current) atomicWrite(file, next);
}

function readJsonObject(file) {
  if (!fs.existsSync(file)) return {};
  let parsed;
  try { parsed = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (error) { throw new Error('Cannot safely merge IDE MCP config ' + file + ': ' + error.message); }
  if (!parsed || Array.isArray(parsed) || typeof parsed !== 'object') {
    throw new Error('IDE MCP config must contain a JSON object: ' + file);
  }
  return parsed;
}

function mergeJsonMcpConfig(file, serverPath, projectDir, host, runnerImage) {
  const config = readJsonObject(file);
  if (config.mcpServers !== undefined &&
      (!config.mcpServers || Array.isArray(config.mcpServers) || typeof config.mcpServers !== 'object')) {
    throw new Error('mcpServers must be a JSON object in ' + file);
  }
  const currentServers = config.mcpServers || {};
  config.mcpServers = {
    ...currentServers,
    asef: {
      command: 'node',
      args: [serverPath, '--project-dir', projectDir, '--host', host],
      env: {
        ASEF_IDE_HOST: host,
        ASEF_RUNNER_IMAGE: runnerImage
      }
    }
  };
  atomicWrite(file, JSON.stringify(config, null, 2) + '\n');
}

function tomlString(value) {
  return JSON.stringify(String(value));
}

function codexMcpBlock(serverPath, projectDir, runnerImage) {
  const args = [serverPath, '--project-dir', projectDir, '--host', 'codex'];
  return [
    TOML_START,
    '[mcp_servers.asef]',
    'command = "node"',
    'args = [' + args.map(tomlString).join(', ') + ']',
    'env = { ASEF_IDE_HOST = "codex", ASEF_RUNNER_IMAGE = ' + tomlString(runnerImage) + ' }',
    TOML_END
  ].join('\n');
}

function mergeCodexConfig(file, serverPath, projectDir, runnerImage) {
  const current = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  const hasStart = current.includes(TOML_START);
  const hasEnd = current.includes(TOML_END);
  if (hasStart !== hasEnd) throw new Error('Malformed ASEF TOML markers in ' + file + '.');
  const block = codexMcpBlock(serverPath, projectDir, runnerImage);
  let next;
  if (hasStart) {
    const start = current.indexOf(TOML_START);
    const end = current.indexOf(TOML_END);
    if (end < start || current.indexOf(TOML_START, start + 1) !== -1 || current.indexOf(TOML_END, end + 1) !== -1) {
      throw new Error('Duplicate or malformed ASEF TOML markers in ' + file + '.');
    }
    next = current.slice(0, start) + block + current.slice(end + TOML_END.length);
  } else {
    if (/^\s*\[mcp_servers\.asef\]\s*$/m.test(current)) {
      throw new Error('Codex already has an unmanaged [mcp_servers.asef] entry in ' + file + '. Review it and add the ASEF command manually.');
    }
    next = (current.trimEnd() ? current.trimEnd() + '\n\n' : '') + block + '\n';
  }
  if (next !== current) atomicWrite(file, next);
}

function configureIdeHost(projectDir, frameworkRoot, requestedIde = 'all', options = {}) {
  const resolvedProject = fs.realpathSync(projectDir);
  const resolvedFramework = fs.realpathSync(frameworkRoot);
  const requested = String(requestedIde || 'all').toLowerCase();
  const hosts = requested === 'all' || requested === 'auto'
    ? ['antigravity', 'codex', 'claude']
    : [requested];
  if (!hosts.every(host => IDE_HOSTS.has(host))) {
    throw new Error('Unsupported IDE host. Choose all, auto, antigravity, codex, or claude.');
  }
  const serverPath = path.join(resolvedFramework, 'bin', 'asef-mcp.js');
  if (!fs.existsSync(serverPath)) throw new Error('ASEF MCP server is missing from the framework installation: ' + serverPath);
  const runnerImage = options.runnerImage || process.env.ASEF_RUNNER_IMAGE || DEFAULT_RUNNER_IMAGE;
  const instruction = [
    '## ASEF-managed software engineering workflow',
    '',
    'For a request to build, extend, debug, secure, test, or prepare a software product, use the ASEF MCP control plane in this workspace instead of running an informal, disconnected agent workflow.',
    '',
    '1. Read AI_ENTRYPOINT.md and the relevant lifecycle, agent, skill, and template material it routes to.',
    '2. Start one durable run with asef_start_project, passing the complete product problem statement and constraints. Do not ask for a separate model provider or API key; this MCP server returns work to the model session already authenticated by this IDE.',
    '3. Repeatedly call asef_next_assignment. Treat its prompt, task scope, selected specialist, skills, and templates as the authoritative assignment.',
    '4. Use the IDE model to complete that assignment. Return complete artifacts in the exact filepath:relative/path fenced format required by the assignment, then call asef_submit_result with that assignmentId. Do not submit partial or speculative output.',
    '5. Repeat until asef_get_status reports a terminal state. ASEF owns artifact collection, lifecycle transitions, retries, durable state, independent verification, and release evidence.',
    '6. Do not claim tests, security checks, or deployment succeeded unless the ASEF result contains current executable evidence. Never silently use mock execution or a separate direct-provider API key.',
    '',
    'Do not bypass ASEF by directly editing project files for an assigned implementation task. Use normal IDE inspection tools to understand the workspace, but submit changes through the assignment contract so ASEF can validate scope and provenance.',
    '',
    'The IDE-hosted mode does not expose provider billing/token telemetry to ASEF. Character-based token estimates, retries, rework limits, and wall-clock limits are available; an exact provider USD spend cap is not. This mode supports local/none or staging workflows only. Production release still requires the separately qualified profile, independent operator approval, and deployment infrastructure.',
    '',
    'If ASEF MCP tools are unavailable, stop and explain that the workspace must be initialized/reloaded. Do not pretend that merely reading AI_ENTRYPOINT.md has started an orchestrator.'
  ].join('\n');

  for (const host of hosts) {
    if (host === 'claude') {
      mergeJsonMcpConfig(path.join(resolvedProject, '.mcp.json'), serverPath, resolvedProject, 'claude', runnerImage);
      mergeInstruction(path.join(resolvedProject, 'CLAUDE.md'), instruction);
    } else if (host === 'antigravity') {
      mergeJsonMcpConfig(path.join(resolvedProject, '.agents', 'mcp_config.json'), serverPath, resolvedProject, 'antigravity', runnerImage);
      mergeInstruction(path.join(resolvedProject, 'GEMINI.md'), instruction);
      mergeInstruction(path.join(resolvedProject, 'AGENTS.md'), instruction);
    } else if (host === 'codex') {
      mergeCodexConfig(path.join(resolvedProject, '.codex', 'config.toml'), serverPath, resolvedProject, runnerImage);
      mergeInstruction(path.join(resolvedProject, 'AGENTS.md'), instruction);
    }
  }
  return { projectDir: resolvedProject, frameworkRoot: resolvedFramework, hosts, serverPath, runnerImage };
}

module.exports = { configureIdeHost, DEFAULT_RUNNER_IMAGE };
