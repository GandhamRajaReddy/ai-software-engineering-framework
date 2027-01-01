// Trusted single-host Ollama transport. Never use an ambient HTTP proxy or follow
// redirects: a model request must not transmit project context off the host.
const http = require('node:http');
const HASH = /^[a-f0-9]{64}$/;
const MODEL = /^[a-z0-9][a-z0-9._-]*(?:\/[a-z0-9][a-z0-9._-]*)?:[a-z0-9][a-z0-9._-]*$/;
const MAX_RESPONSE = 8 * 1024 * 1024;
const MAX_CATALOG = 1024 * 1024;

function validateOllamaPolicy(model, local) {
  if (typeof model !== 'string' || model.length > 128 || !MODEL.test(model) ||
      /(?:^|[:_-])cloud(?:$|[:_-])/.test(model)) {
    throw new Error('Ollama requires an explicit local name:tag, not a cloud model.');
  }
  const match = typeof local?.baseUrl === 'string' &&
    /^http:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})\/?$/.exec(local.baseUrl);
  if (!match || Number(match[1]) > 65535) {
    throw new Error('Ollama baseUrl must be http://127.0.0.1:<port> (no proxy, hostname, credentials or path).');
  }
  if (typeof local.modelDigest !== 'string' || !HASH.test(local.modelDigest)) {
    throw new Error('Ollama requires the full 64-character local model digest from /api/tags.');
  }
  return { baseUrl: 'http://127.0.0.1:' + match[1], modelDigest: local.modelDigest };
}

function ollamaEnvironment(environment = process.env) {
  return { baseUrl: environment.ASEF_OLLAMA_URL || 'http://127.0.0.1:11434',
    modelDigest: environment.ASEF_OLLAMA_MODEL_DIGEST };
}

function localError(message, evidence) {
  const error = new Error(message);
  error.providerEvidence = { ...evidence };
  return error;
}

function requestJson(local, pathname, signal, evidence, serialized = null, limit = MAX_CATALOG) {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    // A private, single-use HTTP agent bypasses global/environment proxy settings.
    const req = http.request(new URL(pathname, local.baseUrl), {
      method: serialized === null ? 'GET' : 'POST',
      agent: false, signal,
      headers: serialized === null ? { Accept: 'application/json' } : {
        Accept: 'application/json', 'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(serialized)
      }
    }, res => {
      evidence.httpStatus = res.statusCode;
      const id = res.headers['x-request-id'] || res.headers['request-id'];
      if (typeof id === 'string' && id.length <= 512) evidence.requestId = id;
      if (res.statusCode !== 200) {
        evidence.failureKind = 'http';
        res.destroy();
        reject(localError('Ollama HTTP ' + res.statusCode, evidence));
        return;
      }
      evidence.failureKind = 'invalid-response';
      const chunks = [];
      let size = 0;
      res.on('data', chunk => {
        size += chunk.length;
        if (size > limit) {
          reject(localError('Ollama response exceeds the bounded size.', evidence));
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      res.on('error', () => reject(localError('Ollama response interrupted.', evidence)));
      res.on('aborted', () => reject(localError('Ollama response interrupted.', evidence)));
      res.on('end', () => {
        try {
          signal.throwIfAborted();
          const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          if (!data || typeof data !== 'object' || Array.isArray(data) || data.error) throw new Error('Invalid response');
          resolve(data);
        } catch {
          reject(localError('Ollama returned an invalid JSON response.', evidence));
        }
      });
    });
    req.on('error', () => reject(localError('Ollama local request failed.', evidence)));
    req.end(serialized === null ? undefined : serialized);
  });
}

async function assertInstalledOllamaModel(model, local, signal = AbortSignal.timeout(10000)) {
  const pinned = validateOllamaPolicy(model, local);
  const evidence = { provider: 'ollama', model, requestId: null, completionId: null,
    httpStatus: null, failureKind: 'model-admission', usageSource: 'unavailable' };
  const data = await requestJson(pinned, '/api/tags', signal, evidence);
  evidence.failureKind = 'model-admission';
  const matches = Array.isArray(data.models) ? data.models.filter(item => item &&
    (item.name === model || item.model === model)) : [];
  if (matches.length !== 1) throw localError('Pinned Ollama model must be installed exactly once.', evidence);
  const item = matches[0];
  if ((item.name !== undefined && item.name !== model) || (item.model !== undefined && item.model !== model) ||
      item.digest !== pinned.modelDigest || !Number.isSafeInteger(item.size) || item.size <= 0 ||
      item.remote_model || item.remote_host) {
    throw localError('Ollama model digest changed or the model is not a local weight artifact.', evidence);
  }
  signal.throwIfAborted();
  return pinned;
}

async function completeOllama(messages, options, signal) {
  const model = options.model;
  const local = validateOllamaPolicy(model, options.local ?? ollamaEnvironment());
  const body = { model, messages, stream: false, max_tokens: options.maxTokens || 8192 };
  if (options.temperature !== undefined) body.temperature = options.temperature;
  const serialized = JSON.stringify(body);
  if (Buffer.byteLength(serialized) > MAX_RESPONSE) throw new Error('Ollama request exceeds the bounded size.');
  await assertInstalledOllamaModel(model, local, signal);
  const evidence = { provider: 'ollama', model, requestId: null, completionId: null, httpStatus: null,
    failureKind: 'network', usageSource: 'unavailable' };
  // No prompt is sent until model admission, serialization and the controller's
  // durable dispatch/lease/deadline checks have all completed.
  signal.throwIfAborted();
  options.onDispatch?.({ provider: 'ollama', model });
  signal.throwIfAborted();
  const data = await requestJson(local, '/v1/chat/completions', signal, evidence, serialized, MAX_RESPONSE);
  evidence.completionId = typeof data.id === 'string' && data.id.length <= 512 ? data.id : null;
  if (data.model !== model || data.remote_model || data.remote_host) {
    throw localError('Ollama returned a different or remote model.', evidence);
  }
  // Catalog observations bracket inference; this is not a cryptographic attestation
  // of weights used by a compromised server. The operator must protect the host.
  try {
    await assertInstalledOllamaModel(model, local, signal);
  } catch {
    evidence.failureKind = 'model-admission';
    throw localError('Ollama model admission failed after dispatch.', evidence);
  }
  return { data, evidence, localModelDigest: local.modelDigest };
}

module.exports = { validateOllamaPolicy, ollamaEnvironment, assertInstalledOllamaModel, completeOllama };
