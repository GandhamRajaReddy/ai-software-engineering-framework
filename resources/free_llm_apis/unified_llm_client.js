/**
 * Unified Failover LLM Client
 * Cloud providers with auto-failover; explicitly selected local Ollama is fail-closed,
 * bounded timeouts and normalized provider-reported usage. Missing usage is
 * unknown, never a zero-cost request. Pinned orchestration disables failover.
 */

const { completeOllama, validateOllamaPolicy, ollamaEnvironment } = require('./ollama_local');

const REQUEST_SIGNAL = Symbol('asef.requestSignal');
const PROVIDERS = ['anthropic', 'openai', 'groq', 'gemini', 'openrouter'];
const tokenCount = value => Number.isSafeInteger(value) && value >= 0;

function normalizedUsage(promptTokens, completionTokens, totalTokens) {
  if (![promptTokens, completionTokens, totalTokens].every(tokenCount) ||
      !Number.isSafeInteger(promptTokens + completionTokens) || promptTokens + completionTokens !== totalTokens) return null;
  return { promptTokens, completionTokens, totalTokens };
}

function optionalCount(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key) ? object[key] : 0;
}

function identifier(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 512 ? value : null;
}

function usageFields(usage, details = {}, accountingSupported = true) {
  return { usage, usageSource: usage ? 'provider-reported' : 'unavailable',
    usageDetails: Object.fromEntries(Object.entries(details).filter(([, count]) => tokenCount(count))), accountingSupported };
}

class ProviderRequestError extends Error {
  constructor(message, evidence, options) {
    super(message, options);
    this.name = 'ProviderRequestError';
    this.providerEvidence = evidence;
  }
}

class UnifiedLLMClient {
  constructor(config = {}) {
    this.geminiKey = config.geminiKey || process.env.GEMINI_API_KEY || '';
    this.groqKey = config.groqKey || process.env.GROQ_API_KEY || '';
    this.openrouterKey = config.openrouterKey || process.env.OPENROUTER_API_KEY || '';
    this.openaiKey = config.openaiKey || process.env.OPENAI_API_KEY || '';
    this.anthropicKey = config.anthropicKey || process.env.ANTHROPIC_API_KEY || '';
    this.defaultTimeoutMs = config.timeoutMs ?? 120000;
  }

  hasCredentials(provider) {
    if (provider === 'ollama') return true; // local policy validation is separate; no API key
    return PROVIDERS.includes(provider) &&
      Boolean(this[provider + 'Key']);
  }

  async complete(messages, options = {}) {
    return this.chatCompletion(messages, options);
  }

  async chatCompletion(messages, options = {}) {
    const errors = [];
    const preferred = options.provider || process.env.ASEF_LLM_PROVIDER || null;

    if (preferred === 'ollama') {
      options = { ...options, strictProvider: true };
      validateOllamaPolicy(options.model, options.local ?? ollamaEnvironment());
    }
    const chains = preferred === 'ollama' ? [
      { id: 'ollama', key: true, fn: () => this._callOllama(messages, options) }
    ] : [
      { id: 'anthropic', key: this.anthropicKey, fn: () => this._callAnthropic(messages, options) },
      { id: 'openai', key: this.openaiKey, fn: () => this._callOpenAI(messages, options) },
      { id: 'groq', key: this.groqKey, fn: () => this._callGroq(messages, options) },
      { id: 'gemini', key: this.geminiKey, fn: () => this._callGemini(messages, options) },
      { id: 'openrouter', key: this.openrouterKey, fn: () => this._callOpenRouter(messages, options) }
    ];

    if (options.strictProvider && (!preferred || !this.hasCredentials(preferred))) {
      throw new Error('The pinned LLM provider lacks configured credentials.');
    }
    if (options.strictProvider && (typeof options.model !== 'string' || !options.model.trim())) {
      throw new Error('A pinned LLM provider requires an explicit model.');
    }
    if (options.maxTokens !== undefined && (!Number.isSafeInteger(options.maxTokens) || options.maxTokens < 1)) {
      throw new Error('maxTokens must be a positive integer.');
    }
    const attemptLimit = options.strictProvider ? 1 : (options.maxProviderAttempts ?? chains.length);
    if (!Number.isSafeInteger(attemptLimit) || attemptLimit < 1 || attemptLimit > chains.length) {
      throw new Error('maxProviderAttempts must be a positive bounded integer.');
    }
    if (preferred) {
      chains.sort((a, b) => (a.id === preferred ? -1 : b.id === preferred ? 1 : 0));
    }

    const signal = this._getSignal(options);
    options = { ...options, signal, [REQUEST_SIGNAL]: signal };
    let attempts = 0;
    for (const p of chains) {
      signal.throwIfAborted();
      if (!p.key || (options.strictProvider && p.id !== preferred)) continue;
      if (attempts >= attemptLimit) break;
      attempts++;
      const startTime = Date.now();
      try {
        const res = await p.fn();
        signal.throwIfAborted();
        res.latencyMs = Date.now() - startTime;
        res.providerAttempts = [...errors, { provider: p.id, success: true }];
        return res;
      } catch (err) {
        if (signal.aborted) {
          const error = new ProviderRequestError('Provider request cancelled or timed out.', {
            provider: p.id, model: options.model || null, requestId: null, completionId: null,
            httpStatus: null, usageSource: 'unavailable', ...err.providerEvidence,
            failureKind: signal.reason?.name === 'TimeoutError' ? 'timeout' : 'cancelled'
          }, { cause: signal.reason });
          error.name = signal.reason?.name === 'TimeoutError' ? 'TimeoutError' : 'AbortError';
          throw error;
        }
        errors.push({ provider: p.id, success: false, error: err.message, evidence: err.providerEvidence || null });
        if (options.strictProvider) {
          err.providerAttempts = errors;
          throw err;
        }
      }
    }

    const error = new Error(`All configured LLM providers failed or lacked credentials. Errors: ${JSON.stringify(errors)}`);
    error.providerAttempts = errors;
    if (errors.length === 1) error.providerEvidence = errors[0].evidence;
    throw error;
  }

