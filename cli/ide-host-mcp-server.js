/**
 * ASEF's IDE-hosted MCP server.
 *
 * This is deliberately a stdio-only local control surface. It exposes workflow
 * operations, not an arbitrary shell or unrestricted filesystem API.
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const { AutonomousOrchestrator } = require('../engine/orchestrator/pipeline-manager');
const { IdeAgentBridge } = require('../engine/runtime/ide-agent-bridge');

const PROTOCOL_VERSION = '2026-07-28';
const SUPPORTED_PROTOCOL_VERSIONS = new Set([PROTOCOL_VERSION, '2025-11-25']);
const MAX_PROBLEM_LENGTH = 12000;

const TOOL_DEFINITIONS = [
  {
    name: 'asef_start_project',
    description: 'Start ASEF autonomous software delivery for the currently open repository. ASEF owns the lifecycle and queues specialist work; you execute each assigned prompt using this IDE session, then submit its complete artifact output with asef_submit_work. This uses the host login, not a separate model API key. Default target is none: verify and package without claiming a production deployment.',
    inputSchema: {
      type: 'object',
      properties: {
        problemStatement: { type: 'string', minLength: 20, maxLength: MAX_PROBLEM_LENGTH, description: 'The product problem, target users, core capabilities, constraints and expected outcome.' },
        projectName: { type: 'string', maxLength: 100, description: 'Optional product name.' },
        proposedStack: { type: 'string', maxLength: 100, description: 'Optional stack preference; ASEF evaluates it against requirements and supported execution profiles.' },
        deploymentTarget: { type: 'string', enum: ['none', 'production'], description: 'Use none by default. production requires the separately configured node-http-single-host-v1 contract and operator approval.' }
      },
      required: ['problemStatement'],
      additionalProperties: false
    }
  },
  {
    name: 'asef_next_work',
    description: 'Wait briefly for the next specialist work item from ASEF. Execute only the prompt returned by this tool. Return complete file artifacts in the required filepath fenced format using asef_submit_work. Repeat until ASEF reports a terminal run state.',
    inputSchema: {
      type: 'object',
      properties: {
        waitMs: { type: 'integer', minimum: 0, maximum: 20000, description: 'How long to wait for assigned work; maximum 20000 milliseconds.' }
      },
      additionalProperties: false
    }
  },
  {
    name: 'asef_submit_work',
    description: 'Submit the complete result for the exact ASEF work item leased to this IDE agent. The content must contain all changed files in the filepath fenced format requested by the work prompt. Do not claim tests passed unless ASEF independently ran them.',
    inputSchema: {
      type: 'object',
      properties: {
        workId: { type: 'string', minLength: 1, maxLength: 100 },
        leaseToken: { type: 'string', minLength: 20, maxLength: 200 },
        content: { type: 'string', minLength: 1, maxLength: 4194304 }
      },
      required: ['workId', 'leaseToken', 'content'],
      additionalProperties: false
    }
  },
  {
    name: 'asef_fail_work',
    description: 'Report that the current work item cannot be completed. ASEF records the failure and decides whether bounded retry/rework is allowed.',
    inputSchema: {
      type: 'object',
      properties: {
        workId: { type: 'string', minLength: 1, maxLength: 100 },
        leaseToken: { type: 'string', minLength: 20, maxLength: 200 },
        reason: { type: 'string', minLength: 1, maxLength: 2000 }
      },
      required: ['workId', 'leaseToken', 'reason'],
      additionalProperties: false
    }
  },
  {
    name: 'asef_project_status',
    description: 'Read the authoritative ASEF lifecycle status, current stage, run result and IDE bridge queue state.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false }
  },
  {
    name: 'asef_pause_project',
    description: 'Request a safe pause. ASEF stops new work and settles/cancels supported in-flight work before acknowledging the pause.',
    inputSchema: {
      type: 'object',
      properties: { reason: { type: 'string', maxLength: 500 } },
      additionalProperties: false
    }
  },
  {
    name: 'asef_resume_project',
    description: 'Resume the durable ASEF run after a pause, approval, or controller restart. The IDE-hosted model remains the worker; no provider key is required.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false }
  }
];

function requireString(value, label, min = 1, max = 12000) {
  if (typeof value !== 'string' || value.trim().length < min || value.length > max) {
    throw new Error(`${label} must be a string with ${min}-${max} characters.`);
  }
  return value.trim();
}

function createMcpRuntime(options = {}) {
  const requestedDir = path.resolve(options.projectDir || process.cwd());
  if (!fs.existsSync(requestedDir) || !fs.statSync(requestedDir).isDirectory()) {
    throw new Error('ASEF MCP requires an existing project directory.');
  }
  const projectDir = fs.realpathSync(requestedDir);
  const host = String(options.host || process.env.ASEF_AGENT_HOST || 'ide-host').slice(0, 80);
  const bridge = options.bridge || new IdeAgentBridge({
    host,
    maxInvocations: options.maxInvocations ?? 100,
    timeoutMs: options.timeoutMs ?? 10 * 60 * 1000
  });
  let orchestrator = null;
  let runPromise = null;
  let lastResult = null;

  const makeOrchestrator = () => new AutonomousOrchestrator(projectDir, {
    backend: 'ide-host',
    hostAgentBridge: bridge,
    autonomy: 'autonomous',
    approvalPolicy: 'risk-based',
    verification: 'strict',
    deploymentTarget: 'none',
    tokenBudget: 500000,
    costBudgetUsd: 10,
    timeoutMs: 10 * 60 * 1000,
    maxConcurrentPerProvider: 1,
    concurrencyLimit: 1,
    taskRetries: 1,
    maxReworkCycles: 2,
    wallClockMs: 60 * 60 * 1000
  });

  function launch(operation) {
    runPromise = Promise.resolve().then(operation).then(result => {
      lastResult = result;
      bridge.finishRun(result);
      return result;
    }).catch(error => {
      bridge.failRun(error);
      throw error;
    });
    // Avoid an unhandled rejection if the IDE host calls status before the run settles.
    runPromise.catch(() => {});
  }

  async function startProject(args) {
    if (bridge.getStatus().status === 'RUNNING') throw new Error('An ASEF run is already active in this workspace.');
    const problemStatement = requireString(args.problemStatement, 'problemStatement', 20, MAX_PROBLEM_LENGTH);
    const deploymentTarget = args.deploymentTarget || 'none';
    if (!['none', 'production'].includes(deploymentTarget)) throw new Error('Unsupported deployment target.');
    bridge.beginRun({ problemStatement, projectDir });
    orchestrator = makeOrchestrator();
    const projectId = `asef-${require('node:crypto').createHash('sha256').update(projectDir).digest('hex').slice(0, 12)}`;
    const config = {
      projectId,
      projectName: args.projectName ? requireString(args.projectName, 'projectName', 1, 100) : path.basename(projectDir),
      problemStatement,
      backend: 'ide-host',
      hostAgentBridge: bridge,
      deploymentTarget,
      autonomy: 'autonomous',
      approvalPolicy: 'risk-based',
      verification: 'strict',
      proposedStack: args.proposedStack ? requireString(args.proposedStack, 'proposedStack', 1, 100) : undefined,
      tokenBudget: 500000,
      costBudgetUsd: 10,
      timeoutMs: 10 * 60 * 1000,
      maxConcurrentPerProvider: 1,
      concurrencyLimit: 1,
      taskRetries: 1,
      maxReworkCycles: 2,
      wallClockMs: 60 * 60 * 1000
    };
    launch(() => orchestrator.run(config));
    return {
      started: true,
      projectId,
      projectDir,
      backend: 'ide-host',
      deploymentTarget,
      message: 'ASEF run started. Call asef_next_work to receive the first specialist assignment and continue the worker loop.'
    };
  }

  async function resumeProject() {
    if (bridge.getStatus().status === 'RUNNING') throw new Error('An ASEF run is already active.');
    bridge.beginRun({ resumed: true, projectDir });
    orchestrator = makeOrchestrator();
    launch(() => orchestrator.resume({ backend: 'ide-host', hostAgentBridge: bridge }));
    return { resumed: true, projectDir, message: 'ASEF resume requested. Call asef_next_work to receive pending specialist work.' };
  }

  async function getStatus() {
    if (!orchestrator) orchestrator = makeOrchestrator();
    let state = null;
    try { state = orchestrator.lifecycle.getState(); } catch (error) {
      return { bridge: bridge.getStatus(), lifecycleState: 'NOT_INITIALIZED', stateError: error.message };
    }
    if (!state) return { projectDir, lifecycleState: 'NOT_INITIALIZED', bridge: bridge.getStatus() };
    return {
      projectDir,
      lifecycleState: state.lifecycleState || state.status || 'UNKNOWN',
      currentStageIndex: state.currentStageIndex ?? null,
      projectId: state.projectId || null,
      problemStatement: state.problemStatement || null,
      bridge: bridge.getStatus(),
      lastResult: lastResult ? {
        success: lastResult.success === true,
        lifecycleState: lastResult.lifecycleState || null,
        projectStatus: lastResult.projectStatus || null,
        deploymentStatus: lastResult.deploymentStatus || 'NOT DEPLOYED',
        releaseStatus: lastResult.releaseStatus || null,
        error: lastResult.error || null
      } : null
    };
  }

  async function callTool(name, args = {}) {
    switch (name) {
      case 'asef_start_project':
        return startProject(args);
      case 'asef_next_work':
        return bridge.nextWork({ waitMs: args.waitMs ?? 15000 });
      case 'asef_submit_work':
        return bridge.submitWork({
          workId: args.workId,
          leaseToken: args.leaseToken,
          content: args.content
        });
      case 'asef_fail_work':
        return bridge.failWork(args);
      case 'asef_project_status':
        return getStatus();
      case 'asef_pause_project': {
        if (!orchestrator) throw new Error('No ASEF orchestrator is active in this session.');
        const state = orchestrator.pause(requireString(args.reason || 'Paused by IDE operator', 'reason', 1, 500));
        return { requested: true, lifecycleState: state.lifecycleState || state.status || null };
      }
      case 'asef_resume_project':
        return resumeProject();
      default:
        throw new Error(`Unknown ASEF tool: ${name}`);
    }
  }

  return {
    projectDir,
    bridge,
    callTool,
    getStatus,
    getRunPromise: () => runPromise,
    getOrchestrator: () => orchestrator,
    getTools: () => TOOL_DEFINITIONS
  };
}

function createProtocolServer(runtime) {
  let initialized = false;

  async function dispatch(message) {
    if (!message || message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
      return { jsonrpc: '2.0', id: message?.id ?? null, error: { code: -32600, message: 'Invalid JSON-RPC request.' } };
    }
    const hasId = Object.prototype.hasOwnProperty.call(message, 'id');
    if (!hasId) {
      // Notifications do not receive a response.
      if (message.method === 'notifications/initialized') initialized = true;
      return null;
    }
    if (message.method === 'initialize') {
      const requested = message.params?.protocolVersion;
      const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.has(requested) ? requested : PROTOCOL_VERSION;
      initialized = true;
      return {
        jsonrpc: '2.0', id: message.id,
        result: {
          protocolVersion,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'asef-ide-host', version: '1.1.0' },
          instructions: 'ASEF controls lifecycle, policy and independent verification. The IDE model is a scoped work executor.'
        }
      };
    }
    if (message.method === 'ping') return { jsonrpc: '2.0', id: message.id, result: {} };
    if (!initialized) {
      return { jsonrpc: '2.0', id: message.id, error: { code: -32002, message: 'Server is not initialized.' } };
    }
    if (message.method === 'tools/list') {
      return { jsonrpc: '2.0', id: message.id, result: { tools: TOOL_DEFINITIONS } };
    }
    if (message.method === 'tools/call') {
      const name = message.params?.name;
      const args = message.params?.arguments || {};
      try {
        const result = await runtime.callTool(name, args);
        const text = JSON.stringify(result, null, 2);
        return {
          jsonrpc: '2.0',
          id: message.id,
          result: { content: [{ type: 'text', text }], structuredContent: result }
        };
      } catch (error) {
        return {
          jsonrpc: '2.0',
          id: message.id,
          result: { isError: true, content: [{ type: 'text', text: String(error?.message || error) }] }
        };
      }
    }
    return { jsonrpc: '2.0', id: message.id, error: { code: -32601, message: `Method not found: ${message.method}` } };
  }

  return { dispatch };
}

function runStdioServer(options = {}) {
  const runtime = createMcpRuntime(options);
  const protocol = createProtocolServer(runtime);
  const input = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  input.on('line', async line => {
    if (!line.trim()) return;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error.' } }) + '\n');
      return;
    }
    try {
      const response = await protocol.dispatch(message);
      if (response) process.stdout.write(JSON.stringify(response) + '\n');
    } catch (error) {
      if (Object.prototype.hasOwnProperty.call(message || {}, 'id')) {
        process.stdout.write(JSON.stringify({
          jsonrpc: '2.0',
          id: message.id,
          error: { code: -32603, message: String(error?.message || error).slice(0, 2000) }
        }) + '\n');
      }
    }
  });
  input.on('close', () => {
    runtime.bridge.close('IDE host disconnected');
  });
  console.error(`ASEF MCP server listening on stdio for ${runtime.projectDir}`);
  return runtime;
}

module.exports = {
  PROTOCOL_VERSION,
  TOOL_DEFINITIONS,
  createMcpRuntime,
  createProtocolServer,
  runStdioServer
};
