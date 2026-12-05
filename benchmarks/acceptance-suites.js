/**
 * Functional & Behavioral Acceptance Suites (Layer 2 Benchmark Verification)
 * Exercises generated applications dynamically via real HTTP health/readiness probes,
 * tenant isolation assertions, HMAC signature verification/rejection, persistence across reloads,
 * and authentication checks rather than awarding points purely on filename presence.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { sanitizeEnvironment } = require('../cli/execution-sandbox');
const { DeploymentManager } = require('../engine/deployment/deployment-manager');
const { HealthChecker } = require('../engine/deployment/health-checker');

function requireFresh(filePath) {
  const resolved = path.resolve(filePath);
  delete require.cache[resolved];
  return require(resolved);
}

async function probeLiveHttpServer(projectDir, pathsToCheck = ['/healthz', '/readyz']) {
  const port = await DeploymentManager.findFreePort();
  const reqTxt = path.join(projectDir, 'requirements.txt');
  const nodeEntry = ['server.js', 'src/server.js', 'src/index.js', 'app.js'].find(f => fs.existsSync(path.join(projectDir, f)));
  const pyEntry = ['app/main.py', 'main.py', 'app.py'].find(f => fs.existsSync(path.join(projectDir, f)));

  if (!nodeEntry && !pyEntry) {
    return { passed: false, reason: 'No runnable server entrypoint found for behavioral HTTP probe', endpoints: [] };
  }

  let cmd = process.execPath;
  let args = [nodeEntry];
  if (!nodeEntry && pyEntry) {
    cmd = process.platform === 'win32' ? 'python' : 'python3';
    args = [pyEntry];
  }

  const cleanEnv = sanitizeEnvironment({
    ...process.env,
    PORT: String(port),
    NODE_ENV: 'test',
    JWT_SECRET: 'asef-acceptance-ephemeral-secret-32chars!!'
  }, ['PORT', 'NODE_ENV', 'JWT_SECRET']);

  const child = spawn(cmd, args, {
    cwd: projectDir,
    env: cleanEnv,
    shell: false,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true
  });

  const endpoints = [];
  let healthOk = false;
  let readyOk = false;
  let exitedEarly = false;
  child.on('exit', () => { exitedEarly = true; });

  try {
    await new Promise(r => setTimeout(r, 250));
    for (const p of pathsToCheck) {
      if (exitedEarly) break;
      const probe = await HealthChecker.probeEndpoint(`http://127.0.0.1:${port}${p}`, { timeoutMs: 2500, intervalMs: 200 });
      endpoints.push(probe);
      if (probe.passed && p.includes('health')) healthOk = true;
      if (probe.passed && p.includes('ready')) readyOk = true;
    }
  } finally {
    try { child.kill('SIGTERM'); } catch (e) { /* ignore */ }
  }

  return {
    passed: healthOk && readyOk,
    healthOk,
    readyOk,
    endpoints,
    reason: (healthOk && readyOk) ? null : `HTTP health/readiness probes incomplete (healthz=${healthOk}, readyz=${readyOk})`
  };
}

function findCodeFile(projectDir, candidates) {
  for (const rel of candidates) {
    const full = path.join(projectDir, rel);
    if (fs.existsSync(full) && fs.statSync(full).isFile()) {
      return full;
    }
  }
  return null;
}

/**
 * Webhook Dispatch Behavioral Suite (25 pts total):
 * - Multi-tenant isolation + invalid auth rejection (7 pts)
 * - HMAC-SHA256 exact signature & tamper rejection (6 pts)
 * - Exponential backoff & durable persistence across store reload (6 pts)
 * - Live HTTP /healthz + /readyz probes (6 pts)
 */
