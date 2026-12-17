/**
 * Trusted local deployment fixtures and inspection of legacy deployment records.
 * Production image qualification and rollout are handled by ProductionRelease.
 */

const fs = require('fs');
const path = require('path');
const net = require('net');
const { spawn, spawnSync } = require('child_process');
const { executeInSandbox, sanitizeEnvironment, killProcessTree } = require('../../cli/execution-sandbox');
const { computeSourceTreeHash } = require('../../cli/evidence-registry');
const { HealthChecker } = require('./health-checker');
const { RollbackManager } = require('./rollback-manager');

const SUPPORTED_DEPLOYMENT_TARGETS = new Set(['none', 'local', 'docker', 'staging', 'production']);

class DeploymentManager {
  constructor(projectDir = process.cwd(), options = {}) {
    this.projectDir = path.resolve(projectDir);
    this.localOnly = Boolean(options.localOnly);
    this.rollbackManager = options.rollbackManager || new RollbackManager(this.projectDir, options);
  }

  static validateTargetCapability(target = 'staging') {
    const normalized = String(target || 'staging').toLowerCase();
    if (!SUPPORTED_DEPLOYMENT_TARGETS.has(normalized)) {
      return {
        valid: false,
        target: normalized,
        reason: `Unsupported deployment target "${target}". Supported targets: ${Array.from(SUPPORTED_DEPLOYMENT_TARGETS).join(', ')}.`
      };
    }
    return { valid: true, target: normalized };
  }

  static isPidAlive(pid) {
    const num = Number(pid);
    if (!Number.isSafeInteger(num) || num <= 0) return false;
    try {
      process.kill(num, 0);
      return true;
    } catch (err) {
      return err && err.code === 'EPERM';
    }
  }

  static processIdentity(pid) {
    if (!DeploymentManager.isPidAlive(pid)) return null;
    pid = Number(pid);
    if (process.platform === 'linux') {
      try {
        const raw = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
        const fields = raw.slice(raw.lastIndexOf(')') + 2).split(' ');
        return fields[0] === 'Z' ? null : fields[19];
      } catch (error) {
        if (error.code === 'ENOENT') return null;
        throw error;
      }
    }
    return DeploymentManager.queryProcessIdentity(pid);
  }

