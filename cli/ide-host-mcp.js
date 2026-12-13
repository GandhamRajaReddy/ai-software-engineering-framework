'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { AutonomousOrchestrator } = require('../engine/orchestrator/pipeline-manager');
const { IdeHostExecutionBridge } = require('./ide-host-bridge');

const SERVER_NAME = 'asef-ide-host';
const SERVER_VERSION = '1.1.0';
const SUPPORTED_PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const MAX_LINE_BYTES = 3 * 1024 * 1024;
const MAX_PROBLEM_BYTES = 64 * 1024;
const MAX_PROJECT_NAME = 100;
const MAX_WAIT_MS = 30000;

function textResult(value, isError = false) {
  return {
    content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }],
    isError
  };
}

function projectSlug(value, fallback) {
  const slug = String(value || fallback || 'asef-project')
    .toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, MAX_PROJECT_NAME);
  if (!slug) throw new Error('Project name must contain at least one letter or number.');
  return slug;
}

function summarizeState(state) {
  if (!state) return null;
  return {
    projectId: state.projectId || null,
    projectName: state.projectName || null,
    lifecycleState: state.lifecycleState || state.status || null,
    currentStageIndex: Number.isSafeInteger(state.currentStageIndex) ? state.currentStageIndex : null,
    currentStage: state.stages?.[state.currentStageIndex]?.name || null,
    deploymentTarget: state.deploymentTarget || null,
    updatedAt: state.updatedAt || null,
    pendingApprovals: Array.isArray(state.pendingApprovals) ? state.pendingApprovals.length : undefined
  };
}

function resultSummary(result) {
  return {
    success: result?.success === true,
    lifecycleState: result?.lifecycleState || result?.state?.lifecycleState || null,
    projectStatus: result?.projectStatus || null,
    deploymentStatus: result?.deploymentStatus || 'NOT DEPLOYED',
    releaseStatus: result?.releaseStatus || null,
    stack: result?.architecture?.stack || null,
    error: result?.error || null,
    accounting: 'IDE host billing and provider token usage are not exposed to ASEF; only local character-based token estimates and wall-clock limits apply.'
  };
}

