/**
 * Unified Failover LLM Client
 * Supports Groq, Google Gemini, OpenRouter, OpenAI, and Anthropic with auto-failover,
 * configurable timeouts, and normalized token usage telemetry.
 */

class UnifiedLLMClient {
  constructor(config = {}) {
    this.geminiKey = config.geminiKey || process.env.GEMINI_API_KEY || '';
    this.groqKey = config.groqKey || process.env.GROQ_API_KEY || '';
    this.openrouterKey = config.openrouterKey || process.env.OPENROUTER_API_KEY || '';
    this.openaiKey = config.openaiKey || process.env.OPENAI_API_KEY || '';
    this.anthropicKey = config.anthropicKey || process.env.ANTHROPIC_API_KEY || '';
    this.defaultTimeoutMs = config.timeoutMs || 120000;
  }

  hasCredentials(provider) {
    return ['anthropic', 'openai', 'groq', 'gemini', 'openrouter'].includes(provider) &&
      Boolean(this[provider + 'Key']);
  }

  async complete(messages, options = {}) {
    return this.chatCompletion(messages, options);
  }

  async chatCompletion(messages, options = {}) {
    const errors = [];
    const preferred = options.provider || process.env.ASEF_LLM_PROVIDER || null;

    const chains = [
      { id: 'anthropic', key: this.anthropicKey, fn: () => this._callAnthropic(messages, options) },
      { id: 'openai', key: this.openaiKey, fn: () => this._callOpenAI(messages, options) },
      { id: 'groq', key: this.groqKey, fn: () => this._callGroq(messages, options) },
      { id: 'gemini', key: this.geminiKey, fn: () => this._callGemini(messages, options) },
      { id: 'openrouter', key: this.openrouterKey, fn: () => this._callOpenRouter(messages, options) }
    ];

    if (options.strictProvider && (!preferred || !this.hasCredentials(preferred))) {
      throw new Error('The pinned LLM provider lacks configured credentials.');
    }
    if (preferred) {
      chains.sort((a, b) => (a.id === preferred ? -1 : b.id === preferred ? 1 : 0));
    }

    const signal = this._getSignal(options);
    options = { ...options, signal };
    let attempts = 0;
    for (const p of chains) {
      signal.throwIfAborted();
      if (!p.key || (options.strictProvider && p.id !== preferred)) continue;
      if (attempts >= (options.maxProviderAttempts || chains.length)) break;
      attempts++;
      const startTime = Date.now();
      try {
        const res = await p.fn();
        res.latencyMs = Date.now() - startTime;
        return res;
      } catch (err) {
        signal.throwIfAborted();
        errors.push({ provider: p.id, error: err.message });
      }
    }

    throw new Error(`All configured LLM providers failed or lacked credentials. Errors: ${JSON.stringify(errors)}`);
  }