  _getSignal(options) {
    if (options[REQUEST_SIGNAL]) return options[REQUEST_SIGNAL];
    const timeoutMs = options.timeoutMs ?? this.defaultTimeoutMs;
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2147483647) {
      throw new Error('Provider timeout must be a positive bounded integer in milliseconds.');
    }
    const signals = [options.signal, options.abortSignal, AbortSignal.timeout(timeoutMs)].filter(Boolean);
    return AbortSignal.any(signals);
  }

  async _postJson(provider, model, url, headers, body, options) {
    const evidence = { provider, model, requestId: null, completionId: null, httpStatus: null,
      failureKind: 'network', usageSource: 'unavailable' };
    const signal = this._getSignal(options);
    const serializedBody = JSON.stringify(body);
    signal.throwIfAborted();
    // The controller durably records dispatch only after all local admission and
    // serialization checks have passed. A crash after this boundary is uncertain.
    options.onDispatch?.({ provider, model });
    try {
      signal.throwIfAborted();
      const res = await fetch(url, { method: 'POST', headers, body: serializedBody, signal, redirect: 'error' });
      evidence.httpStatus = res.status;
      evidence.requestId = identifier(res.headers?.get('request-id')) || identifier(res.headers?.get('x-request-id'));
      if (!res.ok) {
        evidence.failureKind = 'http';
        await res.body?.cancel();
        throw new ProviderRequestError(`${provider} HTTP ${res.status}`, evidence);
      }
      evidence.failureKind = 'invalid-response';
      const data = await res.json();
      signal.throwIfAborted();
      if (!data || typeof data !== 'object' || Array.isArray(data)) {
        throw new Error('Expected a JSON response object.');
      }
      evidence.completionId = identifier(data.id) || identifier(data.responseId);
      evidence.requestId ||= identifier(data.x_groq?.id);
      if (data.error) {
        evidence.failureKind = 'provider-response';
        throw new ProviderRequestError(`${provider} returned a provider error response.`, evidence);
      }
      return { res, data, evidence };
    } catch (error) {
      if (error instanceof ProviderRequestError) throw error;
      if (signal.aborted) evidence.failureKind = signal.reason?.name === 'TimeoutError' ? 'timeout' : 'cancelled';
      // Error bodies may contain echoed credentials or input. Retain only bounded
      // identifiers and status, never raw response text in durable evidence.
      throw new ProviderRequestError(`${provider} request failed (${evidence.failureKind}).`, evidence, { cause: error });
    }
  }

  async _callAnthropic(messages, options) {
    const systemMsg = messages.find(m => m.role === 'system');
    const nonSystem = messages.filter(m => m.role !== 'system').map(m => ({
      role: m.role === 'assistant' ? 'assistant' : 'user',
      content: m.content
    }));

    const body = {
      model: options.model || process.env.ANTHROPIC_MODEL || 'claude-3-7-sonnet-latest',
      max_tokens: options.maxTokens || 8192,
      temperature: options.temperature !== undefined ? options.temperature : 0.2,
      messages: nonSystem.length > 0 ? nonSystem : [{ role: 'user', content: systemMsg ? systemMsg.content : '' }]
    };
    if (systemMsg && nonSystem.length > 0) {
      body.system = systemMsg.content;
    }

    const { data, evidence } = await this._postJson('anthropic', body.model,
      'https://api.anthropic.com/v1/messages', {
        'Content-Type': 'application/json',
        'x-api-key': this.anthropicKey,
        'anthropic-version': '2023-06-01'
      }, body, options);
    const text = Array.isArray(data.content)
      ? data.content.filter(c => c.type === 'text' && typeof c.text === 'string').map(c => c.text).join('') : '';
    const meta = data.usage || {};
    const cachedRead = optionalCount(meta, 'cache_read_input_tokens');
    const cachedWrite = optionalCount(meta, 'cache_creation_input_tokens');
    const promptTokens = [meta.input_tokens, cachedRead, cachedWrite].every(tokenCount)
      ? meta.input_tokens + cachedRead + cachedWrite : null;
    const completionTokens = meta.output_tokens;
    const usage = normalizedUsage(promptTokens, completionTokens, promptTokens + completionTokens);
    const accountingSupported = cachedWrite === 0 &&
      (!meta.server_tool_use || Object.values(meta.server_tool_use).every(n => n === 0));

    return {
      provider: 'anthropic',
      model: data.model || (options.strictProvider ? null : body.model),
      requestId: evidence.requestId,
      completionId: evidence.completionId,
      finishReason: data.stop_reason || null,
      refused: data.stop_reason === 'refusal',
      content: text,
      ...usageFields(usage, { cachedReadTokens: cachedRead, cacheCreationTokens: cachedWrite }, accountingSupported)
    };
  }

  async _callOpenAI(messages, options) {
    const body = {
      model: options.model || process.env.OPENAI_MODEL || 'gpt-4o',
      max_completion_tokens: options.maxTokens || 8192,
      messages
    };
    // Reasoning models may reject an explicitly supplied temperature. Leave the
    // provider's default in force unless the caller opted into that parameter.
    if (options.temperature !== undefined) body.temperature = options.temperature;
    const { data, evidence } = await this._postJson('openai', body.model,
      'https://api.openai.com/v1/chat/completions', {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${this.openaiKey}`
      }, body, options);
    const usage = normalizedUsage(data.usage?.prompt_tokens, data.usage?.completion_tokens, data.usage?.total_tokens);

    return {
      provider: 'openai',
      model: data.model,
      requestId: evidence.requestId,
      completionId: evidence.completionId,
      finishReason: data.choices?.[0]?.finish_reason || null,
      refused: Boolean(data.choices?.[0]?.message?.refusal),
      content: typeof data.choices?.[0]?.message?.content === 'string' ? data.choices[0].message.content : '',
      ...usageFields(usage, {
        cachedReadTokens: data.usage?.prompt_tokens_details?.cached_tokens,
        reasoningTokens: data.usage?.completion_tokens_details?.reasoning_tokens
      })
    };
  }

  async _callGroq(messages, options) {
    const body = {
      model: options.model || 'llama-3.3-70b-versatile',
      max_completion_tokens: options.maxTokens || 8192,
      messages
    };
    if (options.temperature !== undefined) body.temperature = options.temperature;
    const { data, evidence } = await this._postJson('groq', body.model,
      'https://api.groq.com/openai/v1/chat/completions', {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${this.groqKey}`
      }, body, options);
    const usage = normalizedUsage(data.usage?.prompt_tokens, data.usage?.completion_tokens, data.usage?.total_tokens);

    return {
      provider: 'groq',
      model: data.model,
      requestId: evidence.requestId,
      completionId: evidence.completionId,
      finishReason: data.choices?.[0]?.finish_reason || null,
      refused: Boolean(data.choices?.[0]?.message?.refusal),
      content: typeof data.choices?.[0]?.message?.content === 'string' ? data.choices[0].message.content : '',
      ...usageFields(usage, {
        cachedReadTokens: data.usage?.prompt_tokens_details?.cached_tokens,
        reasoningTokens: data.usage?.completion_tokens_details?.reasoning_tokens
      })
    };
  }

  async _callGemini(messages, options) {
    const systemMsg = messages.find(m => m.role === 'system');
    const contents = messages
      .filter(m => m.role !== 'system')
      .map(m => ({
        role: m.role === 'assistant' ? 'model' : 'user',
        parts: [{ text: m.content }]
      }));

    const modelName = options.model || process.env.GEMINI_MODEL || 'gemini-2.0-flash';
    const body = {
      generationConfig: { maxOutputTokens: options.maxTokens || 8192 },
      contents: contents.length > 0 ? contents : [{ role: 'user', parts: [{ text: systemMsg ? systemMsg.content : '' }] }]
    };
    if (options.temperature !== undefined) body.generationConfig.temperature = options.temperature;
    if (systemMsg && contents.length > 0) {
      body.systemInstruction = { parts: [{ text: systemMsg.content }] };
    }

    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(modelName)}:generateContent`;
    const { data, evidence } = await this._postJson('gemini', modelName, url,
      { 'Content-Type': 'application/json', 'x-goog-api-key': this.geminiKey }, body, options);
    const parts = data.candidates?.[0]?.content?.parts;
    const text = Array.isArray(parts)
      ? parts.filter(p => p.thought !== true && typeof p.text === 'string').map(p => p.text).join('') : '';
    const meta = data.usageMetadata || {};
    const thoughtTokens = optionalCount(meta, 'thoughtsTokenCount');
    const toolInputTokens = optionalCount(meta, 'toolUsePromptTokenCount');
    const promptTokens = [meta.promptTokenCount, toolInputTokens].every(tokenCount)
      ? meta.promptTokenCount + toolInputTokens : null;
    const completionTokens = [meta.candidatesTokenCount, thoughtTokens].every(tokenCount)
      ? meta.candidatesTokenCount + thoughtTokens : null;
    const usage = normalizedUsage(promptTokens, completionTokens, meta.totalTokenCount);
    const blockedReasons = ['SAFETY', 'RECITATION', 'BLOCKLIST', 'PROHIBITED_CONTENT', 'SPII', 'IMAGE_SAFETY'];

    return {
      provider: 'gemini',
      model: data.modelVersion || (options.strictProvider ? null : modelName),
      requestId: evidence.requestId,
      completionId: evidence.completionId,
      finishReason: data.candidates?.[0]?.finishReason || data.promptFeedback?.blockReason || null,
      refused: Boolean(data.promptFeedback?.blockReason) || blockedReasons.includes(data.candidates?.[0]?.finishReason),
      content: text,
      ...usageFields(usage, { reasoningTokens: thoughtTokens, toolInputTokens,
        cachedReadTokens: meta.cachedContentTokenCount }, toolInputTokens === 0)
    };
  }

  async _callOllama(messages, options) {
    const { data, evidence, localModelDigest } = await completeOllama(messages, options, this._getSignal(options));
    const usage = normalizedUsage(data.usage?.prompt_tokens, data.usage?.completion_tokens, data.usage?.total_tokens);
    const choice = data.choices?.[0];
    return {
      provider: 'ollama', model: data.model, localModelDigest, executionProvider: 'ollama-local',
      requestId: evidence.requestId, completionId: evidence.completionId,
      finishReason: usage && usage.completionTokens > (options.maxTokens || 8192)
        ? 'output-limit-exceeded' : choice?.finish_reason || null,
      refused: Boolean(choice?.message?.refusal),
      content: data.choices?.length === 1 && typeof choice?.message?.content === 'string' && !choice.message.tool_calls?.length
        ? choice.message.content : '',
      ...usageFields(usage, { cachedReadTokens: data.usage?.prompt_tokens_details?.cached_tokens,
        reasoningTokens: data.usage?.completion_tokens_details?.reasoning_tokens })
    };
  }

  async _callOpenRouter(messages, options) {
    const body = {
      model: options.model || 'meta-llama/llama-3.3-70b-instruct:free',
      max_tokens: options.maxTokens || 8192,
      messages
    };
    if (options.temperature !== undefined) body.temperature = options.temperature;
    const { data, evidence } = await this._postJson('openrouter', body.model,
      'https://openrouter.ai/api/v1/chat/completions', {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${this.openrouterKey}`
      }, body, options);
    const usage = normalizedUsage(data.usage?.prompt_tokens, data.usage?.completion_tokens, data.usage?.total_tokens);

    return {
      provider: 'openrouter',
      model: data.model,
      executionProvider: identifier(data.provider),
      requestId: evidence.requestId,
      completionId: evidence.completionId,
      finishReason: data.choices?.[0]?.finish_reason || null,
      refused: Boolean(data.choices?.[0]?.message?.refusal),
      content: typeof data.choices?.[0]?.message?.content === 'string' ? data.choices[0].message.content : '',
      ...usageFields(usage, {
        cachedReadTokens: data.usage?.prompt_tokens_details?.cached_tokens,
        reasoningTokens: data.usage?.completion_tokens_details?.reasoning_tokens
      })
    };
  }
}

module.exports = {
  UnifiedLLMClient
};
