/**
 * Capability-Scoped Deny-By-Default Tool Registry
 * Enforces: valid registered agent identity, explicit KNOWN_TOOLS allowlist,
 * agent allowed_tools grants, RiskClassifier + PermissionPolicy checks,
 * project root containment, active worker lease/fence validation, and EventStore logging.
 */

const fs = require('fs');
const path = require('path');
const { executeInSandbox } = require('../../cli/execution-sandbox');
const { writeArtifactSafely, validatePathContainment } = require('../../cli/artifact-integrity-manager');
const { scanDirectory } = require('../../cli/skillspector-scanner');

const KNOWN_TOOLS = new Set([
  'read_file',
  'list_files',
  'write_artifact',
  'run_tests',
  'scan_security',
  'http_probe',
  'verify_grounding',
  'docker_build',
  'docker_run',
  'sign_manifest'
]);

class ToolRegistry {
  constructor(projectDir = process.cwd(), options = {}) {
    this.projectDir = path.resolve(projectDir);
    this.agentRegistry = options.agentRegistry || null;
    this.eventStore = options.eventStore || null;
    this.governanceEngine = options.governanceEngine || null;
  }

  /**
   * Authorizes whether a specific registered agent is allowed to invoke a known tool
   */
  authorize(agentId, toolName, operationContext = {}) {
    if (!toolName || !KNOWN_TOOLS.has(toolName)) {
      throw new Error(`[ToolRegistry BLOCKED] Unknown tool "${toolName}" rejected by deny-by-default policy.`);
    }

    if (!agentId || typeof agentId !== 'string') {
      throw new Error(`[ToolRegistry BLOCKED] Valid registered agent identity is required for tool "${toolName}".`);
    }

    if (this.agentRegistry) {
      const agent = this.agentRegistry.getAgent(agentId);
      if (!agent) {
        throw new Error(`[ToolRegistry BLOCKED] Unregistered agent identity "${agentId}" rejected.`);
      }
      if (!Array.isArray(agent.allowed_tools) || !agent.allowed_tools.includes(toolName)) {
        throw new Error(`[ToolRegistry BLOCKED] Agent "${agent.agent_id}" is not authorized to invoke tool "${toolName}". Allowed: [${(agent.allowed_tools || []).join(', ')}]`);
      }
    }

    if (this.governanceEngine) {
      const check = this.governanceEngine.evaluateToolPermission(toolName, agentId, operationContext);
      if (!check.allowed) {
        const err = new Error(`[Governance BLOCKED] Tool "${toolName}" denied by policy: ${check.reason}`);
        err.requiresApproval = Boolean(check.requiresApproval);
        throw err;
      }
    }

    return true;
  }

  _recordToolEvent(agentId, toolName, summary, pipelineState = 'EXECUTING', stageIndex = null) {
    if (!this.eventStore) return;
    try {
      this.eventStore.append({
        type: 'TOOL_INVOKED',
        pipelineState,
        stageIndex,
        actor: agentId,
        payload: { tool: toolName, ...summary }
      });
    } catch (e) {
      // Non-fatal logging fallback
    }
  }

  readFile(agentId, relPath, meta = {}) {
    this.authorize(agentId, 'read_file', { relPath });
    const { absolutePath, relativePath } = validatePathContainment(relPath, this.projectDir);
    if (!fs.existsSync(absolutePath)) {
      throw new Error(`File not found: ${relativePath}`);
    }
    const content = fs.readFileSync(absolutePath, 'utf8');
    this._recordToolEvent(agentId, 'read_file', { relativePath, bytes: content.length }, meta.pipelineState, meta.stageIndex);
    return content;
  }

  listFiles(agentId, relDir = '.', meta = {}) {
    this.authorize(agentId, 'list_files', { relDir });
    const targetDir = path.resolve(this.projectDir, relDir);
    const rel = path.relative(this.projectDir, targetDir);
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new Error(`Path traversal blocked listing directory: ${relDir}`);
    }

    const files = [];
    const ignored = new Set(['.git', 'node_modules', '.asef', '__pycache__', '.venv']);
    const walk = (dir) => {
      if (!fs.existsSync(dir)) return;
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (ignored.has(entry.name)) continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
        } else {
          files.push(path.relative(this.projectDir, full).replace(/\\/g, '/'));
        }
      }
    };
    walk(targetDir);
    this._recordToolEvent(agentId, 'list_files', { count: files.length }, meta.pipelineState, meta.stageIndex);
    return files;
  }

  writeArtifact(agentId, relPath, content, meta = {}) {
    const commit = assertOwnership => {
      this.authorize(agentId, 'write_artifact', { relPath, ...meta });
      const record = writeArtifactSafely(relPath, content, this.projectDir, {
        stageIndex: meta.stageIndex,
        author: agentId,
        expectedBaseHashes: meta.expectedBaseHashes,
        allowedPaths: meta.allowedPaths,
        forbiddenPaths: meta.forbiddenPaths,
        leaseGuard: () => { assertOwnership?.(); meta.leaseGuard?.(); }
      });
      this._recordToolEvent(agentId, 'write_artifact', { relativePath: record.relativePath, sha256: record.sha256, bytes: record.bytes }, meta.pipelineState, meta.stageIndex);
      return record;
    };
    return typeof meta.commitWithLease === 'function' ? meta.commitWithLease(commit) : commit();
  }

  async runTests(agentId, command, options = {}) {
    this.authorize(agentId, 'run_tests', { command, ...options });
    const res = await executeInSandbox(command, {
      projectDir: this.projectDir,
      cwd: options.cwd || this.projectDir,
      timeoutMs: options.timeoutMs || 120000
    });
    this._recordToolEvent(agentId, 'run_tests', { command, exitCode: res.exitCode, passed: res.passed, durationMs: res.durationMs }, options.pipelineState, options.stageIndex);
    return res;
  }

  scanSecurity(agentId, targetSubdir = '.', meta = {}) {
    this.authorize(agentId, 'scan_security', { targetSubdir });
    const fullTarget = path.resolve(this.projectDir, targetSubdir);
    const rel = path.relative(this.projectDir, fullTarget);
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new Error(`Path traversal blocked scanning security target: ${targetSubdir}`);
    }
    const res = scanDirectory(fullTarget, ['.js', '.ts', '.jsx', '.tsx', '.py', '.go', '.sh', '.md']);
    this._recordToolEvent(agentId, 'scan_security', {
      targetSubdir,
      scannedFiles: res.scannedFiles,
      critical: res.summary.critical,
      high: res.summary.high,
      passed: res.passed
    }, meta.pipelineState, meta.stageIndex);
    return res;
  }
}

module.exports = {
  ToolRegistry,
  KNOWN_TOOLS
};