  _getSignal(options) {
    if (options.signal) return options.signal;
    const timeout = AbortSignal.timeout(options.timeoutMs || this.defaultTimeoutMs);
    return options.abortSignal ? AbortSignal.any([options.abortSignal, timeout]) : timeout;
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

    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': this.anthropicKey,
        'anthropic-version': '2023-06-01'
      },
      body: JSON.stringify(body),
      signal: this._getSignal(options)
    });

    if (!res.ok) {
      throw new Error(`Anthropic HTTP ${res.status}`);
    }

    const data = await res.json();
    const text = (data.content || []).map(c => c.text || '').join('');
    const promptTokens = data.usage ? (data.usage.input_tokens || 0) : 0;
    const completionTokens = data.usage ? (data.usage.output_tokens || 0) : 0;

    return {
      provider: 'anthropic',
      model: data.model || (options.strictProvider ? null : body.model),
      requestId: res.headers?.get('request-id') || null,
      completionId: data.id || null,
      finishReason: data.stop_reason || null,
      refused: data.stop_reason === 'refusal',
      content: text,
      usage: {
        promptTokens,
        completionTokens,
        totalTokens: promptTokens + completionTokens
      }
    };
  }

  async _callOpenAI(messages, options) {
    const res = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${this.openaiKey}`
      },
      body: JSON.stringify({
        model: options.model || process.env.OPENAI_MODEL || 'gpt-4o',
        max_completion_tokens: options.maxTokens || 8192,
        messages,
        temperature: options.temperature !== undefined ? options.temperature : 0.2
      }),
      signal: this._getSignal(options)
    });

    if (!res.ok) {
      throw new Error(`OpenAI HTTP ${res.status}`);
    }

    const data = await res.json();
    const promptTokens = data.usage ? (data.usage.prompt_tokens || 0) : 0;
    const completionTokens = data.usage ? (data.usage.completion_tokens || 0) : 0;

    return {
      provider: 'openai',
      model: data.model,
      requestId: res.headers?.get('x-request-id') || null,
      completionId: data.id || null,
      finishReason: data.choices?.[0]?.finish_reason || null,
      refused: Boolean(data.choices?.[0]?.message?.refusal),
      content: data.choices?.[0]?.message?.content || '',
      usage: {
        promptTokens,
        completionTokens,
        totalTokens: data.usage ? (data.usage.total_tokens || promptTokens + completionTokens) : 0
      }
    };
  }

  async _callGroq(messages, options) {
    const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${this.groqKey}`
      },
      body: JSON.stringify({
        model: options.model || 'llama-3.3-70b-versatile',
        max_tokens: options.maxTokens || 8192,
        messages,
        temperature: options.temperature !== undefined ? options.temperature : 0.2
      }),
      signal: this._getSignal(options)
    });

    if (!res.ok) {
      throw new Error(`Groq HTTP ${res.status}`);
    }

    const data = await res.json();
    const promptTokens = data.usage ? (data.usage.prompt_tokens || 0) : 0;
    const completionTokens = data.usage ? (data.usage.completion_tokens || 0) : 0;

    return {
      provider: 'groq',
      model: data.model,
      requestId: res.headers?.get('x-request-id') || null,
      completionId: data.id || null,
      finishReason: data.choices?.[0]?.finish_reason || null,
      refused: Boolean(data.choices?.[0]?.message?.refusal),
      content: data.choices?.[0]?.message?.content || '',
      usage: {
        promptTokens,
        completionTokens,
        totalTokens: data.usage ? (data.usage.total_tokens || promptTokens + completionTokens) : 0
      }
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
    if (systemMsg && contents.length > 0) {
      body.systemInstruction = { parts: [{ text: systemMsg.content }] };
    }

    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(modelName)}:generateContent`;
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': this.geminiKey },
      body: JSON.stringify(body),
      signal: this._getSignal(options)
    });

    if (!res.ok) {
      throw new Error(`Gemini HTTP ${res.status}`);
    }

    const data = await res.json();
    const text = data.candidates?.[0]?.content?.parts?.[0]?.text || '';
    const meta = data.usageMetadata || {};
    const promptTokens = meta.promptTokenCount || 0;
    const completionTokens = meta.candidatesTokenCount || 0;

    return {
      provider: 'gemini',
      model: data.modelVersion || (options.strictProvider ? null : modelName),
      requestId: res.headers?.get('x-request-id') || null,
      completionId: data.responseId || null,
      finishReason: data.candidates?.[0]?.finishReason || data.promptFeedback?.blockReason || null,
      refused: Boolean(data.promptFeedback?.blockReason),
      content: text,
      usage: {
        promptTokens,
        completionTokens,
        totalTokens: meta.totalTokenCount || promptTokens + completionTokens
      }
    };
  }

  async _callOpenRouter(messages, options) {
    const res = await fetch('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${this.openrouterKey}`
      },
      body: JSON.stringify({
        model: options.model || 'meta-llama/llama-3.3-70b-instruct:free',
        max_tokens: options.maxTokens || 8192,
        messages,
        temperature: options.temperature !== undefined ? options.temperature : 0.2
      }),
      signal: this._getSignal(options)
    });

    if (!res.ok) {
      throw new Error(`OpenRouter HTTP ${res.status}`);
    }

    const data = await res.json();
    const promptTokens = data.usage ? (data.usage.prompt_tokens || 0) : 0;
    const completionTokens = data.usage ? (data.usage.completion_tokens || 0) : 0;

    return {
      provider: 'openrouter',
      model: data.model,
      requestId: res.headers?.get('x-request-id') || null,
      completionId: data.id || null,
      finishReason: data.choices?.[0]?.finish_reason || null,
      refused: Boolean(data.choices?.[0]?.message?.refusal),
      content: data.choices?.[0]?.message?.content || '',
      usage: {
        promptTokens,
        completionTokens,
        totalTokens: data.usage ? (data.usage.total_tokens || promptTokens + completionTokens) : 0
      }
    };
  }
}

module.exports = {
  UnifiedLLMClient
};