function createAsefMcpServer({ projectDir, host = 'unknown', timeoutMs = 20 * 60 * 1000 } = {}) {
  const resolvedProjectDir = path.resolve(projectDir || process.cwd());
  if (!fs.existsSync(resolvedProjectDir) || !fs.statSync(resolvedProjectDir).isDirectory()) {
    throw new Error('Project workspace does not exist or is not a directory: ' + resolvedProjectDir);
  }
  const runs = new Map();
  let activeRunId = null;

  function getRecord(runId) {
    if (runId) {
      const found = runs.get(runId);
      if (!found) throw new Error('Unknown runId for this IDE host session. Use asef_get_status without a runId to inspect the workspace.');
      return found;
    }
    if (activeRunId && runs.has(activeRunId)) return runs.get(activeRunId);
    return null;
  }

  function createRunRecord() {
    const bridge = new IdeHostExecutionBridge({ host, timeoutMs });
    const orchestrator = new AutonomousOrchestrator(resolvedProjectDir, {
      backend: 'ide-host',
      trustedFixture: false,
      allowMockFallback: false,
      executorFn: payload => bridge.dispatch(payload),
      concurrencyLimit: 1,
      maxConcurrentPerProvider: 1
    });
    const runId = randomUUID();
    const record = { runId, bridge, orchestrator, promise: null, completed: false, result: null, error: null };
    runs.set(runId, record);
    activeRunId = runId;
    return record;
  }

  function workspaceHasExistingRun() {
    const stateFile = path.join(resolvedProjectDir, '.asef', 'pipeline-state.json');
    if (!fs.existsSync(stateFile)) return false;
    let state;
    try { state = JSON.parse(fs.readFileSync(stateFile, 'utf8')); }
    catch { throw new Error('Existing ASEF pipeline state is malformed; refusing to replace it.'); }
    if (!state || typeof state.lifecycleState !== 'string') {
      throw new Error('Existing ASEF pipeline state is not recognized; refusing to replace it.');
    }
    return true;
  }

  async function startProject(args) {
    if (activeRunId && runs.has(activeRunId) && !runs.get(activeRunId).completed) {
      throw new Error('An ASEF run is already active in this workspace. Use asef_get_status or asef_pause_project.');
    }
    const problemStatement = args.problemStatement;
    if (typeof problemStatement !== 'string' || !problemStatement.trim()) {
      throw new Error('problemStatement must be a non-empty string.');
    }
    if (Buffer.byteLength(problemStatement, 'utf8') > MAX_PROBLEM_BYTES) {
      throw new Error('problemStatement exceeds the 64 KiB limit.');
    }
    const deploymentTarget = args.deploymentTarget || 'none';
    if (deploymentTarget !== 'none') {
      throw new Error('IDE-hosted runs currently verify the workspace and create deployment artifacts only. Live staging and production promotion require the separately qualified operator-controlled release path.');
    }
    if (workspaceHasExistingRun()) {
      throw new Error('This workspace already has ASEF pipeline state. Inspect it with asef_get_status and continue it with asef_resume_project; do not overwrite a prior run.');
    }

    const projectName = projectSlug(args.projectName, path.basename(resolvedProjectDir));
    const projectId = projectSlug(args.projectId, projectName);
    const tokenBudget = args.tokenBudget ?? 250000;
    const wallClockMs = args.wallClockMs ?? 30 * 60 * 1000;
    const maxReworkCycles = args.maxReworkCycles ?? 1;
    const taskRetries = args.taskRetries ?? 1;
    if (!Number.isSafeInteger(tokenBudget) || tokenBudget < 1000 || tokenBudget > 2000000) {
      throw new Error('tokenBudget must be an integer between 1000 and 2000000.');
    }
    if (!Number.isSafeInteger(wallClockMs) || wallClockMs < 60000 || wallClockMs > 8 * 60 * 60 * 1000) {
      throw new Error('wallClockMs must be between 60000 and 28800000.');
    }
    if (!Number.isSafeInteger(maxReworkCycles) || maxReworkCycles < 0 || maxReworkCycles > 5) {
      throw new Error('maxReworkCycles must be between 0 and 5.');
    }
    if (!Number.isSafeInteger(taskRetries) || taskRetries < 0 || taskRetries > 5) {
      throw new Error('taskRetries must be between 0 and 5.');
    }

    const record = createRunRecord();
    record.promise = record.orchestrator.run({
      projectId,
      projectName,
      problemStatement: problemStatement.trim(),
      proposedStack: args.proposedStack || undefined,
      backend: 'ide-host',
      trustedFixture: false,
      allowMockFallback: false,
      allowMockVerification: false,
      autonomy: 'autonomous',
      approvalPolicy: 'risk-based',
      verification: 'strict',
      deploymentTarget,
      tokenBudget,
      costBudgetUsd: 0,
      wallClockMs,
      maxReworkCycles,
      taskRetries,
      timeoutMs,
      concurrencyLimit: 1,
      maxConcurrentPerProvider: 1,
      executorFn: payload => record.bridge.dispatch(payload)
    }).then(result => {
      record.result = result;
      record.completed = true;
      record.bridge.close('ASEF run reached a terminal state.');
      return result;
    }).catch(error => {
      record.error = error.message || String(error);
      record.completed = true;
      record.bridge.close(record.error);
      throw error;
    });
    record.promise.catch(() => {});
    return {
      runId: record.runId,
      projectDir: resolvedProjectDir,
      status: 'RUNNING',
      backend: 'ide-host',
      host,
      deploymentTarget,
      instruction: 'Call asef_next_assignment, execute the returned specialist prompt using this IDE session, submit the complete filepath-fenced result with asef_submit_result, and repeat until asef_get_status reports a terminal state.',
      accounting: 'No separate LLM API key is used. Host billing/token telemetry is not exposed to ASEF; ASEF cannot enforce a provider USD spend cap in this mode.'
    };
  }

  async function resumeProject(args) {
    if (activeRunId && runs.has(activeRunId) && !runs.get(activeRunId).completed) {
      throw new Error('An ASEF run is already active in this workspace.');
    }
    const stateFile = path.join(resolvedProjectDir, '.asef', 'pipeline-state.json');
    if (!fs.existsSync(stateFile)) throw new Error('No persisted ASEF pipeline exists in this workspace.');
    const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    if (state.runPolicy?.backend !== 'ide-host' || state.runPolicy?.executionKind !== 'ide-host') {
      throw new Error('This workspace was not admitted as an IDE-hosted run; refusing to change its execution backend.');
    }
    const record = createRunRecord();
    record.promise = record.orchestrator.resume({
      backend: 'ide-host',
      trustedFixture: false,
      allowMockFallback: false,
      allowMockVerification: false,
      executorFn: payload => record.bridge.dispatch(payload),
      concurrencyLimit: 1,
      maxConcurrentPerProvider: 1
    }).then(result => {
      record.result = result;
      record.completed = true;
      record.bridge.close('ASEF run reached a terminal state.');
      return result;
    }).catch(error => {
      record.error = error.message || String(error);
      record.completed = true;
      record.bridge.close(record.error);
      throw error;
    });
    record.promise.catch(() => {});
    return { runId: record.runId, status: 'RESUMING', projectDir: resolvedProjectDir, backend: 'ide-host', host };
  }

  async function getStatus(args) {
    const record = getRecord(args.runId);
    const state = record
      ? record.orchestrator.lifecycle.getState()
      : new AutonomousOrchestrator(resolvedProjectDir).lifecycle.getState();
    return {
      runId: record?.runId || null,
      running: Boolean(record && !record.completed),
      completed: Boolean(record?.completed),
      state: summarizeState(state),
      bridge: record?.bridge.getStatus() || null,
      result: record?.result ? resultSummary(record.result) : null,
      error: record?.error || null
    };
  }

  async function pauseProject(args) {
    const record = getRecord(args.runId);
    if (!record || record.completed) throw new Error('There is no active IDE-hosted run to pause.');
    if (typeof record.orchestrator.pause !== 'function') throw new Error('The orchestration engine does not expose a pause operation.');
    const state = record.orchestrator.pause(args.reason || 'Paused by the IDE host operator.');
    return { runId: record.runId, pauseRequested: true, state: summarizeState(state) };
  }

  const toolDefinitions = [
    {
      name: 'asef_start_project',
      description: 'Start a single durable ASEF software lifecycle in the current workspace using the already-authenticated IDE model session. No direct LLM API key is used. The current IDE adapter verifies the workspace and produces deployable artifacts; it does not perform live staging or production promotion.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['problemStatement'],
        properties: {
          problemStatement: { type: 'string', minLength: 1, maxLength: MAX_PROBLEM_BYTES, description: 'Complete product problem statement, business goals, users, and constraints.' },
          projectName: { type: 'string', maxLength: MAX_PROJECT_NAME },
          projectId: { type: 'string', maxLength: MAX_PROJECT_NAME },
          proposedStack: { type: 'string', maxLength: 100 },
          deploymentTarget: { type: 'string', enum: ['none'], default: 'none', description: 'Workspace verification and deployment-artifact generation only. Live promotion is a separate operator-controlled path.' },
          tokenBudget: { type: 'integer', minimum: 1000, maximum: 2000000, default: 250000 },
          wallClockMs: { type: 'integer', minimum: 60000, maximum: 28800000, default: 1800000 },
          maxReworkCycles: { type: 'integer', minimum: 0, maximum: 5, default: 1 },
          taskRetries: { type: 'integer', minimum: 0, maximum: 5, default: 1 }
        }
      }
    },
    {
      name: 'asef_next_assignment',
      description: 'Wait for the next work assignment from the ASEF control plane. Follow the prompt and attached specialist/skill/template instructions, then submit the complete filepath-fenced output with asef_submit_result. Repeat until the run becomes terminal.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: { waitMs: { type: 'integer', minimum: 0, maximum: MAX_WAIT_MS, default: 10000 } }
      }
    },
    {
      name: 'asef_submit_result',
      description: 'Submit the full result for the exact active assignment. Content must contain complete filepath:relative/path fenced artifacts required by the prompt. ASEF validates and writes artifacts, then independently verifies them.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['assignmentId', 'content'],
        properties: {
          assignmentId: { type: 'string', minLength: 1, maxLength: 80 },
          content: { type: 'string', minLength: 1, maxLength: 2 * 1024 * 1024 }
        }
      }
    },
    {
      name: 'asef_get_status',
      description: 'Read the durable lifecycle state, current stage, assignment queue and final verification/deployment outcome for this workspace.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: { runId: { type: 'string', maxLength: 80 } }
      }
    },
    {
      name: 'asef_pause_project',
      description: 'Request a controlled pause of the active ASEF run. Active work is cancelled at the orchestration boundary and can be resumed later.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          runId: { type: 'string', maxLength: 80 },
          reason: { type: 'string', maxLength: 500 }
        }
      }
    },
    {
      name: 'asef_resume_project',
      description: 'Resume a persisted ASEF IDE-hosted run after an IDE/MCP restart. The stored execution kind and policy are checked before work is resumed.',
      inputSchema: { type: 'object', additionalProperties: false, properties: {} }
    }
  ];

  async function callTool(name, args = {}) {
    switch (name) {
      case 'asef_start_project': return startProject(args);
      case 'asef_next_assignment': {
        const record = getRecord();
        if (!record) throw new Error('No active run. Start one with asef_start_project.');
        return record.bridge.nextAssignment(args.waitMs ?? 10000);
      }
      case 'asef_submit_result': {
        const record = getRecord();
        if (!record) throw new Error('No active run.');
        return record.bridge.submitResult(args.assignmentId, args.content);
      }
      case 'asef_get_status': return getStatus(args);
      case 'asef_pause_project': return pauseProject(args);
      case 'asef_resume_project': return resumeProject(args);
      default: throw new Error('Unknown ASEF tool: ' + name);
    }
  }

  async function handleMessage(message) {
    if (!message || message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
      if (message && Object.hasOwn(message, 'id')) {
        return { jsonrpc: '2.0', id: message.id, error: { code: -32600, message: 'Invalid JSON-RPC request.' } };
      }
      return null;
    }
    if (message.method.startsWith('notifications/')) return null;
    if (!Object.hasOwn(message, 'id')) return null;

    if (message.method === 'initialize') {
      const requested = message.params?.protocolVersion;
      const protocolVersion = SUPPORTED_PROTOCOLS.includes(requested) ? requested : SUPPORTED_PROTOCOLS[0];
      return {
        jsonrpc: '2.0',
        id: message.id,
        result: {
          protocolVersion,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
          instructions: 'ASEF owns lifecycle planning, task control, durable state, governance, artifact collection, independent verification and release evidence. The IDE host supplies model reasoning through the assignment/submit handshake.'
        }
      };
    }
    if (message.method === 'ping') {
      return { jsonrpc: '2.0', id: message.id, result: {} };
    }
    if (message.method === 'tools/list') {
      return { jsonrpc: '2.0', id: message.id, result: { tools: toolDefinitions } };
    }
    if (message.method === 'tools/call') {
      try {
        const result = await callTool(message.params?.name, message.params?.arguments || {});
        return { jsonrpc: '2.0', id: message.id, result: textResult(result) };
      } catch (error) {
        return { jsonrpc: '2.0', id: message.id, result: textResult({ error: error.message || String(error) }, true) };
      }
    }
    return { jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Method not found: ' + message.method } };
  }

  function close() {
    for (const record of runs.values()) record.bridge.close('MCP server is shutting down.');
  }

  return { handleMessage, callTool, toolDefinitions, close, projectDir: resolvedProjectDir };
}

