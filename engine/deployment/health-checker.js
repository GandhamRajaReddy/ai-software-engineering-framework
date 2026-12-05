/**
 * HTTP Health Checker & Readiness Probe Verifier
 * Executes live HTTP probes against deployed containers or sandboxed services.
 */

const http = require('http');

class HealthChecker {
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
        const res = await new Promise((resolve, reject) => {
          const req = http.get(url, { timeout: 2500 }, (resp) => {
            let body = '';
            resp.on('data', d => { body += d.toString(); });
            resp.on('end', () => {
              resolve({ statusCode: resp.statusCode, body });
            });
          });
          req.on('timeout', () => {
            req.destroy();
            reject(new Error('HTTP probe request timeout'));
          });
          req.on('error', reject);
        });

        lastStatus = res.statusCode;
        lastBody = res.body;

        if (res.statusCode === expectedStatus || (res.statusCode >= 200 && res.statusCode < 300)) {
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

      await new Promise(r => setTimeout(r, intervalMs));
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
}

module.exports = {
  HealthChecker
};
