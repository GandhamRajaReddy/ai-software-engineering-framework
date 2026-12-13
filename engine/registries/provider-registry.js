/**
 * Provider Registry & Circuit Breaker Manager
 * Extends resources/provider_management.js with explicit provider capability catalogs,
 * context windows, pricing rates, and CLOSED / OPEN / HALF_OPEN circuit breakers.
 */

const { ProviderManager } = require('../../resources/provider_management');

const DEFAULT_PROVIDERS = {
  'direct-llm': {
    id: 'direct-llm',
    name: 'Unified Direct LLM Router',
    capabilities: ['code_generation', 'reasoning', 'long_context', 'file_editing'],
    contextWindow: 128000,
    costPer1kInputUsd: 0.0005,
    costPer1kOutputUsd: 0.0015,
    priority: 1
  },
  'claude-code': {
    id: 'claude-code',
    name: 'Claude Code CLI',
    capabilities: ['code_generation', 'reasoning', 'long_context', 'tool_use', 'file_editing'],
    contextWindow: 200000,
    costPer1kInputUsd: 0.003,
    costPer1kOutputUsd: 0.015,
    priority: 2
  },
  codex: {
    id: 'codex',
    name: 'Codex CLI',
    capabilities: ['code_generation', 'reasoning', 'tool_use', 'file_editing'],
    contextWindow: 128000,
    costPer1kInputUsd: 0.0025,
    costPer1kOutputUsd: 0.010,
    priority: 3
  },
  'ide-host': {
    id: 'ide-host',
    name: 'Authenticated IDE model session (provider billing not exposed)',
    capabilities: ['code_generation', 'reasoning', 'long_context', 'tool_use', 'file_editing'],
    contextWindow: 128000,
    costPer1kInputUsd: 0,
    costPer1kOutputUsd: 0,
    accounting: 'host-managed-unreported',
    priority: 4
  },
  mock: {
    id: 'mock',
    name: 'Deterministic Offline Simulator (Non-Production)',
    capabilities: ['code_generation', 'reasoning', 'file_editing'],
    contextWindow: 32000,
    costPer1kInputUsd: 0,
    costPer1kOutputUsd: 0,
    priority: 99,
    isMock: true
  }
};

class ProviderRegistry {
  constructor(options = {}) {
    this.providerManager = options.providerManager || new ProviderManager(options);
    this.providers = new Map();
    this.circuitBreakers = new Map(); // id -> { state: CLOSED|OPEN|HALF_OPEN, failures, openedAt }
    this.failureThreshold = options.failureThreshold || 3;
    this.recoveryTimeoutMs = options.recoveryTimeoutMs || 30000;

    for (const [id, spec] of Object.entries(DEFAULT_PROVIDERS)) {
      this.providers.set(id, { ...spec });
      this.circuitBreakers.set(id, { state: 'CLOSED', failures: 0, openedAt: null });
    }
  }

  getProvider(id) {
    return this.providers.get(id) || null;
  }

  listProviders() {
    return Array.from(this.providers.values());
  }

  registerProvider(spec) {
    if (!spec || !spec.id) throw new Error('Provider spec must include an id');
    this.providers.set(spec.id, spec);
    if (!this.circuitBreakers.has(spec.id)) {
      this.circuitBreakers.set(spec.id, { state: 'CLOSED', failures: 0, openedAt: null });
    }
  }

  getCircuitState(providerId) {
    const cb = this.circuitBreakers.get(providerId) || { state: 'CLOSED', failures: 0, openedAt: null };
    if (cb.state === 'OPEN' && cb.openedAt && (Date.now() - cb.openedAt) >= this.recoveryTimeoutMs) {
      cb.state = 'HALF_OPEN';
      this.circuitBreakers.set(providerId, cb);
    }
    return cb;
  }

  recordProviderSuccess(providerId) {
    this.providerManager.recordSuccess(providerId);
    this.circuitBreakers.set(providerId, { state: 'CLOSED', failures: 0, openedAt: null });
  }

  recordProviderFailure(providerId, isRateLimit = false) {
    if (isRateLimit) {
      this.providerManager.recordRateLimit(providerId);
    }
    const cb = this.circuitBreakers.get(providerId) || { state: 'CLOSED', failures: 0, openedAt: null };
    cb.failures += 1;
    if (cb.failures >= this.failureThreshold) {
      cb.state = 'OPEN';
      cb.openedAt = Date.now();
    }
    this.circuitBreakers.set(providerId, cb);
  }

  estimateCostCeilingUsd(usage) {
    return Math.max(...Object.keys(DEFAULT_PROVIDERS).map(id => this.estimateCostUsd(id, usage)));
  }

  estimateCostUsd(providerId, usage = {}) {
    const meta = this.getProvider(providerId) || DEFAULT_PROVIDERS['direct-llm'];
    const promptTokens = usage.promptTokens || 0;
    const completionTokens = usage.completionTokens || 0;
    return ((promptTokens / 1000) * (meta.costPer1kInputUsd || 0)) +
           ((completionTokens / 1000) * (meta.costPer1kOutputUsd || 0));
  }

  /**
   * Checks whether a provider is configured with credentials or binary availability
   */
  isConfigured(providerId) {
    if (providerId === 'mock') return true;
    if (providerId === 'direct-llm') {
      return Boolean(
        process.env.ANTHROPIC_API_KEY ||
        process.env.OPENAI_API_KEY ||
        process.env.GROQ_API_KEY ||
        process.env.GEMINI_API_KEY ||
        process.env.OPENROUTER_API_KEY
      );
    }
    return true;
  }

  async selectBestProvider(requiredCapabilities = [], options = {}) {
    const allowMock = Boolean(options.allowMockFallback);
    const candidates = this.listProviders()
      .filter(p => allowMock || !p.isMock)
      .filter(p => {
        const cb = this.getCircuitState(p.id);
        return cb.state !== 'OPEN';
      })
      .sort((a, b) => a.priority - b.priority);

    return this.providerManager.selectHealthyProvider(candidates, requiredCapabilities);
  }
}

module.exports = {
  ProviderRegistry,
  DEFAULT_PROVIDERS
};
