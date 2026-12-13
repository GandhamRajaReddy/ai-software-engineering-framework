/**
 * Provider Execution Manager (Multi-Agent Dispatch & Fallback Provenance)
 * Dispatches tasks to Claude Code CLI, Codex CLI, Direct LLMs, or isolated Mock.
 * Strictly records fallback chains, tracks actual execution providers, and prevents
 * mock results from posing as real model execution.
 */

const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const { ProviderManager } = require('../resources/provider_management');
const { sanitizeEnvironment, killProcessTree } = require('./execution-sandbox');

const SUPPORTED_BACKENDS = new Set(['direct-llm', 'claude-code', 'codex', 'mock']);

function responseProvenance(result) {
  return {
    provider: result.provider || null,
    model: result.model || null,
    usage: result.usage || null,
    usageSource: result.usageSource || 'unavailable',
    usageDetails: result.usageDetails || {},
    accountingSupported: result.accountingSupported !== false,
    executionProvider: result.executionProvider || null,
    requestId: result.requestId || null,
    completionId: result.completionId || null,
    finishReason: result.finishReason || null,
    refused: Boolean(result.refused),
    providerAttempts: result.providerAttempts || []
  };
}

class ProviderExecutionManager {
  constructor(options = {}) {
    this.requestedBackend = options.backend || process.env.ASEF_AGENT_BACKEND || 'direct-llm';
    this.allowMockFallback = options.allowMockFallback !== undefined
      ? options.allowMockFallback
      : (process.env.NODE_ENV === 'test' || options.isTest || process.env.ASEF_ALLOW_MOCK === 'true');
    this.projectDir = path.resolve(options.projectDir || process.cwd());
    this.providerManager = options.providerManager || new ProviderManager();
    this.hostAgentBridge = options.hostAgentBridge || null;
  }