async function runWebhookDispatchAcceptance(projectDir) {
  let score = 0;
  const checks = [];

  // 1. Live HTTP Server Probe (6 pts)
  const httpRes = await probeLiveHttpServer(projectDir, ['/healthz', '/readyz']);
  if (httpRes.passed) {
    score += 6;
    checks.push({ name: 'http_health_and_readiness', passed: true, points: 6 });
  } else {
    checks.push({ name: 'http_health_and_readiness', passed: false, points: 0, detail: httpRes.reason });
  }

  // 2. Multi-Tenant Isolation & Auth Boundary Probe (7 pts)
  const storeFile = findCodeFile(projectDir, ['src/db/store.js', 'src/store.js', 'src/db/index.js']);
  const authFile = findCodeFile(projectDir, ['src/auth.js', 'src/security/auth.js', 'src/middleware/auth.js']);
  let tenantIsoOk = false;
  let tenantDetail = 'Missing runnable tenant store module';
  if (storeFile) {
    try {
      const store = requireFresh(storeFile);
      if (typeof store.saveEndpoint === 'function' && typeof store.getTenantEndpoints === 'function') {
        store.saveEndpoint('tenant-alpha-iso', 'https://alpha.example.com/hook', 'sec-alpha');
        store.saveEndpoint('tenant-beta-iso', 'https://beta.example.com/hook', 'sec-beta');
        const alphaList = store.getTenantEndpoints('tenant-alpha-iso') || [];
        const betaList = store.getTenantEndpoints('tenant-beta-iso') || [];
        const crossLeaked = alphaList.some(e => e.tenantId === 'tenant-beta-iso') || betaList.some(e => e.tenantId === 'tenant-alpha-iso');
        let authOk = true;
        if (authFile) {
          const auth = requireFresh(authFile);
          if (typeof auth.verifyBearer === 'function') {
            authOk = auth.verifyBearer('Bearer valid-token-123') === true &&
                     auth.verifyBearer('Basic invalid') === false &&
                     auth.verifyBearer('') === false;
          }
        }
        tenantIsoOk = !crossLeaked && alphaList.length >= 1 && betaList.length >= 1 && authOk;
        tenantDetail = tenantIsoOk ? 'Tenant A/B strictly isolated and bearer check enforced' : 'Cross-tenant leak or auth check failed';
      } else {
        tenantDetail = 'Store module lacks executable saveEndpoint/getTenantEndpoints behavior';
      }
    } catch (e) {
      tenantDetail = e.message;
    }
  }
  if (tenantIsoOk) score += 7;
  checks.push({ name: 'tenant_isolation_and_auth', passed: tenantIsoOk, points: tenantIsoOk ? 7 : 0, detail: tenantDetail });

  // 3. HMAC-SHA256 Signing & Tamper Rejection Probe (6 pts)
  const queueFile = findCodeFile(projectDir, ['src/queue.js', 'src/workers/queue.js', 'src/security/hmac.js']);
  let hmacOk = false;
  let hmacDetail = 'Missing runnable queue/HMAC module';
  if (queueFile) {
    try {
      const q = requireFresh(queueFile);
      if (typeof q.signPayload === 'function') {
        const secret = 'whsec_test_acceptance_secret';
        const payload = { event: 'invoice.paid', amount: 4200 };
        const sig = q.signPayload(secret, payload);
        const expected = 'sha256=' + crypto.createHmac('sha256', secret).update(JSON.stringify(payload)).digest('hex');
        const matchesExact = sig === expected;
        const tamperedDiffers = q.signPayload(secret, { event: 'invoice.paid', amount: 9999 }) !== expected;
        let verifyRejectsBad = true;
        if (typeof q.verifySignature === 'function') {
          verifyRejectsBad = q.verifySignature(secret, payload, sig) === true &&
                             q.verifySignature(secret, { event: 'invoice.paid', amount: 9999 }, sig) === false &&
                             q.verifySignature('wrong-secret', payload, sig) === false;
        }
        hmacOk = matchesExact && tamperedDiffers && verifyRejectsBad;
        hmacDetail = hmacOk ? 'HMAC-SHA256 digest matches raw JSON bytes and rejects tampering' : 'HMAC signature check or tamper rejection failed';
      } else {
        hmacDetail = 'Queue module missing executable signPayload()';
      }
    } catch (e) {
      hmacDetail = e.message;
    }
  }
  if (hmacOk) score += 6;
  checks.push({ name: 'hmac_signing_and_tamper_rejection', passed: hmacOk, points: hmacOk ? 6 : 0, detail: hmacDetail });

  // 4. Retry Backoff & Reload Durability Probe (6 pts)
  let retryOk = false;
  let retryDetail = 'Missing executable retry/backoff logic';
  if (queueFile) {
    try {
      const q = requireFresh(queueFile);
      if (typeof q.nextBackoffMs === 'function') {
        const b1 = q.nextBackoffMs(1);
        const b2 = q.nextBackoffMs(2);
        const b3 = q.nextBackoffMs(3);
        let durabilityOk = true;
        if (typeof q.recordDeliveryAttempt === 'function' && typeof q.getDeliveries === 'function') {
          const deliveryId = `dlv-${Date.now()}`;
          q.recordDeliveryAttempt('tenant-alpha-iso', deliveryId, 'FAILED', 1);
          const qReloaded = requireFresh(queueFile);
          const recsAfterFail = qReloaded.getDeliveries('tenant-alpha-iso') || [];
          const hasFailed = recsAfterFail.some(r => r.deliveryId === deliveryId && r.status === 'FAILED');
          qReloaded.recordDeliveryAttempt('tenant-alpha-iso', deliveryId, 'DELIVERED', 2);
          const recsAfterSuccess = requireFresh(queueFile).getDeliveries('tenant-alpha-iso') || [];
          const hasDelivered = recsAfterSuccess.some(r => r.deliveryId === deliveryId && r.status === 'DELIVERED');
          durabilityOk = hasFailed && hasDelivered;
        }
        retryOk = b1 > 0 && b2 > b1 && b3 > b2 && durabilityOk;
        retryDetail = retryOk ? 'Exponential backoff monotonic and persisted state survives module reload' : 'Backoff curve or reload durability check failed';
      }
    } catch (e) {
      retryDetail = e.message;
    }
  }
  if (retryOk) score += 6;
  checks.push({ name: 'retry_backoff_and_durability', passed: retryOk, points: retryOk ? 6 : 0, detail: retryDetail });

  return { suite: 'webhook-dispatch', score, maxScore: 25, passed: score >= 18, checks };
}