  static queryProcessIdentity(pid, platform = process.platform, invoke = spawnSync) {
    if (!Number.isSafeInteger(Number(pid)) || Number(pid) <= 0) return null;
    // Observed PowerShell cold starts can exceed twelve seconds on Windows.
    // Keep two bounded identity observations; an unreadable identity still fails
    // closed. Other platforms retain their existing observation deadline.
    const command = platform === 'win32'
      ? ['powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command',
        `$ErrorActionPreference = 'Stop'; $p = [System.Diagnostics.Process]::GetProcessById(${Number(pid)}); [Console]::Out.Write($p.StartTime.ToUniversalTime().Ticks.ToString([Globalization.CultureInfo]::InvariantCulture))`]]
      : ['ps', ['-p', String(pid), '-o', 'lstart=']];
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = invoke(command[0], command[1], {
        encoding: 'utf8', timeout: platform === 'win32' ? 30000 : 12000,
        maxBuffer: 8192, windowsHide: true, shell: false
      });
      const identity = result.stdout?.trim();
      const valid = platform === 'win32' ? /^\d{15,20}$/.test(identity || '') : Boolean(identity);
      if (!result.error && result.status === 0 && valid) return identity;
      if (!DeploymentManager.isPidAlive(pid)) return null;
      const transient = !identity || ['ETIMEDOUT', 'EAGAIN'].includes(result.error?.code);
      if (attempt === 0 && transient) continue;
      const detail = result.error?.code || `exit ${result.status ?? 'unknown'}`;
      const error = new Error(`Cannot read the live process identity (${detail}). Tracking was retained.`);
      error.code = 'ASEF_PROCESS_IDENTITY_UNAVAILABLE';
      throw error;
    }
  }

  static async stopOwnedProcess(entry) {
    const current = DeploymentManager.processIdentity(entry.pid);
    if (!current) return;
    if (!current || current !== entry.processIdentity) throw new Error('Cannot verify the recorded process identity. Tracking was retained.');
    if (process.platform === 'win32') {
      const result = spawnSync('taskkill.exe', ['/PID', String(entry.pid), '/T', '/F'], {
        timeout: 7000, windowsHide: true, encoding: 'utf8', shell: false
      });
      // taskkill can return before the final process handle has disappeared.
      for (let n = 0; n < 20; n++) {
        if (!DeploymentManager.isPidAlive(entry.pid)) return;
        await new Promise(resolve => setTimeout(resolve, 75));
      }
      if (DeploymentManager.processIdentity(entry.pid) !== current) return;
      if (result.error || result.status !== 0) {
        throw new Error('Process tree termination failed. Tracking was retained.');
      }
    } else {
      for (const signal of ['SIGTERM', 'SIGKILL']) {
        if (DeploymentManager.processIdentity(entry.pid) !== current) return;
        try {
          process.kill(-entry.pid, signal);
        } catch (error) {
          if (error.code !== 'ESRCH') throw error;
        }
        for (let n = 0; n < 10; n++) {
          if (DeploymentManager.processIdentity(entry.pid) !== current) return;
          await new Promise(resolve => setTimeout(resolve, 75));
        }
      }
    }
    if (DeploymentManager.processIdentity(entry.pid) === current) {
      throw new Error('Process termination could not be confirmed. Tracking was retained.');
    }
  }

  _activeStatePath() {
    return path.join(this.projectDir, '.asef', 'active-deployment.json');
  }

  _readActiveState() {
    const statePath = this._activeStatePath();
    if (!fs.existsSync(statePath)) return {};
    try {
      return JSON.parse(fs.readFileSync(statePath, 'utf8')) || {};
    } catch (e) {
      return {};
    }
  }

  _writeActiveState(state) {
    this.rollbackManager.adapter.writeJsonAtomic(this._activeStatePath(), state);
  }

  _setActiveDeployment(target, entry) {
    this.rollbackManager.adapter.withLock(() => {
      const state = this._readActiveState();
      if (entry) {
        state[target] = entry;
      } else {
        delete state[target];
      }
      this._writeActiveState(state);
    });
  }

  async inspectActiveDeployment(target = 'staging') {
    const state = this._readActiveState();
    const entry = state[target];
    if (!entry) return null;

    let alive = false;
    if (entry.containerName && !this.localOnly) {
      alive = await this._isContainerRunning(entry.containerName);
    } else if (entry.pid) {
      const identity = DeploymentManager.processIdentity(entry.pid);
      if (identity && !entry.processIdentity) {
        throw new Error('The live deployment lacks a recorded process identity. Tracking was retained.');
      }
      alive = Boolean(identity && identity === entry.processIdentity);
    }

    if (!alive) {
      this._setActiveDeployment(target, null);
      return null;
    }
    return { ...entry, active: true };
  }

  async stopPersistentDeployment(target = null) {
    const state = this._readActiveState();
    const targetsToStop = target ? (state[target] ? [target] : []) : Object.keys(state);
    const stopped = [];

    for (const t of targetsToStop) {
      const entry = state[t];
      if (!entry) continue;
      if (entry.containerName) {
        await this.rollbackManager.teardownContainer(entry.containerName);
        if (await this._isContainerRunning(entry.containerName)) throw new Error('Container termination could not be confirmed.');
      }
      if (entry.pid) await DeploymentManager.stopOwnedProcess(entry);
      this._setActiveDeployment(t, null);
      stopped.push({ target: t, deploymentId: entry.deploymentId, url: entry.url });
    }
    return { stopped };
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
  /**
   * Runs native deployment only in an explicitly trusted local fixture.
   */
  async deployAndVerify({
    projectId = 'asef-app',
    target = 'staging',
    port = 0,
    healthPaths = ['/healthz', '/readyz', '/api/healthz', '/api/readyz'],
    keepRunning = false,
    persistent = false,
    dryRun = false,
    autoRollback = true,
    allowSchemaIncompatibleRollback = false,
    schemaDowngradeVerified = false,
    expectedService = null,
    releaseVersion = null,
    requiredFeatures = [],
    businessProbe = null,
    requireReady = true,
    artifactDigest = null
  } = {}) {
    requiredFeatures = HealthChecker.validateFeatures(requiredFeatures);
    if (requiredFeatures.length && (dryRun || target === 'none')) {
      return { success: false, stage: 'PACKAGING', reason: 'Required features need a running service probe.' };
    }
    const targetCheck = DeploymentManager.validateTargetCapability(target);
    if (!targetCheck.valid) {
      return { success: false, stage: 'PACKAGING', reason: targetCheck.reason };
    }

    if (!dryRun && target !== 'none' && (target === 'production' || !this.localOnly)) {
      return { success: false, stage: 'PACKAGING', reason: 'The legacy deployment manager is limited to explicitly trusted fixtures.' };
    }
    const sourceTreeHash = computeSourceTreeHash(this.projectDir);
    const previousHealthy = this.rollbackManager.getLastHealthyDeployment({ target, projectId });
    const deploymentId = `DEP-${Date.now()}`;
    const shouldKeepRunning = Boolean(keepRunning || persistent);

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
        project_id: projectId,
        target,
        mode: 'dry-run',
        status: 'DEPLOYED',
        persistent: false,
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

    // Reserve stable endpoint port per target when promoting persistently
    const priorActive = persistent ? await this.inspectActiveDeployment(target) : null;
    const allocatedPort = port || (priorActive && priorActive.port ? priorActive.port : await DeploymentManager.findFreePort());
    if (priorActive) {
      await this.stopPersistentDeployment(target);
    }

    return this._smokeTestLocalProcess({
      deploymentId,
      projectId,
      target,
      port: allocatedPort,
      healthPaths,
      sourceTreeHash,
      artifactDigest,
      previousHealthy,
      keepRunning: shouldKeepRunning,
      persistent: Boolean(persistent),
      autoRollback,
      allowSchemaIncompatibleRollback,
      schemaDowngradeVerified,
      expectedService,
      releaseVersion,
      requiredFeatures,
      businessProbe,
      requireReady
    });
  }

  async _isContainerRunning(containerName) {
    const res = await executeInSandbox(`docker inspect -f "{{.State.Running}}" ${containerName}`, {
      projectDir: this.projectDir,
      timeoutMs: 3000
    });
    return res.passed && String(res.stdout).trim() === 'true';
  }

  async rollbackToPreviousHealthy({
    projectId,
    target = 'staging',
    port = 0,
    healthPaths = ['/healthz', '/readyz', '/api/healthz', '/api/readyz'],
    keepRunning = false,
    persistent = false,
    allowSchemaIncompatibleRollback = false,
    schemaDowngradeVerified = false,
    expectedService = null,
    requiredFeatures = [],
    businessProbe = null,
    requireReady = true
  } = {}) {
    if (!this.localOnly || target === 'production') {
      return { attempted: false, restored: false, reason: 'The legacy rollback manager is limited to trusted fixtures.' };
    }
    requiredFeatures = HealthChecker.validateFeatures(requiredFeatures);
    const prev = this.rollbackManager.getLastHealthyDeployment({ target, projectId });
    if (!prev) {
      return {
        attempted: false,
        restored: false,
        healthPassed: false,
        reason: 'No prior HEALTHY deployment found to roll back to.'
      };
    }

    const shouldKeepRunning = Boolean(keepRunning || persistent);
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
    const restoredUrl = `http://127.0.0.1:${freePort}`;
    const workspaceRestored = this.rollbackManager.restoreHealthySnapshot(prev.deployment_id);
    const smokeDir = workspaceRestored && persistent ? this.projectDir : snapshotDir;
    const smoke = await this._runLocalSmokeInDir(smokeDir, {
      target,
      port: freePort,
      healthPaths,
      keepRunning: shouldKeepRunning,
      persistent: Boolean(persistent),
      expectedService,
      requiredFeatures,
      businessProbe,
      requireReady
    });
    if (smoke.anyPassed && persistent) {
      this._setActiveDeployment(target, {
        deploymentId: prev.deployment_id,
        target,
        mode: 'local-process-sandbox',
        url: restoredUrl,
        port: freePort,
        pid: smoke.pid,
        processIdentity: smoke.processIdentity,
        containerName: null,
        sourceTreeHash: prev.source_tree_hash,
        startedAt: new Date().toISOString()
      });
    }
    return {
      attempted: true,
      restored: smoke.anyPassed,
      restoredDeploymentId: prev.deployment_id,
      restoredUrl: smoke.anyPassed ? restoredUrl : null,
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

  async _runLocalSmokeInDir(workDir, {
    target = 'staging',
    port,
    healthPaths = ['/healthz', '/readyz', '/api/healthz', '/api/readyz'],
    keepRunning = false,
    persistent = false,
    expectedService = null,
    releaseVersion = null,
    requiredFeatures = [],
    businessProbe = null,
    requireReady = true
  }) {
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
      if (requiredFeatures.length) {
        return { staticOnly: false, anyPassed: false, endpoints: [], pid: null,
          processExitedEarly: false, errorReason: 'Static output cannot demonstrate required features.' };
      }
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

    let logFd = null;
    let logPath = null;
    let child;
    let stderrOutput = '';
    if (persistent) {
      const logDir = path.join(this.projectDir, '.asef', 'logs');
      fs.mkdirSync(logDir, { recursive: true });
      logPath = path.join(logDir, `deploy-${target}-${port}.log`);
      logFd = fs.openSync(logPath, 'a');
      child = spawn(spawnCmd, spawnArgs, {
        cwd: workDir,
        env: cleanEnv,
        detached: true,
        shell: false,
        stdio: ['ignore', logFd, logFd],
        windowsHide: true
      });
    } else {
      child = spawn(spawnCmd, spawnArgs, {
        cwd: workDir,
        env: cleanEnv,
        detached: process.platform !== 'win32',
        shell: false,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true
      });
      child.stderr.on('data', d => { stderrOutput += d.toString(); });
    }

    let anyPassed = false;
    let processExitedEarly = false;
    let endpoints = [];
    let probeReason = null;
    let processIdentity = null;
    let terminating = false;
    child.on('exit', () => { if (!terminating) processExitedEarly = true; });
    child.on('error', error => {
      processExitedEarly = true;
      probeReason = `Process startup failed: ${error.message}`;
    });

    try {
      await new Promise(r => setTimeout(r, 250));
      if (!processExitedEarly) {
        const livenessPaths = (healthPaths || []).filter(p => !/ready/i.test(p));
        const readinessPaths = (healthPaths || []).filter(p => /ready/i.test(p));
        const mandatory = await HealthChecker.verifyMandatoryProbes(`http://127.0.0.1:${port}`, {
          livenessPaths: livenessPaths.length > 0 ? livenessPaths : ['/healthz', '/api/healthz'],
          readinessPaths: readinessPaths.length > 0 ? readinessPaths : ['/readyz', '/api/readyz'],
          requireReady,
          expectedService,
          expectedVersion: releaseVersion,
          requiredFeatures,
          businessProbe,
          timeoutMs: 4000
        });
        endpoints = mandatory.endpoints;
        anyPassed = mandatory.passed && !processExitedEarly;
        probeReason = mandatory.reason;
        if (anyPassed && persistent) {
          try {
            processIdentity = DeploymentManager.processIdentity(child.pid);
            if (!processIdentity) throw new Error('The persistent process exited before identity confirmation.');
          } catch (error) {
            anyPassed = false;
            probeReason = error.message;
          }
        }
      }
    } finally {
      if (logFd !== null) {
        try { fs.closeSync(logFd); } catch (e) { /* ignore */ }
      }
      if (!anyPassed || (!keepRunning && !persistent)) {
        // Hold the controller until the owned child exits. In particular, the
        // sandbox's delayed SIGKILL must not disappear when the CLI exits.
        if (child.pid && child.exitCode === null && child.signalCode === null) {
          terminating = true;
          await new Promise((resolve, reject) => {
            const onExit = () => { clearTimeout(timer); resolve(); };
            const timer = setTimeout(() => {
              child.removeListener('exit', onExit);
              reject(new Error('Local fixture termination could not be confirmed.'));
            }, 3000);
            child.once('exit', onExit);
            killProcessTree(child);
          });
        }
      } else if (persistent) {
        child.unref();
      }
      if (!anyPassed && logPath && fs.existsSync(logPath)) {
        stderrOutput = fs.readFileSync(logPath, 'utf8').slice(-400);
      }
    }

    return {
      staticOnly: false,
      anyPassed,
      endpoints,
      pid: child.pid,
      processIdentity,
      processExitedEarly,
      errorReason: anyPassed ? null : `Local process sandbox failed mandatory HTTP health probes on port ${port}: ${probeReason || (stderrOutput ? stderrOutput.slice(0, 300) : 'process exited early')}`
    };
  }

  async _smokeTestLocalProcess({
    deploymentId,
    projectId,
    target,
    port,
    healthPaths,
    sourceTreeHash,
    artifactDigest = null,
    previousHealthy,
    keepRunning,
    persistent = false,
    autoRollback = true,
    allowSchemaIncompatibleRollback = false,
    schemaDowngradeVerified = false,
    expectedService = null,
    releaseVersion = null,
    requiredFeatures = [],
    businessProbe = null,
    requireReady = true
  }) {
    const runRes = await this._runLocalSmokeInDir(this.projectDir, {
      target,
      port,
      healthPaths,
      keepRunning,
      persistent,
      expectedService,
      releaseVersion,
      requiredFeatures,
      businessProbe,
      requireReady
    });

    if (runRes.staticOnly) {
      const record = {
        deployment_id: deploymentId,
        project_id: projectId,
        target,
        mode: 'local-process-sandbox',
        status: 'DEPLOYED',
        persistent: false,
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

    const endpointUrl = `http://127.0.0.1:${port}`;
    if (runRes.anyPassed) {
      this.rollbackManager.saveHealthySnapshot(deploymentId, { sourceTreeHash });
      if (persistent) {
        this._setActiveDeployment(target, {
          deploymentId,
          target,
          mode: 'local-process-sandbox',
          url: endpointUrl,
          port,
          pid: runRes.pid,
          processIdentity: runRes.processIdentity,
          containerName: null,
          sourceTreeHash,
          artifactDigest: artifactDigest || sourceTreeHash,
          version: releaseVersion || null,
          startedAt: new Date().toISOString()
        });
      }
    }

    let rollbackVerification = null;
    if (!runRes.anyPassed && previousHealthy && autoRollback) {
      rollbackVerification = await this.rollbackToPreviousHealthy({
        projectId,
        target,
        port,
        healthPaths,
        keepRunning,
        persistent,
        allowSchemaIncompatibleRollback,
        schemaDowngradeVerified,
        expectedService,
        requiredFeatures,
        businessProbe,
        requireReady
      });
    }

    const depStatus = runRes.anyPassed
      ? 'HEALTHY'
      : (rollbackVerification && rollbackVerification.blockedBySchemaIncompatibility
        ? 'BLOCKED'
        : (rollbackVerification && rollbackVerification.restored ? 'ROLLED_BACK' : 'FAILED'));

    const record = {
      deployment_id: deploymentId,
      project_id: projectId,
      target,
      mode: 'local-process-sandbox',
      status: depStatus,
      persistent: Boolean(persistent && (runRes.anyPassed || rollbackVerification?.restored)),
      source_tree_hash: sourceTreeHash,
      image_digest: null,
      container_id: runRes.pid ? `pid-${runRes.pid}` : null,
      url: runRes.pid ? endpointUrl : (rollbackVerification?.restoredUrl || null),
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
  DeploymentManager,
  SUPPORTED_DEPLOYMENT_TARGETS
};