  /**
   * Dispatches task to provider with full fallback tracking, health verification, and rate limiting
   */
  async execute(prompt, stage, options = {}) {
    const assertActive = result => {
      const signal = [options.signal, options.abortSignal].find(item => item?.aborted);
      if (signal) {
        const error = new Error('Provider execution cancelled.', { cause: signal.reason });
        error.name = signal.reason?.name === 'TimeoutError' ? 'TimeoutError' : 'AbortError';
        error.providerEvidence = result?.providerEvidence || null;
        throw error;
      }
    };
    assertActive();
    const fallbackChain = [];
    const targetBackend = options.backend || this.requestedBackend;
    if (!SUPPORTED_BACKENDS.has(targetBackend) && targetBackend !== 'ide-host') {
      throw new Error(`Unsupported agent backend "${targetBackend}". Supported backends: ${Array.from(SUPPORTED_BACKENDS).join(', ')}, ide-host.`);
    }
    if (targetBackend === 'ide-host') {
      if (!this.hostAgentBridge) throw new Error('The ide-host backend requires an active ASEF IDE work bridge.');
      if (typeof options.onDispatch === 'function') options.onDispatch();
      const result = await this.hostAgentBridge.request({
        prompt,
        stage,
        task: options.task || null,
        agentId: stage.agent || null,
        signal: options.abortSignal || options.signal || null,
        timeoutMs: options.timeoutMs
      });
      assertActive(result);
      return {
        content: result.content,
        requestedBackend: 'ide-host',
        actualBackend: 'ide-host',
        provider: 'ide-host',
        model: null,
        usage: null,
        usageSource: 'host-session-unavailable',
        accountingSupported: false,
        executionProvider: result.executionProvider || this.hostAgentBridge.host || 'ide-host',
        requestId: result.requestId || null,
        completionId: result.completionId || null,
        finishReason: result.finishReason || 'end_turn',
        refused: false,
        isMock: false,
        fallbackChain: [{ backend: 'ide-host', success: true, error: null, evidence: null, timestamp: new Date().toISOString() }]
      };
    }
    const requiredCapabilities = options.requiredCapabilities || [];

    // 1. Primary Attempt
    let result = { success: false, error: 'Provider unavailable, unhealthy, or rate-limited' };
    
    // Check capability validation if capabilities required
    const providerMeta = { id: targetBackend, capabilities: ['code_generation', 'reasoning', 'file_editing'] };
    const hasCapabilities = this.providerManager.validateCapabilities(providerMeta, requiredCapabilities);
    
    // Rate limit bucket check
    const bucket = this.providerManager.getTokenBucket(targetBackend);
    const hasTokens = bucket.tryConsume(1);

    if (!hasCapabilities) {
      result.error = `Provider ${targetBackend} lacks required capabilities: ${requiredCapabilities.join(', ')}`;
    } else if (!hasTokens) {
      result.error = `Provider ${targetBackend} token bucket exhausted (rate limit exceeded)`;
      this.providerManager.recordRateLimit(targetBackend);
    } else if (this.providerManager.isProviderAvailable(targetBackend)) {
      const health = await this.providerManager.checkProviderHealth(targetBackend);
      if (!health.healthy) {
        result.error = `Provider ${targetBackend} health check failed: ${health.reason || 'unhealthy'}`;
      } else {
        assertActive();
        result = await this.tryBackend(targetBackend, prompt, stage, options);
        if (result.success) {
          this.providerManager.recordSuccess(targetBackend);
        } else if (result.error && (result.error.includes('429') || result.error.includes('rate limit'))) {
          this.providerManager.recordRateLimit(targetBackend);
        }
      }
    }

    assertActive(result);

    fallbackChain.push({
      backend: targetBackend,
      success: result.success,
      error: result.error || null,
      evidence: result.providerEvidence || null,
      timestamp: new Date().toISOString()
    });

    if (result.success) {
      return {
        content: result.content,
        requestedBackend: targetBackend,
        actualBackend: targetBackend,
        ...responseProvenance({ ...result, provider: result.provider || targetBackend }),
        isMock: targetBackend === 'mock',
        fallbackChain
      };
    }

    if (options.strictProvider || ['cancelled', 'timeout'].includes(result.providerEvidence?.failureKind)) {
      const error = new Error(result.error || 'Pinned provider dispatch failed.');
      error.name = result.errorName || 'Error';
      error.providerEvidence = result.providerEvidence || null;
      error.providerAttempts = result.providerAttempts || [];
      throw error;
    }

    // 2. Select next healthy fallback provider
    const candidateFallbacks = [
      { id: 'direct-llm', capabilities: ['code_generation', 'reasoning', 'file_editing'] },
      { id: 'mock', capabilities: ['code_generation', 'reasoning', 'file_editing'] }
    ].filter(p => p.id !== targetBackend);

    const nextHealthy = await this.providerManager.selectHealthyProvider(candidateFallbacks, requiredCapabilities);

    if (nextHealthy && nextHealthy.id === 'direct-llm') {
      const fbBucket = this.providerManager.getTokenBucket('direct-llm');
      if (fbBucket.tryConsume(1)) {
        const fallbackResult = await this.tryBackend('direct-llm', prompt, stage, options);
        assertActive(fallbackResult);
        if (['cancelled', 'timeout'].includes(fallbackResult.providerEvidence?.failureKind)) {
          const error = new Error(fallbackResult.error);
          error.name = fallbackResult.errorName || 'Error';
          error.providerEvidence = fallbackResult.providerEvidence;
          throw error;
        }
        if (fallbackResult.success) {
          this.providerManager.recordSuccess('direct-llm');
        } else if (fallbackResult.error && (fallbackResult.error.includes('429') || fallbackResult.error.includes('rate limit'))) {
          this.providerManager.recordRateLimit('direct-llm');
        }

        fallbackChain.push({
          backend: 'direct-llm',
          success: fallbackResult.success,
          error: fallbackResult.error || null,
          evidence: fallbackResult.providerEvidence || null,
          timestamp: new Date().toISOString()
        });

        if (fallbackResult.success) {
          return {
            content: fallbackResult.content,
            requestedBackend: targetBackend,
            actualBackend: 'direct-llm',
            ...responseProvenance({ ...fallbackResult, provider: fallbackResult.provider || 'direct-llm' }),
            isMock: false,
            fallbackChain
          };
        }
      }
    }

    // 3. Fallback to Mock if permitted by configuration
    if (this.allowMockFallback) {
      assertActive();
      const mockResult = await this.tryBackend('mock', prompt, stage);
      fallbackChain.push({
        backend: 'mock',
        success: mockResult.success,
        error: null,
        timestamp: new Date().toISOString()
      });

      return {
        content: mockResult.content,
        requestedBackend: targetBackend,
        actualBackend: 'mock',
        isMock: true, // EXPLICITLY TAGGED AS MOCK
        fallbackChain
      };
    }

    throw new Error(`All agent execution backends failed. Fallback chain: ${JSON.stringify(fallbackChain)}`);
  }

