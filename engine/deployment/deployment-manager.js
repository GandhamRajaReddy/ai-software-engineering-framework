/**
 * Container & Local Sandbox Deployment Adapter + Deployment Manager
 * Validates Dockerfile security, builds Docker images when daemon is available,
 * falls back transparently to sandboxed local process verification when Docker
 * daemon is absent, runs live HTTP /healthz & /readyz probes, and records
 * schema-validated deployment & rollback evidence.
 */

const fs = require('fs');
const path = require('path');
const net = require('net');
const { spawn, spawnSync } = require('child_process');
const { executeInSandbox, sanitizeEnvironment, killProcessTree } = require('../../cli/execution-sandbox');
const { computeSourceTreeHash } = require('../../cli/evidence-registry');
const { HealthChecker } = require('./health-checker');
const { RollbackManager } = require('./rollback-manager');

class DeploymentManager {
  constructor(projectDir = process.cwd(), options = {}) {
    this.projectDir = path.resolve(projectDir);
    this.localOnly = Boolean(options.localOnly);
    this.rollbackManager = options.rollbackManager || new RollbackManager(this.projectDir, options);
  }

  /**
   * Finds an ephemeral unused local TCP port on 127.0.0.1
   */
  static findFreePort() {
    return new Promise((resolve) => {
      const srv = net.createServer();
      srv.unref();
      srv.on('error', () => resolve(18080 + Math.floor(Math.random() * 1000)));
      srv.listen(0, '127.0.0.1', () => {
        const addr = srv.address();
        const freePort = addr && typeof addr === 'object' ? addr.port : 18080;
        srv.close(() => resolve(freePort));
      });
    });
  }

