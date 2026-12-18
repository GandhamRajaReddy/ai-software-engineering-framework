/**
 * HTTP Health Checker & Readiness Probe Verifier
 * Executes live HTTP probes against deployed containers or sandboxed services.
 */

function requestOnce(url, { method = 'GET', body = null, headers = {}, timeoutMs = 2500, signal } = {}) {
  const http = require('node:http');
  const https = require('node:https');
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('Invalid HTTP probe protocol.');
    const client = parsed.protocol === 'https:' ? https : http;
    const payload = body == null ? null : (typeof body === 'string' ? body : JSON.stringify(body));
    const reqHeaders = { ...headers };
    const headerNames = new Set(Object.keys(headers).map(name => name.toLowerCase()));
    if (payload !== null && !headerNames.has('content-type')) reqHeaders['Content-Type'] = 'application/json';
    if (payload !== null && !headerNames.has('content-length')) reqHeaders['Content-Length'] = Buffer.byteLength(payload);

    const req = client.request(parsed, { method, headers: reqHeaders, signal }, resp => {
      let size = 0;
      const chunks = [];
      resp.on('data', chunk => {
        size += chunk.length;
        if (size > 65536) req.destroy(new Error('HTTP probe response exceeded 64 KiB.'));
        else chunks.push(chunk);
      });
      resp.on('error', reject);
      resp.on('end', () => resolve({
        statusCode: resp.statusCode, body: Buffer.concat(chunks).toString('utf8'), headers: resp.headers
      }));
    });
    const deadline = setTimeout(() => req.destroy(new Error('HTTP probe request timeout')), timeoutMs);
    req.on('close', () => clearTimeout(deadline));
    req.on('error', reject);
    req.end(payload);
  });
}

class HealthChecker {
  static requestOnce = requestOnce;

  static validateFeatures(names = []) {
    if (!Array.isArray(names) || Array.from(names).some(name => typeof name !== 'string' || !name.trim())) {
      throw new TypeError('requiredFeatures must be an array of nonempty names.');
    }
    return Array.from(names);
  }

  static _tryParseJson(raw) {
    if (!raw || typeof raw !== 'string') return null;
    try {
      return JSON.parse(raw);
    } catch (e) {
      return null;
    }
  }

  /**
   * Polls a target URL until HTTP 2xx or timeout expires
   */
  static async probeEndpoint(url, { timeoutMs = 10000, intervalMs = 500, expectedStatus = 200 } = {}) {
    const startTime = Date.now();
    let lastError = null;
    let lastStatus = null;
    let lastBody = null;

    while ((Date.now() - startTime) < timeoutMs) {
      try {
        const res = await this.requestOnce(url, { timeoutMs: Math.min(2500, Math.max(1, timeoutMs - (Date.now() - startTime))) });

        lastStatus = res.statusCode;
        lastBody = res.body;

        if (res.statusCode === expectedStatus) {
          return {
            url,
            passed: true,
            statusCode: res.statusCode,
            latencyMs: Date.now() - startTime,
            bodySnippet: res.body.slice(0, 300)
          };
        }
      } catch (err) {
        lastError = err.message;
      }

      await new Promise(r => setTimeout(r, Math.max(0, Math.min(intervalMs, timeoutMs - (Date.now() - startTime)))));
    }

    return {
      url,
      passed: false,
      statusCode: lastStatus,
      latencyMs: Date.now() - startTime,
      error: lastError || `Endpoint returned HTTP ${lastStatus}`,
      bodySnippet: lastBody ? lastBody.slice(0, 300) : null
    };
  }