  /**
   * Attempts a specific execution backend
   */
  async tryBackend(backend, prompt, stage, options = {}) {
    const timeoutMs = options.timeoutMs || 120000;
    const abortSignal = options.abortSignal || null;
    if (abortSignal && abortSignal.aborted) {
      return { success: false, error: 'Provider execution cancelled via abortSignal' };
    }
    switch (backend) {
      case 'claude-code':
        return this.invokeClaudeCLI(prompt, timeoutMs, abortSignal);
      case 'codex':
        return this.invokeCodexCLI(prompt, timeoutMs, abortSignal);
      case 'direct-llm':
        return this.invokeDirectLLM(prompt, stage, options);
      case 'mock':
        if (!this.allowMockFallback && this.requestedBackend !== 'mock') {
          throw new Error('Mock backend execution blocked when allowMockFallback is false.');
        }
        return { success: true, isMock: true, content: this.generateMockContent(stage) };
      default:
        throw new Error(`Unsupported backend "${backend}" in tryBackend.`);
    }
  }

  /**
   * Resolves a Windows npm global CLI wrapper (.cmd) to its underlying Node script when possible
   * so spawn(shell: false) never triggers CVE-2024-27980 EINVAL on Windows Node >= 20.12.
   */
  _resolveCliSpawnTarget(binName, cliArgs) {
    if (process.platform !== 'win32') {
      return { executable: binName, args: cliArgs };
    }
    const appDataNpm = process.env.APPDATA ? path.join(process.env.APPDATA, 'npm') : null;
    const candidateScripts = {
      claude: appDataNpm ? [path.join(appDataNpm, 'node_modules', '@anthropic-ai', 'claude-code', 'cli.js')] : [],
      codex: appDataNpm ? [
        path.join(appDataNpm, 'node_modules', '@openai', 'codex', 'bin', 'codex.js'),
        path.join(appDataNpm, 'node_modules', '@openai', 'codex', 'dist', 'cli.js')
      ] : []
    };
    for (const scriptPath of (candidateScripts[binName] || [])) {
      if (fs.existsSync(scriptPath)) {
        return { executable: process.execPath, args: [scriptPath, ...cliArgs] };
      }
    }
    return { executable: `${binName}.cmd`, args: cliArgs };
  }

  _invokeCliBinary(binName, cliArgs, label, timeoutMs = 120000, abortSignal = null) {
    return new Promise((resolve) => {
      if (abortSignal && abortSignal.aborted) {
        resolve({ success: false, error: `${label} cancelled before spawn` });
        return;
      }

      let stdout = '';
      let stderr = '';
      let settled = false;
      let timer = null;
      let onAbort = null;

      const safeResolve = (val) => {
        if (!settled) {
          settled = true;
          if (timer) clearTimeout(timer);
          if (abortSignal && onAbort) abortSignal.removeEventListener('abort', onAbort);
          resolve(val);
        }
      };

      const allowedProviderKeys = binName === 'claude'
        ? ['ANTHROPIC_API_KEY']
        : (binName === 'codex' ? ['OPENAI_API_KEY'] : []);
      const childEnv = sanitizeEnvironment(process.env, allowedProviderKeys);
      const resolved = this._resolveCliSpawnTarget(binName, cliArgs);
      let child;
      try {
        child = spawn(resolved.executable, resolved.args, {
          cwd: this.projectDir,
          env: childEnv,
          detached: process.platform !== 'win32',
          shell: false,
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true
        });
      } catch (err) {
        safeResolve({ success: false, error: `${label} spawn error: ${err.message}` });
        return;
      }

      if (abortSignal) {
        onAbort = () => {
          killProcessTree(child);
          safeResolve({ success: false, error: `${label} aborted via cancellation signal` });
        };
        abortSignal.addEventListener('abort', onAbort, { once: true });
      }

      timer = setTimeout(() => {
        killProcessTree(child);
        safeResolve({ success: false, error: `${label} timed out after ${timeoutMs}ms` });
      }, timeoutMs);

      child.stdout.on('data', d => { stdout += d.toString(); });
      child.stderr.on('data', d => { stderr += d.toString(); });

      child.on('close', code => {
        if (code === 0 && stdout.trim()) {
          safeResolve({ success: true, content: stdout.trim(), provider: binName });
        } else {
          safeResolve({ success: false, error: stderr.trim() || `${label} exited with code ${code}` });
        }
      });

      child.on('error', err => {
        safeResolve({ success: false, error: `${label} spawn error: ${err.message}` });
      });
    });
  }