function parseArgs(argv) {
  const result = { projectDir: process.cwd(), host: process.env.ASEF_IDE_HOST || 'unknown' };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--project-dir') {
      if (!argv[i + 1] || argv[i + 1].startsWith('--')) throw new Error('--project-dir requires a path.');
      result.projectDir = argv[++i];
    } else if (arg === '--host') {
      if (!argv[i + 1] || argv[i + 1].startsWith('--')) throw new Error('--host requires a value.');
      result.host = argv[++i];
    } else if (arg === '--assignment-timeout-ms') {
      const value = Number(argv[++i]);
      if (!Number.isSafeInteger(value)) throw new Error('--assignment-timeout-ms requires an integer.');
      result.timeoutMs = value;
    } else {
      throw new Error('Unknown ASEF MCP option: ' + arg);
    }
  }
  return result;
}

function startStdioServer(server, input = process.stdin, output = process.stdout) {
  let buffer = '';
  let closing = false;
  const send = message => {
    if (!message || closing) return;
    output.write(JSON.stringify(message) + '\n');
  };
  input.setEncoding('utf8');
  input.on('data', chunk => {
    buffer += chunk;
    if (Buffer.byteLength(buffer, 'utf8') > MAX_LINE_BYTES) {
      closing = true;
      server.close();
      process.stderr.write('ASEF MCP input exceeded the 3 MiB limit; closing stdio transport.\n');
      input.pause();
      return;
    }
    let newline;
    while ((newline = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (!line) continue;
      let message;
      try { message = JSON.parse(line); }
      catch {
        process.stderr.write('ASEF MCP received malformed JSON-RPC input.\n');
        continue;
      }
      Promise.resolve(server.handleMessage(message)).then(send).catch(error => {
        process.stderr.write('ASEF MCP request failed: ' + (error.message || String(error)) + '\n');
        if (Object.hasOwn(message, 'id')) send({
          jsonrpc: '2.0', id: message.id,
          error: { code: -32603, message: 'Internal ASEF MCP server error.' }
        });
      });
    }
  });
  input.on('end', () => {
    closing = true;
    server.close();
  });
  input.on('error', () => {
    closing = true;
    server.close();
  });
}

if (require.main === module) {
  try {
    const server = createAsefMcpServer(parseArgs(process.argv.slice(2)));
    startStdioServer(server);
    process.on('SIGINT', () => { server.close(); process.exit(0); });
    process.on('SIGTERM', () => { server.close(); process.exit(0); })
  } catch (error) {
    process.stderr.write('ASEF MCP startup failed: ' + (error.message || String(error)) + '\n');
    process.exitCode = 1;
  }
}

module.exports = { createAsefMcpServer, startStdioServer, parseArgs, summarizeState };