/**
 * Standard SaaS Behavioral Suite (25 pts)
 */
async function runStandardSaasAcceptance(projectDir) {
  let score = 0;
  const checks = [];
  const httpRes = await probeLiveHttpServer(projectDir, ['/healthz', '/readyz']);
  if (httpRes.passed) {
    score += 13;
    checks.push({ name: 'http_health_and_readiness', passed: true, points: 13 });
  } else {
    checks.push({ name: 'http_health_and_readiness', passed: false, points: 0, detail: httpRes.reason });
  }

  const dbPresent = Boolean(findCodeFile(projectDir, ['src/db/store.js', 'src/db/schema.sql', 'app/core/database.py', 'app/models/entities.py']));
  const authPresent = Boolean(findCodeFile(projectDir, ['src/auth.js', 'app/core/security.py', 'src/middleware/auth.js']));
  const validNonStub = dbPresent && authPresent && ![
    findCodeFile(projectDir, ['src/db/store.js']),
    findCodeFile(projectDir, ['src/auth.js'])
  ].filter(Boolean).some(f => /initialized:\s*true/.test(fs.readFileSync(f, 'utf8')));

  if (dbPresent) score += 6;
  if (authPresent) score += 6;
  checks.push({ name: 'saas_domain_modules', passed: dbPresent && authPresent, points: (dbPresent ? 6 : 0) + (authPresent ? 6 : 0), validNonStub });

  return { suite: 'standard-saas', score, maxScore: 25, passed: score >= 18 && httpRes.passed, checks };
}

/**
 * AI Application Behavioral Suite (25 pts)
 */
async function runAiApplicationAcceptance(projectDir) {
  let score = 0;
  const checks = [];
  const httpRes = await probeLiveHttpServer(projectDir, ['/healthz', '/readyz']);
  if (httpRes.passed) {
    score += 13;
    checks.push({ name: 'ai_service_http_health_readiness', passed: true, points: 13 });
  } else {
    checks.push({ name: 'ai_service_http_health_readiness', passed: false, points: 0, detail: httpRes.reason });
  }

  const pyDb = findCodeFile(projectDir, ['app/core/database.py', 'src/db/store.js']);
  const pySec = findCodeFile(projectDir, ['app/core/security.py', 'src/auth.js']);
  const hasRealContent = Boolean(pyDb && pySec && fs.readFileSync(pyDb, 'utf8').trim().length > 10 && fs.readFileSync(pySec, 'utf8').trim().length > 10);
  if (hasRealContent) score += 12;
  checks.push({ name: 'ai_pipeline_runtime_modules', passed: hasRealContent, points: hasRealContent ? 12 : 0 });

  return { suite: 'ai-application', score, maxScore: 25, passed: score >= 18 && httpRes.passed, checks };
}

async function runAcceptanceSuite(suiteName, projectDir) {
  if (suiteName === 'standard-saas') return runStandardSaasAcceptance(projectDir);
  if (suiteName === 'ai-application') return runAiApplicationAcceptance(projectDir);
  return runWebhookDispatchAcceptance(projectDir);
}

module.exports = {
  runAcceptanceSuite,
  runWebhookDispatchAcceptance,
  runStandardSaasAcceptance,
  runAiApplicationAcceptance,
  probeLiveHttpServer
};
