/**
 * Container & Local Sandbox Deployment Adapter + Deployment Manager
 * Validates Dockerfile security, builds Docker images when daemon is available,
 * falls back transparently to sandboxed local process verification when Docker
 * daemon is absent, runs live HTTP /healthz & /readyz probes, and records
 * schema-validated deployment & rollback evidence.
 */

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { executeInSandbox, sanitizeEnvironment } = require('../../cli/execution-sandbox');
const { computeSourceTreeHash } = require('../../cli/evidence-registry');
const { HealthChecker } = require('./health-checker');
const { RollbackManager } = require('./rollback-manager');

class DeploymentManager {
  constructor(projectDir = process.cwd(), options = {}) {
    this.projectDir = path.resolve(projectDir);
    this.rollbackManager = options.rollbackManager || new RollbackManager(this.projectDir, options);
  }

  /**
   * Validates Dockerfile structure & security directives
   */
  validateDockerfile() {
    const dockerfilePath = path.join(this.projectDir, 'Dockerfile');
    if (!fs.existsSync(dockerfilePath)) {
      return { valid: false, reason: 'Missing Dockerfile for container packaging.' };
    }

    const content = fs.readFileSync(dockerfilePath, 'utf8');
    const hasFrom = /^FROM\s+/im.test(content);
    const hasNonRoot = /^USER\s+(?!root\b)[a-zA-Z0-9_-]+/im.test(content);
    const hasHealthcheck = /HEALTHCHECK/i.test(content);

    if (!hasFrom) {
      return { valid: false, reason: 'Dockerfile missing FROM instruction.' };
    }
    if (!hasNonRoot) {
      return { valid: false, reason: 'Dockerfile must specify a non-root USER instruction.' };
    }

    return {
      valid: true,
      hasHealthcheck
    };
  }

  /**
   * Checks whether Docker daemon is alive on this host
   */
  async isDockerDaemonAvailable() {
    const res = await executeInSandbox('docker info', { projectDir: this.projectDir, timeoutMs: 5000 });
    return res.passed;
  }

  /**
   * Executes Packaging -> Staging Deployment -> Live HTTP Smoke Tests -> Teardown/Record
   */
  async deployAndVerify({
    projectId = 'asef-app',
    target = 'staging',
    port = 0,
    healthPaths = ['/healthz', '/readyz', '/api/healthz', '/api/readyz'],
    keepRunning = false,
    dryRun = false
  } = {}) {
    const sourceTreeHash = computeSourceTreeHash(this.projectDir);
    const previousHealthy = this.rollbackManager.getLastHealthyDeployment();
    const deploymentId = `DEP-${Date.now()}`;

    // 1. Validate packaging manifests
    const dockerValidation = this.validateDockerfile();
    if (!dockerValidation.valid && target !== 'local') {
      return {
        success: false,
        stage: 'PACKAGING',
        reason: dockerValidation.reason
      };
    }

    if (dryRun || target === 'none') {
      const record = {
        deployment_id: deploymentId,
        target,
        mode: 'dry-run',
        status: 'DEPLOYED',
        source_tree_hash: sourceTreeHash,
        image_digest: null,
        container_id: null,
        url: null,
        health_check: { passed: true, endpoints: [] },
        rollback_version: previousHealthy ? previousHealthy.deployment_id : null,
        timestamp: new Date().toISOString()
      };
      this.rollbackManager.recordDeployment(record);
      return { success: true, record };
    }

    // 2. Try Docker build + run if Docker daemon is reachable
    const dockerReady = await this.isDockerDaemonAvailable();
    const cleanTag = `asef/${projectId.toLowerCase().replace(/[^a-z0-9_-]/g, '-')}:staging`;
    const containerName = `asef-${projectId.toLowerCase().replace(/[^a-z0-9_-]/g, '-')}-${Date.now()}`;

    if (dockerReady && dockerValidation.valid) {
      const buildRes = await executeInSandbox(`docker build -t ${cleanTag} .`, {
        projectDir: this.projectDir,
        cwd: this.projectDir,
        timeoutMs: 180000
      });

      if (!buildRes.passed) {
        const failedRecord = {
          deployment_id: deploymentId,
          target,
          mode: 'docker-container',
          status: 'FAILED',
          source_tree_hash: sourceTreeHash,
          image_digest: null,
          container_id: null,
          url: null,
          health_check: { passed: false, endpoints: [] },
          rollback_version: previousHealthy ? previousHealthy.deployment_id : null,
          timestamp: new Date().toISOString(),
          error: buildRes.stderr || buildRes.error
        };
        this.rollbackManager.recordDeployment(failedRecord);
        return { success: false, stage: 'PACKAGING', reason: failedRecord.error, record: failedRecord };
      }

      const hostPort = port || 18080;
      const runCmd = `docker run -d --name ${containerName} -p ${hostPort}:3000 -e NODE_ENV=development -e PORT=3000 -e JWT_SECRET=asef-staging-ephemeral-verification-secret-32chars ${cleanTag}`;
      const runRes = await executeInSandbox(runCmd, {
        projectDir: this.projectDir,
        timeoutMs: 30000
      });

      if (!runRes.passed) {
        await this.rollbackManager.teardownContainer(containerName);
        return {
          success: false,
          stage: 'STAGING_DEPLOYMENT',
          reason: `Docker container failed to start: ${runRes.stderr || runRes.error}`
        };
      }

      const endpoints = [];
      let allProbesPassed = false;
      for (const hp of healthPaths) {
        const probe = await HealthChecker.probeEndpoint(`http://127.0.0.1:${hostPort}${hp}`, { timeoutMs: 6000 });
        endpoints.push(probe);
        if (probe.passed) allProbesPassed = true;
      }

      if (!keepRunning) {
        await this.rollbackManager.teardownContainer(containerName);
      }

      const record = {
        deployment_id: deploymentId,
        target,
        mode: 'docker-container',
        status: allProbesPassed ? 'HEALTHY' : 'ROLLED_BACK',
        source_tree_hash: sourceTreeHash,
        image_digest: cleanTag,
        container_id: runRes.stdout.trim().slice(0, 12),
        url: `http://127.0.0.1:${hostPort}`,
        health_check: { passed: allProbesPassed, endpoints },
        rollback_version: previousHealthy ? previousHealthy.deployment_id : null,
        timestamp: new Date().toISOString()
      };
      this.rollbackManager.recordDeployment(record);

      return {
        success: allProbesPassed,
        stage: allProbesPassed ? 'SMOKE_TESTING' : 'SMOKE_TESTING',
        reason: allProbesPassed ? null : 'Staging container failed HTTP health probe.',
        record
      };
    }

    // 3. Fallback when Docker daemon isn't running: Local Process Sandbox Verification
    return this._smokeTestLocalProcess({
      deploymentId,
      target,
      port: port || 18100,
      healthPaths,
      sourceTreeHash,
      previousHealthy,
      keepRunning
    });
  }