  /**
   * Executes independent mandatory deployment probes:
   * 1. Liveness (/healthz or /api/healthz)
   * 2. Dependency Readiness (/readyz or /api/readyz) — never skipped when liveness returns 200
   * 3. Optional Release Identity validation (service / version)
   * 4. Optional Business Transaction verification
   */
  static async verifyMandatoryProbes(baseUrl, {
    livenessPaths = ['/healthz', '/api/healthz'],
    readinessPaths = ['/readyz', '/api/readyz'],
    requireReady = true,
    requiredFeatures = [],
    expectedService = null,
    expectedVersion = null,
    businessProbe = null,
    timeoutMs = 6000,
    intervalMs = 200
  } = {}) {
    requiredFeatures = this.validateFeatures(requiredFeatures);
    const base = String(baseUrl || '').replace(/\/+$/, '');
    const endpoints = [];
    const reasons = [];

    // 1. Liveness probe
    let liveness = null;
    for (const lp of livenessPaths) {
      const probe = await this.probeEndpoint(`${base}${lp}`, {
        timeoutMs: Math.min(timeoutMs, 2500),
        intervalMs
      });
      endpoints.push({ kind: 'liveness', ...probe });
      liveness = probe;
      if (probe.passed) break;
    }
    if (!liveness || !liveness.passed) {
      reasons.push(liveness?.error || 'Liveness probe failed (/healthz)');
      return {
        passed: false,
        liveness,
        readiness: null,
        identity: { checked: false, passed: false },
        business: null,
        endpoints,
        reason: reasons.join('; ')
      };
    }

    // 2. Independent Readiness probe (must NOT short-circuit on liveness pass)
    let readiness = null;
    let readinessPayload = null;
    for (const rp of readinessPaths) {
      const targetUrl = `${base}${rp}`;
      const startTime = Date.now();
      let res = null;
      let errMsg = null;
      while ((Date.now() - startTime) < Math.min(timeoutMs, 2000)) {
        try {
          res = await this.requestOnce(targetUrl, { timeoutMs: 2000 });
          break;
        } catch (err) {
          errMsg = err.message;
          await new Promise(r => setTimeout(r, intervalMs));
        }
      }

      if (!res) {
        readiness = { url: targetUrl, kind: 'readiness', passed: false, statusCode: null, error: errMsg || 'Readiness probe unreachable' };
        endpoints.push(readiness);
        continue;
      }

      // Allow fallback path (e.g. /api/readyz) only when /readyz is not routed (404/405)
      if ((res.statusCode === 404 || res.statusCode === 405) && rp !== readinessPaths[readinessPaths.length - 1]) {
        endpoints.push({ url: targetUrl, kind: 'readiness', passed: false, statusCode: res.statusCode, bodySnippet: res.body.slice(0, 300) });
        continue;
      }

      const json = this._tryParseJson(res.body);
      readinessPayload = json;
      const positiveStatus = typeof json?.status === 'string' &&
        ['ready', 'healthy', 'ok', 'up'].includes(json.status.trim().toLowerCase());
      const semanticReady = (json?.ready === true || positiveStatus) &&
        (json.ready === undefined || json.ready === true) &&
        (json.status === undefined || positiveStatus) &&
        requiredFeatures.every(name => json.features && typeof json.features === 'object' &&
          !Array.isArray(json.features) && Object.hasOwn(json.features, name) && json.features[name] === true);
      const httpOk = res.statusCode >= 200 && res.statusCode < 300;
      const passed = httpOk && semanticReady;

      readiness = {
        url: targetUrl,
        kind: 'readiness',
        passed,
        statusCode: res.statusCode,
        bodySnippet: null,
        error: passed ? null : (!httpOk ? `Readiness returned HTTP ${res.statusCode}` : 'Readiness or required features not confirmed')
      };
      endpoints.push(readiness);
      break;
    }

    if ((requireReady || requiredFeatures.length) && (!readiness || !readiness.passed)) {
      reasons.push(readiness?.error || 'Readiness probe failed (/readyz)');
    }

    // 3. Optional Release Identity verification
    const identity = { checked: Boolean(expectedService || expectedVersion), passed: true, mismatch: null };
    if (identity.checked) {
      const payload = readinessPayload || {};
      if (expectedService && payload.service !== expectedService) {
        identity.passed = false;
        identity.mismatch = `Expected service "${expectedService}", got "${payload.service}"`;
      }
      if (expectedVersion && payload.version !== expectedVersion) {
        identity.passed = false;
        identity.mismatch = `Expected version "${expectedVersion}", got "${payload.version}"`;
      }
      if (!identity.passed) {
        reasons.push(identity.mismatch);
      }
    }

    // 4. Optional Business Transaction verification
    let business = null;
    if (businessProbe && businessProbe.path) {
      const targetUrl = `${base}${businessProbe.path}`;
      try {
        const res = await this.requestOnce(targetUrl, {
          method: businessProbe.method || 'GET',
          body: businessProbe.body ?? null,
          headers: businessProbe.headers || {},
          timeoutMs: 2500
        });
        const expected = businessProbe.expectedStatus || 200;
        const statusOk = res.statusCode === expected || (!businessProbe.expectedStatus && res.statusCode >= 200 && res.statusCode < 300);
        const bodyOk = typeof businessProbe.validateBody === 'function' ? Boolean(businessProbe.validateBody(res)) : true;
        business = {
          url: targetUrl,
          kind: 'business',
          passed: statusOk && bodyOk,
          statusCode: res.statusCode,
          bodySnippet: String(res.body || '').slice(0, 300),
          error: (statusOk && bodyOk) ? null : `Business probe failed (HTTP ${res.statusCode})`
        };
      } catch (err) {
        business = { url: targetUrl, kind: 'business', passed: false, statusCode: null, error: err.message };
      }
      endpoints.push(business);
      if (!business.passed) {
        reasons.push(business.error);
      }
    }

    return {
      passed: reasons.length === 0,
      liveness,
      readiness,
      identity,
      business,
      endpoints,
      reason: reasons.length > 0 ? reasons.join('; ') : null
    };
  }
}

module.exports = {
  HealthChecker,
  requestOnce
};