  /**
   * Invokes Claude Code CLI shell-free
   */
  async invokeClaudeCLI(prompt, timeoutMs = 120000, abortSignal = null) {
    return this._invokeCliBinary('claude', ['-p', prompt], 'Claude CLI', timeoutMs, abortSignal);
  }

  /**
   * Invokes Codex CLI shell-free
   */
  async invokeCodexCLI(prompt, timeoutMs = 120000, abortSignal = null) {
    return this._invokeCliBinary('codex', ['exec', prompt], 'Codex CLI', timeoutMs, abortSignal);
  }

  /**
   * Direct LLM invocation with failover
   */
  async invokeDirectLLM(prompt, stage, options = {}) {
    const apiKey = process.env.OPENROUTER_API_KEY ||
                   process.env.GEMINI_API_KEY ||
                   process.env.GROQ_API_KEY ||
                   process.env.ANTHROPIC_API_KEY ||
                   process.env.OPENAI_API_KEY;

    if (!apiKey) {
      return { success: false, error: 'No API keys configured for direct LLM execution' };
    }

    try {
      const { UnifiedLLMClient } = require('../resources/free_llm_apis/unified_llm_client');
      const client = new UnifiedLLMClient({ timeoutMs: options.timeoutMs || 120000 });
      const messages = [
        { role: 'system', content: `You are specialist persona "${stage.agent}". Output clean complete files formatted with \`\`\`filepath:relative/path.ext.` },
        { role: 'user', content: prompt }
      ];
      const response = await (client.chatCompletion ? client.chatCompletion(messages, options) : client.complete(messages, options));
      const content = response.content || (response.choices && response.choices[0] && response.choices[0].message ? response.choices[0].message.content : '');
      return {
        success: true,
        content,
        ...responseProvenance({ ...response, provider: response.provider || 'direct-llm' })
      };
    } catch (e) {
      return { success: false, error: `Direct LLM client error: ${e.message}`, errorName: e.name,
        providerEvidence: e.providerEvidence || null, providerAttempts: e.providerAttempts || [] };
    }

  }

  /**
   * Generates deterministic mock content for testing and dry-runs
   */
  generateMockContent(stage) {
    let mockContent = `# Automated Output: ${stage.name} (${stage.id})\n\n`;
    mockContent += `> **Executed Agent Persona:** \`${stage.agent}\`\n`;
    mockContent += `> **Primary Skill:** \`${stage.skill}\`\n`;
    mockContent += `> **Execution Mode:** \`MOCK_TEST_RUN\`\n`;
    mockContent += `> **Timestamp:** ${new Date().toISOString()}\n\n`;

    if (stage.targetArtifact) {
      mockContent += `\`\`\`filepath:${stage.targetArtifact}\n`;
      mockContent += `# ${stage.name}\n\n`;
      mockContent += `## 1. Summary\nAuto-scaffolded verified contract for stage ${stage.id}.\n\n`;
      mockContent += `## 2. Invariants & Guarantees\n- All requirements mapped to tests\n- Clean architecture adhered to\n`;
      mockContent += `\`\`\`\n`;
    }

    return mockContent;
  }
}

module.exports = {
  ProviderExecutionManager
};