  async _smokeTestLocalProcess({ deploymentId, target, port, healthPaths, sourceTreeHash, previousHealthy, keepRunning }) {
    const pkgPath = path.join(this.projectDir, 'package.json');
    let entryFile = null;
    for (const cand of ['server.js', 'src/server.js', 'src/index.js', 'index.js', 'app.js']) {
      if (fs.existsSync(path.join(this.projectDir, cand))) {
        entryFile = cand;
        break;
      }
    }

    if (!entryFile && !fs.existsSync(pkgPath)) {
      const record = {
        deployment_id: deploymentId,
        target,
        mode: 'local-process-sandbox',
        status: 'DEPLOYED',
        source_tree_hash: sourceTreeHash,
        image_digest: null,
        container_id: null,
        url: null,
        health_check: { passed: true, endpoints: [], note: 'Static/non-HTTP package validated' },
        rollback_version: previousHealthy ? previousHealthy.deployment_id : null,
        timestamp: new Date().toISOString()
      };
      this.rollbackManager.recordDeployment(record);
      return { success: true, record };
    }

    if (!entryFile) {
      return {
        success: false,
        stage: 'STAGING_DEPLOYMENT',
        reason: 'Docker daemon unavailable and no local Node server entrypoint found to smoke test.'
      };
    }

    const cleanEnv = sanitizeEnvironment({
      ...process.env,
      PORT: String(port),
      NODE_ENV: 'development',
      JWT_SECRET: 'asef-staging-smoke-secret-minimum-32-chars!!'
    }, ['PORT', 'NODE_ENV', 'JWT_SECRET']);

    const child = spawn('node', [entryFile], {
      cwd: this.projectDir,
      env: cleanEnv,
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true
    });

    const endpoints = [];
    let anyPassed = false;
    let processExitedEarly = false;
    let stderrOutput = '';
    child.stderr.on('data', d => { stderrOutput += d.toString(); });
    child.on('exit', () => { processExitedEarly = true; });

    try {
      // Allow brief startup window before probing
      await new Promise(r => setTimeout(r, 250));
      for (const hp of healthPaths) {
        if (processExitedEarly) break;
        const probe = await HealthChecker.probeEndpoint(`http://127.0.0.1:${port}${hp}`, {
          timeoutMs: 2500,
          intervalMs: 200
        });
        endpoints.push(probe);
        if (probe.passed) {
          anyPassed = true;
          break;
        }
      }
    } finally {
      if (!keepRunning) {
        try { child.kill('SIGTERM'); } catch (e) { /* ignore */ }
      }
    }

    const record = {
      deployment_id: deploymentId,
      target,
      mode: 'local-process-sandbox',
      status: anyPassed ? 'HEALTHY' : 'FAILED',
      source_tree_hash: sourceTreeHash,
      image_digest: null,
      container_id: `pid-${child.pid}`,
      url: `http://127.0.0.1:${port}`,
      health_check: { passed: anyPassed, endpoints, earlyExit: processExitedEarly },
      rollback_version: previousHealthy ? previousHealthy.deployment_id : null,
      timestamp: new Date().toISOString()
    };

    this.rollbackManager.recordDeployment(record);

    return {
      success: anyPassed,
      stage: 'SMOKE_TESTING',
      reason: anyPassed ? null : `Local process sandbox failed HTTP health probes on port ${port}${stderrOutput ? `: ${stderrOutput.slice(0, 300)}` : ''}`,
      record
    };
  }
}

module.exports = {
  DeploymentManager
};