  /**
   * Parses EXPOSE port from Dockerfile (stack-aware fallback)
   */
  parseDockerfilePort() {
    const dockerfilePath = path.join(this.projectDir, 'Dockerfile');
    if (!fs.existsSync(dockerfilePath)) return 3000;
    const content = fs.readFileSync(dockerfilePath, 'utf8');
    const match = content.match(/^EXPOSE\s+(\d+)/im);
    if (match) {
      return parseInt(match[1], 10);
    }
    if (/FROM\s+python:/im.test(content) || /uvicorn|gunicorn|fastapi|django/i.test(content)) {
      return 8000;
    }
    if (/FROM\s+golang:/im.test(content)) {
      return 8080;
    }
    return 3000;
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
    if (this.localOnly) return false;
    const res = await executeInSandbox('docker info --format "{{.OSType}}"', { projectDir: this.projectDir, timeoutMs: 5000 });
    if (!res.passed) return false;
    const osType = String(res.stdout || '').trim().toLowerCase();
    // On Windows hosts running Windows-container Docker daemons (such as windows-latest CI),
    // Linux-based images (alpine/slim) cannot build natively; route to local-process-sandbox unless Linux containers are active.
    if (process.platform === 'win32' && osType && osType !== 'linux') {
      return false;
    }
    return true;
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
    dryRun = false,
    autoRollback = true,
    allowSchemaIncompatibleRollback = false,
    schemaDowngradeVerified = false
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
    const slug = projectId.toLowerCase().replace(/[^a-z0-9_-]/g, '-');
    const cleanTag = `asef/${slug}:staging`;
    const immutableTag = `asef/${slug}:${deploymentId.toLowerCase()}`;
    const containerName = `asef-${slug}-${Date.now()}`;

    if (dockerReady && dockerValidation.valid) {
      const buildRes = await executeInSandbox(`docker build -t ${immutableTag} -t ${cleanTag} .`, {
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

      const hostPort = port || await DeploymentManager.findFreePort();
      const containerPort = this.parseDockerfilePort();
      const runCmd = `docker run -d --name ${containerName} -p ${hostPort}:${containerPort} -e NODE_ENV=development -e PORT=${containerPort} -e JWT_SECRET=asef-staging-ephemeral-verification-secret-32chars ${immutableTag}`;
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

      const { passed: allProbesPassed, endpoints, exitedEarly } = await this._probeContainerHealth(
        containerName,
        hostPort,
        healthPaths,
        { timeoutMs: 6000 }
      );

      let imageDigest = immutableTag;
      try {
        const digestRes = await executeInSandbox(`docker images --no-trunc --quiet ${immutableTag}`, { projectDir: this.projectDir, timeoutMs: 5000 });
        if (digestRes.passed && digestRes.stdout && digestRes.stdout.trim()) {
          imageDigest = digestRes.stdout.trim().split(/\r?\n/)[0];
        }
      } catch (e) { /* keep tag */ }

      if (!keepRunning) {
        await this.rollbackManager.teardownContainer(containerName);
      }

      if (allProbesPassed) {
        this.rollbackManager.saveHealthySnapshot(deploymentId, {
          sourceTreeHash,
          imageDigest,
          imageTag: cleanTag,
          immutableTag
        });
      }

      let rollbackVerification = null;
      if (!allProbesPassed && previousHealthy && autoRollback !== false) {
        rollbackVerification = await this.rollbackToPreviousHealthy({
          target,
          healthPaths,
          allowSchemaIncompatibleRollback,
          schemaDowngradeVerified
        });
      }

      const depStatus = allProbesPassed
        ? 'HEALTHY'
        : (rollbackVerification && rollbackVerification.blockedBySchemaIncompatibility
          ? 'BLOCKED'
          : (rollbackVerification && rollbackVerification.restored ? 'ROLLED_BACK' : 'FAILED'));

      const record = {
        deployment_id: deploymentId,
        target,
        mode: 'docker-container',
        status: depStatus,
        source_tree_hash: sourceTreeHash,
        image_digest: imageDigest,
        image_tag: cleanTag,
        immutable_tag: immutableTag,
        container_id: runRes.stdout.trim().slice(0, 12),
        url: `http://127.0.0.1:${hostPort}`,
        health_check: { passed: allProbesPassed, endpoints, earlyExit: exitedEarly },
        rollback_version: previousHealthy ? previousHealthy.deployment_id : null,
        rollback_verification: rollbackVerification,
        timestamp: new Date().toISOString()
      };
      this.rollbackManager.recordDeployment(record);

      return {
        success: allProbesPassed,
        stage: 'SMOKE_TESTING',
        reason: allProbesPassed ? null : 'Staging container failed HTTP health probe.',
        rollbackVerification,
        record
      };
    }

    // 3. Fallback when Docker daemon isn't running: Local Process Sandbox Verification
    const freePort = port || await DeploymentManager.findFreePort();
    return this._smokeTestLocalProcess({
      deploymentId,
      target,
      port: freePort,
      healthPaths,
      sourceTreeHash,
      previousHealthy,
      keepRunning,
      autoRollback,
      allowSchemaIncompatibleRollback,
      schemaDowngradeVerified
    });
  }

  async _isContainerRunning(containerName) {
    const res = await executeInSandbox(`docker inspect -f "{{.State.Running}}" ${containerName}`, {
      projectDir: this.projectDir,
      timeoutMs: 3000
    });
    return res.passed && String(res.stdout).trim() === 'true';
  }

  async _probeContainerHealth(containerName, hostPort, healthPaths, { timeoutMs = 6000 } = {}) {
    await new Promise(r => setTimeout(r, 350));
    const endpoints = [];
    let passed = false;
    let exitedEarly = false;

    for (const hp of healthPaths) {
      if (!(await this._isContainerRunning(containerName))) {
        exitedEarly = true;
        break;
      }
      const probe = await HealthChecker.probeEndpoint(`http://127.0.0.1:${hostPort}${hp}`, {
        timeoutMs: Math.min(timeoutMs, 2500),
        intervalMs: 200
      });
      endpoints.push(probe);
      if (probe.passed) {
        passed = true;
        break;
      }
    }

    return { passed, endpoints, exitedEarly };
  }

  /**
   * Restores the previous HEALTHY deployment snapshot/container and runs live HTTP probes to verify recovery
   */
  async rollbackToPreviousHealthy({
    target = 'staging',
    port = 0,
    healthPaths = ['/healthz', '/readyz', '/api/healthz', '/api/readyz'],
    keepRunning = false,
    allowSchemaIncompatibleRollback = false,
    schemaDowngradeVerified = false
  } = {}) {
    const prev = this.rollbackManager.getLastHealthyDeployment();
    if (!prev) {
      return {
        attempted: false,
        restored: false,
        healthPassed: false,
        reason: 'No prior HEALTHY deployment found to roll back to.'
      };
    }

    const compatibilityReport = this.rollbackManager.checkRollbackCompatibility(prev.deployment_id);
    if (compatibilityReport.checked && compatibilityReport.schemaCompatible === false && !allowSchemaIncompatibleRollback && !schemaDowngradeVerified) {
      return {
        attempted: true,
        restored: false,
        blockedBySchemaIncompatibility: true,
        requiresApproval: true,
        restoredDeploymentId: prev.deployment_id,
        workspaceRestored: false,
        healthPassed: false,
        rollbackScope: 'BLOCKED_SCHEMA_INCOMPATIBLE',
        compatibilityReport,
        reason: `Automatic rollback blocked: database schema changed between releases (${(compatibilityReport.schemaChanges || []).join(', ')}). Authorize with schemaDowngradeVerified or allowSchemaIncompatibleRollback.`
      };
    }

    const resolvedRollbackScope = (schemaDowngradeVerified || allowSchemaIncompatibleRollback)
      ? 'application-with-verified-schema-downgrade'
      : (compatibilityReport.rollbackScope || 'application-only-data-unverified');
    const dockerReady = await this.isDockerDaemonAvailable();
    if (dockerReady && prev.mode === 'docker-container' && (prev.immutable_tag || prev.image_digest)) {
      const hostPort = port || await DeploymentManager.findFreePort();
      const containerName = `asef-rollback-${Date.now()}`;
      const containerPort = this.parseDockerfilePort();
      const imageRef = prev.immutable_tag || prev.image_digest;
      const runCmd = `docker run -d --name ${containerName} -p ${hostPort}:${containerPort} -e NODE_ENV=development -e PORT=${containerPort} -e JWT_SECRET=asef-staging-rollback-secret-32chars ${imageRef}`;
      const runRes = await executeInSandbox(runCmd, { projectDir: this.projectDir, timeoutMs: 30000 });
      let healthPassed = false;
      let endpoints = [];
      if (runRes.passed) {
        const probeRes = await this._probeContainerHealth(containerName, hostPort, healthPaths, { timeoutMs: 4000 });
        healthPassed = probeRes.passed;
        endpoints = probeRes.endpoints;
        if (!keepRunning) {
          await this.rollbackManager.teardownContainer(containerName);
        }
      }
      let workspaceRestored = false;
      if (healthPassed) {
        workspaceRestored = this.rollbackManager.restoreHealthySnapshot(prev.deployment_id);
        if (prev.image_tag) {
          await executeInSandbox(`docker tag ${imageRef} ${prev.image_tag}`, { projectDir: this.projectDir, timeoutMs: 5000 });
        }
      }
      return {
        attempted: true,
        restored: runRes.passed && healthPassed,
        restoredDeploymentId: prev.deployment_id,
        workspaceRestored,
        rollbackScope: resolvedRollbackScope,
        compatibilityReport,
        mode: 'docker-container',
        healthPassed,
        endpoints
      };
    }

    const snapshotDir = this.rollbackManager.getHealthySnapshotDir(prev.deployment_id);
    if (!snapshotDir) {
      return {
        attempted: true,
        restored: false,
        restoredDeploymentId: prev.deployment_id,
        compatibilityReport,
        healthPassed: false,
        reason: `Healthy snapshot directory missing for ${prev.deployment_id}`
      };
    }

    const freePort = port || await DeploymentManager.findFreePort();
    const smoke = await this._runLocalSmokeInDir(snapshotDir, {
      port: freePort,
      healthPaths,
      keepRunning
    });
    const workspaceRestored = smoke.anyPassed ? this.rollbackManager.restoreHealthySnapshot(prev.deployment_id) : false;
    return {
      attempted: true,
      restored: smoke.anyPassed,
      restoredDeploymentId: prev.deployment_id,
      workspaceRestored,
      rollbackScope: resolvedRollbackScope,
      compatibilityReport,
      mode: 'local-process-sandbox',
      snapshotDir,
      healthPassed: smoke.anyPassed,
      endpoints: smoke.endpoints,
      reason: smoke.anyPassed ? null : smoke.errorReason
    };
  }

  async _runLocalSmokeInDir(workDir, { port, healthPaths, keepRunning }) {
    const pkgPath = path.join(workDir, 'package.json');
    const reqTxtPath = path.join(workDir, 'requirements.txt');
    let entryFile = null;
    for (const cand of ['server.js', 'src/server.js', 'src/index.js', 'index.js', 'app.js']) {
      if (fs.existsSync(path.join(workDir, cand))) {
        entryFile = cand;
        break;
      }
    }

    let pythonEntry = null;
    if (!entryFile) {
      for (const cand of ['app/main.py', 'main.py', 'app.py']) {
        if (fs.existsSync(path.join(workDir, cand))) {
          pythonEntry = cand;
          break;
        }
      }
    }

    if (!entryFile && !pythonEntry && !fs.existsSync(pkgPath) && !fs.existsSync(reqTxtPath)) {
      return { staticOnly: true, anyPassed: true, endpoints: [], pid: null, processExitedEarly: false, errorReason: null };
    }

    if (!entryFile && !pythonEntry) {
      return { staticOnly: false, anyPassed: false, endpoints: [], pid: null, processExitedEarly: true, errorReason: 'Docker daemon unavailable and no local server entrypoint found to smoke test.' };
    }

    const cleanEnv = sanitizeEnvironment({
      ...process.env,
      PORT: String(port),
      NODE_ENV: 'development',
      JWT_SECRET: 'asef-staging-smoke-secret-minimum-32-chars!!'
    }, ['PORT', 'NODE_ENV', 'JWT_SECRET']);

    let spawnCmd = process.execPath;
    let spawnArgs = [entryFile];
    if (!entryFile && pythonEntry) {
      spawnCmd = process.platform === 'win32' ? 'python' : 'python3';
      const hasUvicornDep = fs.existsSync(reqTxtPath) && /uvicorn/i.test(fs.readFileSync(reqTxtPath, 'utf8'));
      const uvicornCheck = hasUvicornDep ? spawnSync(spawnCmd, ['-c', 'import uvicorn'], { encoding: 'utf8', shell: false }) : { status: 1 };
      const mainText = fs.readFileSync(path.join(workDir, pythonEntry), 'utf8');
      if (uvicornCheck.status === 0 && /FastAPI\s*\(/.test(mainText)) {
        const moduleTarget = pythonEntry.replace(/\.py$/, '').replace(/\//g, '.') + ':app';
        spawnArgs = ['-m', 'uvicorn', moduleTarget, '--host', '127.0.0.1', '--port', String(port)];
      } else {
        spawnArgs = [pythonEntry];
      }
    }

    const child = spawn(spawnCmd, spawnArgs, {
      cwd: workDir,
      env: cleanEnv,
      detached: process.platform !== 'win32',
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
        killProcessTree(child);
      }
    }

    return {
      staticOnly: false,
      anyPassed,
      endpoints,
      pid: child.pid,
      processExitedEarly,
      errorReason: anyPassed ? null : `Local process sandbox failed HTTP health probes on port ${port}${stderrOutput ? `: ${stderrOutput.slice(0, 300)}` : ''}`
    };
  }

  async _smokeTestLocalProcess({ deploymentId, target, port, healthPaths, sourceTreeHash, previousHealthy, keepRunning, autoRollback = true, allowSchemaIncompatibleRollback = false, schemaDowngradeVerified = false }) {
    const runRes = await this._runLocalSmokeInDir(this.projectDir, { port, healthPaths, keepRunning });

    if (runRes.staticOnly) {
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

    if (runRes.anyPassed) {
      this.rollbackManager.saveHealthySnapshot(deploymentId, { sourceTreeHash });
    }

    let rollbackVerification = null;
    if (!runRes.anyPassed && previousHealthy && autoRollback) {
      rollbackVerification = await this.rollbackToPreviousHealthy({
        target,
        healthPaths,
        allowSchemaIncompatibleRollback,
        schemaDowngradeVerified
      });
    }

    const depStatus = runRes.anyPassed
      ? 'HEALTHY'
      : (rollbackVerification && rollbackVerification.blockedBySchemaIncompatibility
        ? 'BLOCKED'
        : (rollbackVerification && rollbackVerification.restored ? 'ROLLED_BACK' : 'FAILED'));

    const record = {
      deployment_id: deploymentId,
      target,
      mode: 'local-process-sandbox',
      status: depStatus,
      source_tree_hash: sourceTreeHash,
      image_digest: null,
      container_id: runRes.pid ? `pid-${runRes.pid}` : null,
      url: runRes.pid ? `http://127.0.0.1:${port}` : null,
      health_check: { passed: runRes.anyPassed, endpoints: runRes.endpoints, earlyExit: runRes.processExitedEarly },
      rollback_version: previousHealthy ? previousHealthy.deployment_id : null,
      rollback_verification: rollbackVerification,
      timestamp: new Date().toISOString()
    };

    this.rollbackManager.recordDeployment(record);

    return {
      success: runRes.anyPassed,
      stage: 'SMOKE_TESTING',
      reason: runRes.anyPassed ? null : runRes.errorReason,
      rollbackVerification,
      record
    };
  }
}

module.exports = {
  DeploymentManager
};
