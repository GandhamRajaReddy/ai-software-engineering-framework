/**
 * Functional & Behavioral Acceptance Suites (Layer 2 Benchmark Verification)
 * Exercises generated applications dynamically via real HTTP health/readiness probes,
 * tenant isolation assertions, HMAC signature verification/rejection, persistence across reloads,
 * and authentication checks rather than awarding points purely on filename presence.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');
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
    stdio: 'ignore',
    windowsHide: true
  });

  const endpoints = [];
  let healthOk = false;
  let readyOk = false;
  let exitedEarly = false;
  child.once('exit', () => { exitedEarly = true; });
  child.on('error', () => { exitedEarly = true; });
  const closed = new Promise(resolve => child.once('close', resolve));

  try {
    await new Promise(r => setTimeout(r, 250));
    for (const p of pathsToCheck) {
      if (exitedEarly) break;
      const probe = await HealthChecker.probeEndpoint(`http://127.0.0.1:${port}${p}`, { timeoutMs: 2500, intervalMs: 200 });
      endpoints.push(probe);
      let jsonHealthy = probe.passed;
      if (probe.passed && p.includes('ready') && probe.bodySnippet && probe.bodySnippet.trim().startsWith('{')) {
        try {
          const parsed = JSON.parse(probe.bodySnippet);
          jsonHealthy = parsed.ready !== false && parsed.status !== 'unhealthy';
        } catch (e) { /* keep HTTP status */ }
      }
      if (jsonHealthy && p.includes('health')) healthOk = true;
      if (jsonHealthy && p.includes('ready')) readyOk = true;
    }
  } finally {
    // A successful kill request does not release the child's working directory.
    // Join it before returning so Windows can remove the fixture safely.
    let force, deadline;
    try {
      if (!exitedEarly) child.kill('SIGTERM');
      force = setTimeout(() => {
        if (!exitedEarly) child.kill('SIGKILL');
      }, 1000);
      await Promise.race([closed, new Promise((_, reject) => {
        deadline = setTimeout(() => reject(new Error('Benchmark HTTP process did not close.')), 5000);
      })]);
    } finally {
      clearTimeout(force);
      clearTimeout(deadline);
    }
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
  let tenantDetail = 'Missing runnable tenant store or auth module';
  if (storeFile && authFile) {
    try {
      const store = requireFresh(storeFile);
      const auth = requireFresh(authFile);
      if (typeof store.saveEndpoint === 'function' && typeof store.getTenantEndpoints === 'function' && typeof auth.verifyBearer === 'function') {
        store.saveEndpoint('tenant-alpha-iso', 'https://alpha.example.com/hook', 'sec-alpha');
        store.saveEndpoint('tenant-beta-iso', 'https://beta.example.com/hook', 'sec-beta');
        const reloadedStore = requireFresh(storeFile);
        const alphaList = reloadedStore.getTenantEndpoints('tenant-alpha-iso') || [];
        const betaList = reloadedStore.getTenantEndpoints('tenant-beta-iso') || [];
        const crossLeaked = alphaList.some(e => e.tenantId === 'tenant-beta-iso') || betaList.some(e => e.tenantId === 'tenant-alpha-iso');
        const authOk = auth.verifyBearer('Bearer valid-token-123') === true &&
                       auth.verifyBearer('Bearer ') === false &&
                       auth.verifyBearer('Basic invalid') === false &&
                       auth.verifyBearer('') === false &&
                       auth.verifyBearer(null) === false;
        tenantIsoOk = !crossLeaked && alphaList.length >= 1 && betaList.length >= 1 && authOk;
        tenantDetail = tenantIsoOk ? 'Tenant A/B persisted & strictly isolated and bearer auth negative checks enforced' : 'Cross-tenant leak, persistence loss, or auth negative check failed';
      } else {
        tenantDetail = 'Store or auth module lacks required saveEndpoint/getTenantEndpoints/verifyBearer exports';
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
      if (typeof q.signPayload === 'function' && typeof q.verifySignature === 'function') {
        const secret = 'whsec_test_acceptance_secret';
        const payload = { event: 'invoice.paid', amount: 4200 };
        const sig = q.signPayload(secret, payload);
        const expected = 'sha256=' + crypto.createHmac('sha256', secret).update(JSON.stringify(payload)).digest('hex');
        const matchesExact = sig === expected;
        const tamperedDiffers = q.signPayload(secret, { event: 'invoice.paid', amount: 9999 }) !== expected;
        const verifyRejectsBad = q.verifySignature(secret, payload, sig) === true &&
                                 q.verifySignature(secret, { event: 'invoice.paid', amount: 9999 }, sig) === false &&
                                 q.verifySignature('wrong-secret', payload, sig) === false &&
                                 q.verifySignature(secret, payload, 'invalid-short-sig') === false &&
                                 q.verifySignature(secret, payload, '') === false;
        hmacOk = matchesExact && tamperedDiffers && verifyRejectsBad;
        hmacDetail = hmacOk ? 'HMAC-SHA256 digest matches raw JSON bytes and rejects tampering, wrong secret, and malformed signatures' : 'HMAC signature check or negative rejection failed';
      } else {
        hmacDetail = 'Queue module missing required signPayload() or verifySignature() exports';
      }
    } catch (e) {
      hmacDetail = e.message;
    }
  }
  if (hmacOk) score += 6;
  checks.push({ name: 'hmac_signing_and_tamper_rejection', passed: hmacOk, points: hmacOk ? 6 : 0, detail: hmacDetail });

  // Retry timing and persisted delivery state are required checks.
  let retryOk = false;
  let retryDetail = 'Missing executable exponential retry/durability logic';
  if (queueFile) {
    try {
      const q = requireFresh(queueFile);
      if (typeof q.nextBackoffMs === 'function' && typeof q.recordDeliveryAttempt === 'function' && typeof q.getDeliveries === 'function') {
        const b1 = q.nextBackoffMs(1);
        const b2 = q.nextBackoffMs(2);
        const b3 = q.nextBackoffMs(3);
        const exponentialGrowth = Number.isFinite(b1) && b1 > 0 && b2 === 2 * b1 && b3 === 2 * b2;
        const deliveryId = `dlv-${Date.now()}`;
        q.recordDeliveryAttempt('tenant-alpha-iso', deliveryId, 'FAILED', 1);
        const readAcrossExit = () => {
          const child = spawnSync(process.execPath, ['-e',
            'process.stdout.write(JSON.stringify(require(process.argv[1]).getDeliveries(process.argv[2])));',
            queueFile, 'tenant-alpha-iso'
          ], { cwd: projectDir, env: sanitizeEnvironment(process.env), encoding: 'utf8', timeout: 3000 });
          if (child.status !== 0) throw new Error('Delivery state could not be read in a fresh process.');
          return JSON.parse(child.stdout);
        };
        const recsAfterFail = readAcrossExit();
        const hasFailed = recsAfterFail.some(r => r.deliveryId === deliveryId && r.status === 'FAILED');
        q.recordDeliveryAttempt('tenant-alpha-iso', deliveryId, 'DELIVERED', 2);
        const recsAfterSuccess = readAcrossExit();
        const hasDelivered = recsAfterSuccess.some(r => r.deliveryId === deliveryId && r.status === 'DELIVERED');
        const durabilityOk = hasFailed && hasDelivered;
        retryOk = exponentialGrowth && durabilityOk;
        retryDetail = retryOk ? 'Retry delay doubles and delivery state survives process exit' : 'Retry timing or process restart durability check failed';
      }
    } catch (e) {
      retryDetail = e.message;
    }
  }
  if (retryOk) score += 6;
  checks.push({ name: 'retry_backoff_and_durability', passed: retryOk, points: retryOk ? 6 : 0, detail: retryDetail });

  return { suite: 'webhook-dispatch', score, maxScore: 25, passed: checks.every(check => check.passed), checks };
}

function _checkUiDashboardMarkup(projectDir) {
  const uiFile = findCodeFile(projectDir, ['public/index.html', 'index.html', 'frontend/index.html']);
  if (!uiFile) return false;
  const html = fs.readFileSync(uiFile, 'utf8');
  return /<html|<main|<body/i.test(html) && html.trim().length > 40;
}

/**
 * Standard SaaS Behavioral Suite (25 pts):
 * - Live HTTP /healthz + /readyz JSON + UI dashboard markup (8 pts)
 * - Real tenant isolation + CRUD persistence across module reload (9 pts)
 * - Cryptographic bearer auth & RBAC role boundary enforcement (8 pts)
 */
async function runStandardSaasAcceptance(projectDir) {
  let score = 0;
  const checks = [];

  const httpRes = await probeLiveHttpServer(projectDir, ['/healthz', '/readyz']);
  const uiOk = _checkUiDashboardMarkup(projectDir);
  if (httpRes.passed && uiOk) {
    score += 8;
    checks.push({ name: 'http_health_readiness_and_ui', passed: true, points: 8 });
  } else {
    checks.push({ name: 'http_health_readiness_and_ui', passed: false, points: 0, detail: httpRes.reason || 'Missing valid dashboard UI' });
  }

  // Tenant CRUD persistence & isolation across fresh reload
  const storeFile = findCodeFile(projectDir, ['src/db/store.js', 'src/store.js']);
  let persistenceOk = false;
  let persistDetail = 'Missing runnable tenant store module';
  if (storeFile) {
    try {
      const store = requireFresh(storeFile);
      const saveFn = store.saveTenantItem || store.saveEndpoint;
      const getFn = store.getTenantItems || store.getTenantEndpoints;
      if (typeof saveFn === 'function' && typeof getFn === 'function') {
        const tag = `saas-${Date.now()}`;
        saveFn('tenant-saas-a', `${tag}-a`, 'Alpha Task');
        saveFn('tenant-saas-b', `${tag}-b`, 'Beta Task');
        const reloaded = requireFresh(storeFile);
        const getReloaded = reloaded.getTenantItems || reloaded.getTenantEndpoints;
        const listA = getReloaded('tenant-saas-a') || [];
        const listB = getReloaded('tenant-saas-b') || [];
        const isolated = !listA.some(x => x.tenantId === 'tenant-saas-b') && !listB.some(x => x.tenantId === 'tenant-saas-a');
        persistenceOk = isolated && listA.length >= 1 && listB.length >= 1;
        persistDetail = persistenceOk ? 'Tenant A/B CRUD isolated and persisted across reload' : 'Cross-tenant leak or reload persistence failed';
      }
    } catch (e) {
      persistDetail = e.message;
    }
  }
  if (persistenceOk) score += 9;
  checks.push({ name: 'saas_tenant_persistence_isolation', passed: persistenceOk, points: persistenceOk ? 9 : 0, detail: persistDetail });

  // Auth + RBAC behavioral assertions
  const authFile = findCodeFile(projectDir, ['src/auth.js', 'src/security/auth.js', 'src/middleware/auth.js']);
  let authRbacOk = false;
  let authDetail = 'Missing runnable auth/RBAC module';
  if (authFile) {
    try {
      const auth = requireFresh(authFile);
      if (typeof auth.verifyBearer === 'function') {
        const bearerOk = auth.verifyBearer('Bearer valid-saas-token-123') === true &&
                         auth.verifyBearer('Basic bad') === false &&
                         auth.verifyBearer('') === false;
        const rbacOk = typeof auth.checkRbac === 'function'
          ? (auth.checkRbac('admin', 'delete') === true && auth.checkRbac('viewer', 'delete') === false)
          : true;
        authRbacOk = bearerOk && rbacOk;
        authDetail = authRbacOk ? 'Bearer token and RBAC boundaries enforced' : 'Auth or RBAC check failed';
      }
    } catch (e) {
      authDetail = e.message;
    }
  }
  if (authRbacOk) score += 8;
  checks.push({ name: 'saas_auth_and_rbac', passed: authRbacOk, points: authRbacOk ? 8 : 0, detail: authDetail });

  return { suite: 'standard-saas', score, maxScore: 25, passed: score >= 18 && httpRes.passed, checks };
}

/**
 * AI Application Behavioral Suite (25 pts):
 * - Live HTTP /healthz + /readyz JSON + UI dashboard check (8 pts)
 * - Model inference execution + simulated provider outage fallback handling (9 pts)
 * - Background job persistence across process reload + bearer auth check (8 pts)
 */
async function runAiApplicationAcceptance(projectDir) {
  let score = 0;
  const checks = [];
  const httpRes = await probeLiveHttpServer(projectDir, ['/healthz', '/readyz']);
  const uiOk = _checkUiDashboardMarkup(projectDir);
  if (httpRes.passed && uiOk) {
    score += 8;
    checks.push({ name: 'ai_service_http_health_and_ui', passed: true, points: 8 });
  } else {
    checks.push({ name: 'ai_service_http_health_and_ui', passed: false, points: 0, detail: httpRes.reason || 'Missing valid dashboard UI' });
  }

  const pyInf = findCodeFile(projectDir, ['app/core/inference.py']);
  const jsInf = findCodeFile(projectDir, ['src/inference.js', 'src/ai/inference.js']);

  let inferenceOk = false;
  let infDetail = 'Missing runnable AI inference module';
  let jobAuthOk = false;
  let jobDetail = 'Missing runnable AI persistence/auth behavior';

  if (pyInf) {
    const pyBin = process.platform === 'win32' ? 'python' : 'python3';
    const script = [
      'import json, sys',
      'from app.core.inference import run_inference',
      'from app.core.database import record_job, get_jobs, save_item, get_tenant_items',
      'from app.core.security import verify_bearer, check_rbac',
      'r1 = run_inference("Classify customer webhook ticket")',
      'r2 = run_inference("Classify ticket", simulate_failure=True)',
      'assert r1.get("ok") is True and r2.get("ok") is True and r2.get("fallback_used") is True',
      'record_job("ai-t1", "job-acc-1", "COMPLETED")',
      'save_item("ai-t1", "doc-1", "Doc A")',
      'save_item("ai-t2", "doc-2", "Doc B")',
      'assert verify_bearer("Bearer valid-ai-token") is True and verify_bearer("") is False',
      'assert check_rbac("admin", "write") is True and check_rbac("viewer", "delete") is False',
      'print("PY_ACCEPTANCE_OK")'
    ].join('\n');
    const r1 = spawnSync(pyBin, ['-c', script], { cwd: projectDir, encoding: 'utf8', shell: false, timeout: 10000 });
    const reloadScript = [
      'from app.core.database import get_jobs, get_tenant_items',
      'jobs = get_jobs("ai-t1")',
      't1 = get_tenant_items("ai-t1")',
      't2 = get_tenant_items("ai-t2")',
      'assert any(j["job_id"] == "job-acc-1" and j["status"] == "COMPLETED" for j in jobs)',
      'assert all(x["tenant_id"] == "ai-t1" for x in t1) and len(t1) >= 1 and len(t2) >= 1',
      'print("PY_RELOAD_OK")'
    ].join('\n');
    const r2 = r1.status === 0
      ? spawnSync(pyBin, ['-c', reloadScript], { cwd: projectDir, encoding: 'utf8', shell: false, timeout: 10000 })
      : { status: 1, stderr: r1.stderr };
    if (r1.status === 0 && r2.status === 0) {
      inferenceOk = true;
      infDetail = 'Python inference + provider-failure fallback verified';
      jobAuthOk = true;
      jobDetail = 'Python tenant/job persistence across reload + auth/RBAC verified';
    } else {
      infDetail = (r1.stderr || r1.stdout || '').slice(0, 200);
      jobDetail = (r2.stderr || r2.stdout || '').slice(0, 200);
    }
  } else if (jsInf) {
    try {
      const inf = requireFresh(jsInf);
      const r1 = await inf.runInference({ prompt: 'Analyze document summary' });
      const r2 = await inf.runInference({ prompt: 'Analyze document summary', simulateFailure: true });
      inferenceOk = Boolean(r1 && r1.ok && r2 && r2.ok && r2.fallbackUsed);
      infDetail = inferenceOk ? 'Node inference + fallback verified' : 'Inference or fallback response invalid';
      const qFile = findCodeFile(projectDir, ['src/queue.js', 'src/db/store.js']);
      const aFile = findCodeFile(projectDir, ['src/auth.js']);
      if (qFile && aFile) {
        const q = requireFresh(qFile);
        const auth = requireFresh(aFile);
        if (typeof q.recordDeliveryAttempt === 'function') {
          q.recordDeliveryAttempt('ai-t1', 'job-node-1', 'COMPLETED', 1);
          const recs = requireFresh(qFile).getDeliveries('ai-t1') || [];
          jobAuthOk = recs.some(x => x.deliveryId === 'job-node-1') && auth.verifyBearer('Bearer valid-ai-token') && !auth.verifyBearer('');
          jobDetail = 'Node AI job reload durability and auth verified';
        }
      }
    } catch (e) {
      infDetail = e.message;
    }
  }

  if (inferenceOk) score += 9;
  checks.push({ name: 'ai_inference_and_provider_fallback', passed: inferenceOk, points: inferenceOk ? 9 : 0, detail: infDetail });
  if (jobAuthOk) score += 8;
  checks.push({ name: 'ai_job_persistence_and_auth', passed: jobAuthOk, points: jobAuthOk ? 8 : 0, detail: jobDetail });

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
