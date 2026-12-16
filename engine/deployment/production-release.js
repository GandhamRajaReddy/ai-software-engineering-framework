const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { execFile, spawn } = require('node:child_process');
const { once } = require('node:events');
const { AsyncLocalStorage } = require('node:async_hooks');
const { promisify } = require('node:util');
const { setTimeout: wait } = require('node:timers/promises');
const { scanContent } = require('../../cli/skillspector-scanner');
const { validatePathContainment } = require('../../cli/artifact-integrity-manager');
const {
  authenticateEnvelope, verifyEnvelope, canonicalJson, computeSourceTreeHash, getBuildInputManifest
} = require('../../cli/evidence-registry');
const { ApprovalManager } = require('../governance/approval-manager');
const {
  validateOperators, createApprovalRequest, signOperatorApproval, verifyOperatorApproval
} = require('../governance/operator-identity');
const { atomicWriteFileSync, appendLineDurableSync } = require('../persistence/persistence-adapter');
const { HealthChecker, requestOnce } = require('./health-checker');
const { assertProductionCapabilities, PROFILE_PATH, CAPABILITY_SCHEMA_PATH,
  PROFILE_DIGEST, CAPABILITY_SCHEMA_DIGEST } = require('../planning/production-capability-admission');

const runFile = promisify(execFile);
const DIGEST = /^sha256:[a-f0-9]{64}$/;
const IMAGE = /^[a-z0-9][a-z0-9./:_-]*@sha256:[a-f0-9]{64}$/;
const PROFILE = 'node-http-single-host-v1';
const OPERATION = 'DEPLOY_PRODUCTION';
const MAX_ACCEPTANCE_AGE_MS = 60 * 60 * 1000;

const containerLimits = [
  '--init', '--read-only', '--cap-drop=ALL', '--security-opt=no-new-privileges',
  '--user=65534:65534', '--pids-limit=128', '--memory=256m', '--cpus=1',
  '--tmpfs=/tmp:rw,noexec,nosuid,nodev,size=32m',
  ...['HTTP_PROXY', 'HTTPS_PROXY', 'FTP_PROXY', 'ALL_PROXY', 'NO_PROXY'].flatMap(
    variable => ['--env', variable + '=', '--env', variable.toLowerCase() + '=']
  )
];

function digest(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function overlaps(a, b) {
  return a === b || a.startsWith(b + path.sep) || b.startsWith(a + path.sep);
}

function readSecret(root, file) {
  const target = path.join(root, file);
  const stat = fs.lstatSync(target);
  if (!stat.isFile() || stat.uid !== process.getuid() || (stat.mode & 0o077)) {
    throw new Error(`Controller key ${file} must be a private regular file.`);
  }
  const key = fs.readFileSync(target, 'utf8').trim();
  if (!/^[a-f0-9]{64,}$/i.test(key)) throw new Error(`Controller key ${file} must contain at least 32 random bytes in hex.`);
  return key;
}

function validateContract(contract, projectDir) {
  if (contract.profile !== PROFILE || fs.realpathSync(contract.workspace) !== projectDir ||
      !/^[\w-]{1,80}$/.test(contract.projectId) || !/^[\w-]{1,80}$/.test(contract.environment) ||
      !Number.isInteger(contract.port) || contract.port < 1024 || contract.port > 65535 ||
      !IMAGE.test(contract.baseImage || '')) {
    throw new Error('Invalid production profile, workspace, environment, port, or pinned runtime image.');
  }
  const files = contract.files;
  if (!Array.isArray(files) || !files.includes('server.js') || files.length > 128 ||
      new Set(files).size !== files.length || files.some(file =>
        typeof file !== 'string' || !/^(?:[\w-]+\/)*[\w-][\w.-]*\.(?:js|cjs|mjs|json|txt|html|css)$/.test(file) ||
        /(?:^|\/)(?:node_modules|tests)(?:\/|$)|(?:secret|credential|password)/i.test(file))) {
    throw new Error('The profile requires a source file allowlist containing server.js.');
  }

  const requirements = contract.requirements;
  if (!Array.isArray(requirements) || !requirements.length ||
      requirements.some(requirement => !/^REQ-\d{3}$/.test(requirement?.id || '') ||
        typeof requirement.description !== 'string' || !requirement.description.trim())) {
    throw new Error('The operator contract must define mandatory requirement IDs and their meaning.');
  }
  const ids = new Set(requirements.map(requirement => requirement.id));
  if (ids.size !== requirements.length) throw new Error('Duplicate requirement IDs in the operator contract.');

  const cases = contract.cases;
  if (!Array.isArray(cases) || !cases.length || cases.length > 40 ||
      cases.some(item => !/^AC-[\w-]{1,60}$/.test(item?.id || '') || !ids.has(item.requirementId) ||
        !/^\/(?!\/)[\w/?=&%.-]*$/.test(item.path || '') ||
        !['GET', 'POST'].includes(item.method) || !Number.isInteger(item.status) ||
        item.status < 200 || item.status > 499 || typeof item.expectedBody !== 'string') ||
      new Set(cases.map(item => item.id)).size !== cases.length ||
      requirements.some(requirement => !cases.some(item => item.requirementId === requirement.id))) {
    throw new Error('Every mandatory requirement needs an explicit HTTP acceptance case with an exact expected status and body.');
  }
  if (!cases.some(item => item.path !== '/healthz' && item.path !== '/readyz')) {
    throw new Error('At least one acceptance case must exercise business or security behavior.');
  }
  const requiredHealth = [['/healthz', 'status', 'ok'], ['/readyz', 'ready', true]];
  for (const [endpoint, key, value] of requiredHealth) {
    const valid = cases.some(item => {
      if (item.path !== endpoint || item.method !== 'GET' || item.status !== 200) return false;
      try {
        return JSON.parse(item.expectedBody)?.[key] === value;
      } catch {
        return false;
      }
    });
    if (!valid) throw new Error(`The production contract needs a passing ${endpoint} case.`);
  }
  validateOperators(contract.operators);
}

class ProductionRelease {
  constructor(projectDir, root = process.env.ASEF_RELEASE_DIR) {
    if (process.platform !== 'linux' || !root || !path.isAbsolute(root)) {
      throw new Error('Production requires Linux Docker and an absolute ASEF_RELEASE_DIR.');
    }
    this.projectDir = fs.realpathSync(projectDir);
    this.root = fs.realpathSync(root);
    const stat = fs.statSync(this.root);
    if (overlaps(this.projectDir, this.root) || stat.uid !== process.getuid() || (stat.mode & 0o077)) {
      throw new Error('ASEF_RELEASE_DIR must be private to the controller and outside the workspace.');
    }
    this.contract = JSON.parse(fs.readFileSync(path.join(this.root, 'contract.json'), 'utf8'));
    validateContract(this.contract, this.projectDir);
    this.capabilityAdmission = assertProductionCapabilities({ contract: this.contract });
    this.contractDigest = digest(canonicalJson(this.contract));
    this.policyDigest = digest([__filename, require.resolve('./release-gateway'),
      require.resolve('./health-checker'), require.resolve('../governance/operator-identity'), require.resolve('../../cli/skillspector-scanner'),
      require.resolve('../../cli/evidence-registry'), require.resolve('../planning/production-capability-admission'),
      PROFILE_PATH, CAPABILITY_SCHEMA_PATH].map(file => digest(fs.readFileSync(file))).join(':'));
    this.configDigest = digest(canonicalJson({
      profile: PROFILE, projectId: this.contract.projectId, workspace: this.projectDir,
      environment: this.contract.environment, runtime: this.contract.baseImage, port: this.contract.port
    }));
    this.approvalKey = readSecret(this.root, 'approval.key');
    this.evidenceKey = readSecret(this.root, 'evidence.key');
    if (this.evidenceKey === this.approvalKey) throw new Error('Use distinct evidence and approval keys.');
    this.stateFile = path.join(this.root, 'releases.json');
    this.router = path.join(this.root, 'router');
    this.gateway = 'asef-gateway-' + digest(this.root).slice(0, 20);
    this.url = `http://127.0.0.1:${this.contract.port}`;
    this.approvals = new ApprovalManager(this.root, {
      projectId: this.contract.projectId, approvalSecret: this.approvalKey, requireAuthToken: true
    });
  }

  async docker(args, timeout = 30000, signal) {
    this.assertLockOwned();
    const signals = [signal, this.lockScope?.getStore()?.signal].filter(Boolean);
    const { stdout } = await runFile('docker', args, {
      timeout, signal: signals.length ? AbortSignal.any(signals) : undefined, maxBuffer: 1024 * 1024
    });
    this.assertLockOwned();
    return stdout.trim();
  }

  readState() {
    if (!fs.existsSync(this.stateFile)) return { active: null, previous: null, pending: null, promotion: null, cleanup: [] };
    const state = JSON.parse(fs.readFileSync(this.stateFile, 'utf8'));
    if (!verifyEnvelope(state, this.evidenceKey) || state.stateVersion !== 1 ||
        state.projectId !== this.contract.projectId || state.environment !== this.contract.environment ||
        state.configDigest !== this.configDigest || !Array.isArray(state.cleanup) ||
        (state.runtimeRecoveries !== undefined && !Array.isArray(state.runtimeRecoveries))) {
      throw new Error('Release state authentication failed. Legacy controllers must be decommissioned with their original version before migration.');
    }
    return state;
  }

  saveState(state) {
    this.assertLockOwned();
    const record = this.envelope({ ...state, stateVersion: 1, cleanup: state.cleanup || [],
      projectId: this.contract.projectId, environment: this.contract.environment, configDigest: this.configDigest });
    atomicWriteFileSync(this.stateFile, JSON.stringify(record, null, 2));
  }

  envelope(fields) {
    const record = { authorityVersion: 2, ...fields };
    record.authorityHmac = authenticateEnvelope(record, this.evidenceKey);
    return record;
  }

  audit(type, fields = {}) {
    this.assertLockOwned();
    appendLineDurableSync(path.join(this.root, 'release-events.jsonl'), JSON.stringify(this.envelope({
      type, projectId: this.contract.projectId, environment: this.contract.environment,
      contractDigest: this.contractDigest, timestamp: new Date().toISOString(), ...fields
    })));
  }

  assertLockOwned() {
    this.lockScope?.getStore()?.assertOwned();
  }

  _spawnLockBroker() {
    // Keep the lock on the watched PID. Forked descendants could outlive a killed broker.
    return spawn('flock', ['--no-fork', '-n', '-E', '75', path.join(this.root, 'release.lock'),
      'sh', '-c', 'printf "locked\n"; exec cat >/dev/null'], { stdio: ['pipe', 'pipe', 'ignore'] });
  }

  async locked(fn) {
    // Losing the broker aborts I/O and fences subsequent effects in this async
    // operation. Await the callback's exit; never leave it running behind a race.
    const broker = this._spawnLockBroker();
    const ended = once(broker, 'exit');
    ended.catch(() => {});
    const controller = new AbortController();
    const lost = Object.assign(new Error('Production lock ownership was lost; run recover under a new owner.'), {
      code: 'RELEASE_LOCK_LOST'
    });
    let closing = false;
    const lose = () => { if (!closing) controller.abort(lost); };
    broker.on('exit', lose);
    broker.on('error', lose);
    broker.stdin.on('error', lose);
    const lease = { signal: controller.signal, assertOwned() {
      if (closing) throw lost;
      if (broker.exitCode !== null || broker.signalCode !== null || broker.stdin.destroyed) lose();
      controller.signal.throwIfAborted();
    } };
    this.lockScope ||= new AsyncLocalStorage();
    try {
      const acquired = await Promise.race([
        once(broker.stdout, 'data').then(([chunk]) => chunk.toString().startsWith('locked')),
        ended.then(() => false)
      ]);
      if (!acquired) throw new Error('Production lock is unavailable. Check for another release operation and verify flock is installed.');
      return await this.lockScope.run(lease, async () => {
        lease.assertOwned();
        const result = await fn({ signal: lease.signal });
        lease.assertOwned();
        return result;
      });
    } finally {
      closing = true;
      controller.abort(lost);
      broker.stdin.end();
      await ended.catch(() => {});
    }
  }

  async inspect(name) {
    try {
      return JSON.parse(await this.docker(['container', 'inspect', '--format', '{{json .}}', name]));
    } catch (error) {
      if (/no such (?:object|container)/i.test(error.stderr || '')) return null;
      throw error;
    }
  }

  checkApprovalIdentity(actor, role) {
    const operators = validateOperators(this.contract.operators);
    if (!Object.hasOwn(operators, actor) || operators[actor].role !== role) {
      throw new Error('The operator or role is absent from the production contract.');
    }
  }

  approvalRequest(id) {
    const pending = this.approvals.listPending().find(item => item.id === id && item.operation === OPERATION);
    return createApprovalRequest(pending, {
      contractDigest: this.contractDigest, environment: this.contract.environment,
      operators: this.contract.operators, workspace: this.projectDir, controllerRoot: this.root
    });
  }

  issueToken(id, actor, privateKeyPath) {
    return signOperatorApproval(this.approvalRequest(id), actor, privateKeyPath);
  }

  attestationFile(id, jti) {
    if (!/^APR-[\w-]{1,120}$/.test(id) || !/^[a-f0-9-]{36}$/.test(jti)) throw new Error('Invalid approval evidence identity.');
    return path.join(this.root, 'operator-approvals', `${id}-${jti}.json`);
  }

  approve(id, actor, token) {
    const request = this.approvalRequest(id);
    const claims = verifyOperatorApproval(token, request, this.contract.operators);
    if (claims.sub !== actor) throw new Error('The signing operator does not match the supplied approver.');
    this.checkApprovalIdentity(actor, claims.role);
    const attestation = this.envelope({ type: 'OPERATOR_APPROVAL', request, token, validatedAtMs: Date.now() });
    fs.mkdirSync(path.join(this.root, 'operator-approvals'), { recursive: true, mode: 0o700 });
    atomicWriteFileSync(this.attestationFile(id, claims.jti), JSON.stringify(attestation, null, 2));
    // The HMAC is an internal persistence receipt, never an operator credential.
    const receipt = ApprovalManager.signApprovalToken(this.approvalKey, id, actor, true, {
      projectId: request.projectId, operation: request.operation, scopeKey: request.scopeKey,
      role: claims.role, jti: claims.jti, ttlMs: claims.exp - Date.now()
    });
    return this.approvals.resolveApproval(id, true, actor, '', { token: receipt });
  }

  verifyAttestation(attestation, candidate, approvalId, now = Date.now()) {
    if (!verifyEnvelope(attestation, this.evidenceKey) || attestation.type !== 'OPERATOR_APPROVAL') {
      throw new Error('Independent operator approval evidence is missing or invalid.');
    }
    const { request } = attestation;
    if (request.approvalId !== approvalId || request.projectId !== this.contract.projectId ||
        request.environment !== this.contract.environment || request.workspace !== this.projectDir ||
        request.controllerRoot !== this.root || request.artifactDigest !== candidate.artifactDigest ||
        request.contractDigest !== candidate.contractDigest || request.acceptanceHmac !== candidate.authorityHmac) {
      throw new Error('Operator approval evidence does not match the qualified artifact and environment.');
    }
    return verifyOperatorApproval(attestation.token, request, this.contract.operators, { now });
  }

  operatorAttestation(grant, candidate) {
    const filename = this.attestationFile(grant.id, grant.tokenJti);
    if (!fs.existsSync(filename)) throw new Error('Independent operator approval evidence is required.');
    const attestation = JSON.parse(fs.readFileSync(filename, 'utf8'));
    const claims = this.verifyAttestation(attestation, candidate, grant.id);
    if (claims.sub !== grant.approver || claims.role !== grant.approverRole || claims.jti !== grant.tokenJti) {
      throw new Error('Approval receipt does not match the independently signed operator decision.');
    }
    return attestation;
  }

  validateRelease(release) {
    if (!verifyEnvelope(release, this.evidenceKey) || release.type !== 'DEPLOYMENT_CHECK' ||
        release.target !== 'production' || release.configDigest !== this.configDigest || release.url !== this.url ||
        release.projectId !== this.contract.projectId || release.environment !== this.contract.environment ||
        !verifyEnvelope(release.acceptance, this.evidenceKey) ||
        release.acceptance.artifactDigest !== release.artifactDigest ||
        release.acceptance.contractDigest !== release.contractDigest ||
        !/^[a-f0-9]{64}$/.test(release.acceptance.capabilityDeclarationDigest || '') ||
        release.acceptance.productionProfileDigest !== PROFILE_DIGEST ||
        release.acceptance.capabilitySchemaDigest !== CAPABILITY_SCHEMA_DIGEST ||
        !Number.isSafeInteger(release.approvalVerifiedAtMs)) {
      throw new Error('Release authority or runtime configuration is invalid for this production environment.');
    }
    this.verifyAttestation(release.operatorApproval, release.acceptance, release.approvalId, release.approvalVerifiedAtMs);
    return release;
  }

  verifyRequirementSet() {
    const filename = ['01_requirements_spec.md', '01_requirements.md']
      .find(file => fs.existsSync(path.join(this.projectDir, file)));
    const body = filename && fs.readFileSync(validatePathContainment(filename, this.projectDir).absolutePath, 'utf8');
    const ids = Array.from(new Set(body?.match(/\bREQ-\d{3}\b/g) || [])).sort();
    const expected = this.contract.requirements.map(item => item.id).sort();
    if (JSON.stringify(ids) !== JSON.stringify(expected)) throw new Error('Workspace requirements differ from the approved requirement ID set.');
  }

  verifyWorkspaceProvenance() {
    const trace = path.join(this.projectDir, '.asef', 'llm-trace.jsonl');
    if (!fs.existsSync(trace)) return;
    for (const line of fs.readFileSync(trace, 'utf8').split('\n').filter(Boolean)) {
      const dispatch = JSON.parse(line);
      if (dispatch.isMock || dispatch.backendActual === 'mock') {
        throw new Error('Mock-generated workspaces cannot be promoted.');
      }
    }
  }

  async packageImage(sourceHash, state) {
    const snapshot = fs.mkdtempSync(path.join(this.root, 'build-'));
    const buildId = crypto.randomUUID();
    const builder = 'asef-package-' + buildId;
    state.build = { buildId, builder, snapshot };
    this.saveState(state);
    try {
      fs.chmodSync(snapshot, 0o755);
      const manifest = getBuildInputManifest(this.projectDir);
      if (digest(JSON.stringify(manifest)) !== sourceHash) throw new Error('Workspace changed before packaging.');
      const inputHashes = new Map(manifest.filter(item => item[1] === 'file').map(item => [item[0], item[3]]));
      for (const relative of this.contract.files) {
        const input = validatePathContainment(relative, this.projectDir).absolutePath;
        if (fs.statSync(input).size > 2 * 1024 * 1024) throw new Error(`Build input exceeds profile size limits: ${relative}`);
        const output = path.join(snapshot, relative);
        fs.mkdirSync(path.dirname(output), { recursive: true });
        for (let current = path.dirname(output); current !== snapshot; current = path.dirname(current)) fs.chmodSync(current, 0o755);
        const content = fs.readFileSync(input);
        if (digest(content) !== inputHashes.get(relative)) throw new Error(`Build input changed: ${relative}`);
        if (/\.[cm]?js$/.test(relative) && !scanContent(content.toString('utf8'), relative).passed) {
          throw new Error(`Production source failed static policy checks: ${relative}`);
        }
        fs.writeFileSync(output, content);
        fs.chmodSync(output, 0o644);
      }
      if (computeSourceTreeHash(this.projectDir) !== sourceHash) throw new Error('Workspace changed during packaging.');
      await this.docker(['create', '--pull=never', '--name', builder, '--network=none',
        '--label', 'asef.controller=' + digest(this.root), '--label', 'asef.build=' + buildId, this.contract.baseImage]);
      await this.docker(['cp', snapshot, builder + ':/app']);
      const artifactDigest = await this.docker(['commit', builder], 90000);
      if (!DIGEST.test(artifactDigest)) throw new Error('Docker did not return an immutable image ID.');
      state.build.artifactDigest = artifactDigest;
      this.saveState(state);
      return artifactDigest;
    } finally {
      await this.removeContainer(builder);
      fs.rmSync(snapshot, { recursive: true, force: true });
    }
  }

  async removeContainer(name) {
    const container = await this.inspect(name);
    if (!container) return;
    await this.docker(['rm', '-f', container.Id]);
    if (await this.inspect(container.Id)) throw new Error('Container termination could not be confirmed.');
  }

  async startCandidate(candidate, lease) {
    const { container, network } = lease;
    await this.ensureNetwork(network);
    const containerId = await this.docker([
      'run', '-d', '--pull=never', '--restart=unless-stopped', '--name', container, '--network', network,
      '--label', 'asef.controller=' + digest(this.root),
      ...containerLimits, '--env=NODE_ENV=production', '--env=PORT=3000', '--workdir=/app',
      '--entrypoint=node', candidate.artifactDigest, 'server.js'
    ]);
    const actual = await this.inspect(containerId);
    if (actual?.Image !== candidate.artifactDigest || !actual.State?.Running) {
      throw new Error('The runtime did not start the qualified image.');
    }
    return { ...lease, containerId };
  }

  async ensureNetwork(network) {
    if (!/^asef-release-[a-f0-9-]{36}$/.test(network)) throw new Error('Invalid candidate network identity.');
    try {
      const existing = JSON.parse(await this.docker(['network', 'inspect', '--format', '{{json .}}', network]));
      if (!existing.Internal || existing.Labels?.['asef.controller'] !== digest(this.root)) {
        throw new Error('Candidate network is not owned by this isolated release controller.');
      }
    } catch (error) {
      if (!/no such network|network .* not found/i.test(error.stderr || '')) throw error;
      await this.docker(['network', 'create', '--internal', '--label', 'asef.controller=' + digest(this.root), network]);
    }
  }

  async removeCandidate(candidate) {
    if (!candidate) return;
    await this.removeContainer(candidate.container + '-probe');
    await this.removeContainer(candidate.container);
    const gateway = await this.inspect(this.gateway);
    if (gateway?.NetworkSettings?.Networks?.[candidate.network]) {
      await this.docker(['network', 'disconnect', candidate.network, this.gateway]);
    }
    try {
      await this.docker(['network', 'rm', candidate.network]);
    } catch (error) {
      if (!/network .* not found/i.test(error.stderr || '')) throw error;
    }
  }

  async stagedProbe(runtime, cases, { allowRework = false, signal } = {}) {
    // The probe runs in a separate trusted image on the private candidate network.
    const program = `
      const requestOnce = ${requestOnce.toString()};
      const [hostname, raw] = process.argv.slice(1);
      (async () => {
        const results = [];
        const deadline = Date.now() + 45000;
        for (const item of JSON.parse(raw)) {
          let response;
          for (let attempt = 0; attempt < 15 && !response && Date.now() < deadline; attempt++) {
            try {
              response = await requestOnce('http://' + hostname + ':3000' + item.path, {
                method: item.method, body: item.body, timeoutMs: Math.min(1000, deadline - Date.now())
              });
            } catch {
              await new Promise(resolve => setTimeout(resolve, 150));
            }
          }
          results.push({ id: item.id, requirementId: item.requirementId, status: response?.statusCode ?? null,
            passed: response?.statusCode === item.status && response?.body === item.expectedBody });
        }
        process.stdout.write(JSON.stringify(results));
      })().catch(() => { process.exitCode = 1; });
    `;
    const name = runtime.container + '-probe';
    let results;
    signal?.throwIfAborted();
    try {
      // The controller owns removal so Docker auto-removal cannot race cancellation cleanup.
      const stdout = await this.docker(['run', '--pull=never', '--name', name, '--network', runtime.network,
        ...containerLimits, '--entrypoint=node', this.contract.baseImage, '-e', program,
        runtime.container, JSON.stringify(cases)], 60000, signal);
      results = JSON.parse(stdout);
    } finally {
      await this.removeContainer(name);
    }
    if (results.length !== cases.length || results.some((result, i) => result.id !== cases[i].id || !result.passed)) {
      const error = new Error('Independent stage acceptance failed: ' + results.filter(item => !item.passed).map(item => item.id).join(', '));
      if (allowRework) {
        error.code = 'CANDIDATE_ACCEPTANCE_FAILED';
        error.acceptanceResults = results.map(({ id, requirementId, status, passed }) => ({ id, requirementId, status, passed }));
      }
      throw error;
    }
    return results;
  }

  candidateLease() {
    const id = crypto.randomUUID();
    return { container: 'asef-candidate-' + id, network: 'asef-release-' + id };
  }

  async qualify(state, sourceHash, signal) {
    signal?.throwIfAborted();
    const capability = assertProductionCapabilities({ contract: this.contract });
    const capabilityPins = { capabilityDeclarationDigest: capability.declarationDigest,
      productionProfileDigest: capability.profileDigest, capabilitySchemaDigest: capability.schemaDigest };
    const cached = state.pending;
    if (cached?.sourceHash === sourceHash && cached.contractDigest === this.contractDigest &&
        cached.policyDigest === this.policyDigest && verifyEnvelope(cached, this.evidenceKey) &&
        Object.entries(capabilityPins).every(([name, value]) => cached[name] === value) &&
        Date.now() - Date.parse(cached.timestamp) >= 0 &&
        Date.now() - Date.parse(cached.timestamp) < MAX_ACCEPTANCE_AGE_MS) {
      try {
        const actual = await this.docker(['image', 'inspect', '--format', '{{.Id}}', cached.artifactDigest]);
        if (actual !== cached.artifactDigest) throw new Error('Cached candidate image identity changed.');
        return cached;
      } catch (error) {
        if (!/no such image/i.test(error.stderr || '')) throw error;
      }
    }
    const artifactDigest = await this.packageImage(sourceHash, state);
    const lease = this.candidateLease();
    state.qualification = { ...lease, artifactDigest };
    state.build = null;
    this.saveState(state);
    let results;
    try {
      const runtime = await this.startCandidate({ artifactDigest }, lease);
      results = await this.stagedProbe(runtime, this.contract.cases, { allowRework: true, signal });
    } finally {
      await this.removeCandidate(lease);
      if (!results) await this.docker(['image', 'rm', artifactDigest]);
      state.qualification = null;
      this.saveState(state);
    }
    const record = this.envelope({
      type: 'CANDIDATE_ACCEPTANCE', profile: PROFILE, target: 'production',
      projectId: this.contract.projectId, environment: this.contract.environment, configDigest: this.configDigest,
      sourceHash, artifactDigest, contractDigest: this.contractDigest, policyDigest: this.policyDigest, runnerIdentity: this.contract.baseImage,
      ...capabilityPins,
      results, timestamp: new Date().toISOString()
    });
    if (state.pending && state.pending.artifactDigest !== artifactDigest) this.queueCleanup(state, { artifactDigest: state.pending.artifactDigest });
    state.pending = record;
    this.saveState(state);
    this.audit('CANDIDATE_QUALIFIED', { artifactDigest, acceptanceHmac: record.authorityHmac });
    return record;
  }

  async ensureGateway() {
    this.assertLockOwned();
    fs.mkdirSync(this.router, { recursive: true, mode: 0o755 });
    fs.chmodSync(this.router, 0o755);
    if (this.router.includes(',')) throw new Error('The controller path must not contain commas.');
    const program = path.join(this.router, 'gateway.js');
    fs.copyFileSync(path.join(__dirname, 'release-gateway.js'), program);
    fs.chmodSync(program, 0o644);
    const gateway = await this.inspect(this.gateway);
    if (gateway?.State?.Running) {
      const imageId = await this.docker(['image', 'inspect', '--format', '{{.Id}}', this.contract.baseImage]);
      const port = gateway.NetworkSettings?.Ports?.['8080/tcp']?.find(binding => binding.HostIp === '127.0.0.1');
      if (gateway.Image !== imageId || port?.HostPort !== String(this.contract.port) ||
          !gateway.Mounts?.some(mount => mount.Source === this.router && mount.Destination === '/router' && !mount.RW)) {
        throw new Error('The active gateway does not match the configured release profile.');
      }
      return;
    }
    if (gateway) await this.removeContainer(this.gateway);
    await this.docker([
      'run', '-d', '--pull=never', '--restart=unless-stopped', '--name', this.gateway,
      '--label', 'asef.controller=' + digest(this.root),
      '--publish', `127.0.0.1:${this.contract.port}:8080`,
      '--mount', `type=bind,source=${this.router},target=/router,readonly`,
      ...containerLimits, '--entrypoint=node', this.contract.baseImage, '/router/gateway.js'
    ]);
    for (let attempt = 0; attempt < 20; attempt++) {
      this.assertLockOwned();
      try {
        await HealthChecker.requestOnce(this.url, {
          method: 'HEAD', timeoutMs: 500, signal: this.lockScope?.getStore()?.signal
        });
        const ready = await this.inspect(this.gateway);
        if (ready?.State?.Running && ready.NetworkSettings?.SandboxID) return;
      } catch {
        this.assertLockOwned();
        // The gateway may still be starting.
      }
      await wait(150);
    }
    throw new Error('The production gateway did not start.');

  }

  switchRoute(release) {
    this.assertLockOwned();
    const route = path.join(this.router, 'route.json');
    fs.mkdirSync(this.router, { recursive: true, mode: 0o755 });
    fs.chmodSync(this.router, 0o755);
    const temporary = route + '.' + crypto.randomUUID();
    try {
      fs.writeFileSync(temporary, JSON.stringify(release && {
        container: release.container, artifactDigest: release.artifactDigest
      }), { mode: 0o644, flush: true });
      fs.chmodSync(temporary, 0o644);
      fs.renameSync(temporary, route);
      // Linux production also flushes the renamed directory entry. Windows
      // fixtures require a writable file handle for FlushFileBuffers; this
      // portability path does not enable Windows production qualification.
      const durabilityFd = process.platform === 'win32'
        ? fs.openSync(route, 'r+') : fs.openSync(this.router, 'r');
      try { fs.fsyncSync(durabilityFd); } finally { fs.closeSync(durabilityFd); }
    } finally {
      fs.rmSync(temporary, { force: true });
    }
  }

  async probeRoute(release, cases) {
    this.assertLockOwned();
    const live = await this.inspect(release.container);
    if (!live?.State?.Running || live.Image !== release.artifactDigest ||
        live.Id !== release.containerId) throw new Error('Active container does not match the approved artifact.');
    const results = [];
    const deadline = Date.now() + 45000;
    for (const item of cases) {
      let response;
      for (let attempt = 0; !response && attempt < 10 && Date.now() < deadline; attempt++) {
        this.assertLockOwned();
        try {
          response = await HealthChecker.requestOnce(this.url + item.path, {
            method: item.method, body: item.body, timeoutMs: Math.min(1800, deadline - Date.now()),
            signal: this.lockScope?.getStore()?.signal
          });
        } catch {
          this.assertLockOwned();
          await wait(150);
        }
      }
      this.assertLockOwned();
      if (response?.headers['x-asef-artifact'] !== release.artifactDigest ||
          response.statusCode !== item.status || response.body !== item.expectedBody) {
        throw new Error(`Production route failed case ${item.id}.`);
      }
      results.push({ id: item.id, requirementId: item.requirementId, status: response.statusCode, passed: true });
    }
    return results;
  }

  queueCleanup(state, candidate) {
    state.cleanup ||= [];
    const item = { container: candidate.container, network: candidate.network, artifactDigest: candidate.artifactDigest };
    if (!state.cleanup.some(existing => canonicalJson(existing) === canonicalJson(item))) state.cleanup.push(item);
  }

  async cleanupRetired(state) {
    for (const item of [...(state.cleanup || [])]) {
      const retained = [state.active, state.previous, state.pending, state.qualification, state.promotion].filter(Boolean);
      if (item.container && retained.some(record => record.container === item.container)) continue;
      if (item.container) await this.removeCandidate(item);
      if (item.artifactDigest && !retained.some(record => record.artifactDigest === item.artifactDigest)) {
        if (!DIGEST.test(item.artifactDigest)) throw new Error('Invalid retired artifact identity.');
        try { await this.docker(['image', 'rm', item.artifactDigest]); } catch (error) {
          if (!/no such image/i.test(error.stderr || '')) throw error;
        }
      }
      state.cleanup = state.cleanup.filter(record => record !== item);
      this.saveState(state);
    }
  }

  async recoverBuild(state) {
    const build = state.build;
    if (!build) return;
    if (!/^[a-f0-9-]{36}$/.test(build.buildId) || build.builder !== 'asef-package-' + build.buildId ||
        path.dirname(build.snapshot) !== this.root || !path.basename(build.snapshot).startsWith('build-')) {
      throw new Error('Interrupted build identity is invalid.');
    }
    await this.removeContainer(build.builder);
    const images = await this.docker(['image', 'ls', '--no-trunc', '--format', '{{.ID}}',
      '--filter', 'label=asef.controller=' + digest(this.root), '--filter', 'label=asef.build=' + build.buildId]);
    for (const artifactDigest of new Set(images.split('\n').filter(Boolean))) this.queueCleanup(state, { artifactDigest });
    fs.rmSync(build.snapshot, { recursive: true, force: true });
    state.build = null;
    this.saveState(state);
  }

  async ensureReleaseRuntime(release, state) {
    this.validateRelease(release);
    const live = await this.inspect(release.container);
    const restart = state?.runtimeRecoveries?.find(item => item.container === release.container &&
      item.artifactDigest === release.artifactDigest && item.previousContainerId === release.containerId &&
      item.network === release.network);
    const authorizedRestart = restart && live?.Config?.Labels?.['asef.controller'] === digest(this.root);
    if (live && (live.Image !== release.artifactDigest || (live.Id !== release.containerId && !authorizedRestart))) {
      throw new Error('Retained release container identity changed; refusing recovery.');
    }
    let restored = release;
    if (!live) {
      if (state && !restart) {
        state.runtimeRecoveries ||= [];
        state.runtimeRecoveries.push({ container: release.container, artifactDigest: release.artifactDigest,
          network: release.network, previousContainerId: release.containerId });
        this.saveState(state);
      }
      const runtime = await this.startCandidate(release, { container: release.container, network: release.network });
      restored = this.envelope({ ...release, ...runtime, recoveredAt: new Date().toISOString() });
    } else {
      if (live.Id !== release.containerId) restored = this.envelope({ ...release,
        containerId: live.Id, recoveredAt: new Date().toISOString() });
      if (!live.State?.Running) await this.docker(['start', live.Id]);
    }
    // Commit a recreated identity before probing. A crash between Docker start
    // and this write may adopt only the exact image covered by the saved intent.
    if (state && (restored !== release || restart)) {
      for (const slot of ['active', 'previous']) {
        if (state[slot]?.container === release.container) state[slot] = restored;
      }
      state.runtimeRecoveries = (state.runtimeRecoveries || []).filter(item => item.container !== release.container);
      this.saveState(state);
    }
    await this.stagedProbe(restored, restored.cases);
    return restored;
  }

  async reconcileRuntimeRecoveries(state) {
    for (const intent of [...(state.runtimeRecoveries || [])]) {
      const slot = ['active', 'previous'].find(name => state[name]?.container === intent.container);
      const release = slot && state[slot];
      if (!release || release.artifactDigest !== intent.artifactDigest ||
          release.containerId !== intent.previousContainerId || release.network !== intent.network) {
        this.switchRoute(null);
        throw new Error('Runtime recovery intent does not match a retained approved release.');
      }
      this.validateRelease(release);
      const live = await this.inspect(intent.container);
      if (live && (live.Image !== intent.artifactDigest ||
          live.Config?.Labels?.['asef.controller'] !== digest(this.root))) {
        this.switchRoute(null);
        throw new Error('Retained release container identity changed; refusing recovery.');
      }
      if (live && live.Id !== release.containerId) state[slot] = this.envelope({ ...release,
        containerId: live.Id, recoveredAt: new Date().toISOString() });
      state.runtimeRecoveries = state.runtimeRecoveries.filter(item => item !== intent);
      this.saveState(state);
    }
  }

  async connectGateway(release) {
    const gateway = await this.inspect(this.gateway);
    if (!gateway?.NetworkSettings?.Networks?.[release.network]) {
      await this.docker(['network', 'connect', release.network, this.gateway]);
    }
  }

  async restoreActive(state, { allowUnavailable = false } = {}) {
    if (!state.active) {
      this.switchRoute(null);
      return null;
    }
    const retained = [state.active, state.previous].filter(Boolean);
    for (const release of retained) this.validateRelease(release);
    state.restoration = { requestedAt: new Date().toISOString(), cutoverStarted: false };
    this.saveState(state);
    const failures = [];
    for (const release of retained) {
      try {
        const restored = await this.ensureReleaseRuntime(release, state);
        await this.ensureGateway();
        await this.connectGateway(restored);
        state.restoration.cutoverStarted = true;
        this.saveState(state);
        this.switchRoute(restored);
        await this.probeRoute(restored, restored.cases);
        // An unsuccessful recreation of the outgoing runtime can still have
        // started a container. Resolve its identity without declaring it healthy.
        await this.reconcileRuntimeRecoveries(state);
        if (state.active.container !== restored.container) state.previous = state.active;
        state.active = restored;
        state.restoration = state.unavailable = null;
        this.saveState(state);
        return restored;
      } catch (error) {
        this.assertLockOwned();
        this.switchRoute(null);
        failures.push({ artifactDigest: release.artifactDigest, reason: error.message.split('\n')[0] });
      }
    }
    state.restoration = null;
    state.unavailable = { checkedAt: new Date().toISOString(), failures };
    this.saveState(state);
    if (!allowUnavailable) throw new Error('No healthy approved release is available: ' + failures.map(item => item.reason).join('; '));
    return null;
  }

  async finishStop(state) {
    // The durable stop intent wins over automatic recovery after a controller crash.
    await this.removeContainer(this.gateway);
    for (const candidate of [state.qualification, state.promotion, state.active, state.previous, state.pending]) {
      if (candidate) this.queueCleanup(state, candidate);
    }
    state.active = state.previous = state.pending = state.promotion = state.qualification = null;
    this.saveState(state);
    await this.recoverBuild(state);
    await this.cleanupRetired(state);
    state.stopping = null;
    state.rollback = null;
    state.restoration = state.unavailable = null;
    state.runtimeRecoveries = [];
    this.saveState(state);
    this.audit('PRODUCTION_STOPPED');
  }

  async recoverPromotion(state, { allowUnavailable = false } = {}) {
    if (state.stopping) {
      await this.finishStop(state);
      return;
    }
    await this.recoverBuild(state);
    await this.reconcileRuntimeRecoveries(state);
    if (state.qualification) {
      this.queueCleanup(state, state.qualification);
      state.qualification = null;
      this.saveState(state);
    }
    if (!state.promotion && !state.rollback && !state.restoration) return;
    // Quarantine an uncertain cutover, but preserve the existing route when a
    // candidate failed before cutover. Legacy intents have an unknown phase.
    if ([state.promotion, state.rollback, state.restoration].some(intent => intent && intent.cutoverStarted !== false)) {
      this.switchRoute(null);
    }
    const restored = await this.restoreActive(state, { allowUnavailable: true });
    if (state.promotion) this.queueCleanup(state, state.promotion);
    state.promotion = null;
    state.rollback = null;
    this.saveState(state);
    this.audit(restored ? 'ROUTE_RECOVERED' : 'ROUTE_UNAVAILABLE', {
      activeArtifact: restored?.artifactDigest || null
    });
    await this.cleanupRetired(state);
    if (!restored && state.active && !allowUnavailable) {
      throw new Error('No healthy approved release is available; the production route remains unavailable.');
    }
  }

  async recover() {
    return this.locked(async () => {
      const state = this.readState();
      if (!state.stopping) for (const release of [state.active, state.previous].filter(Boolean)) this.validateRelease(release);
      await this.recoverPromotion(state, { allowUnavailable: true });
      await this.restoreActive(state);
      await this.cleanupRetired(state);
      this.audit('CONTROLLER_RECOVERED', { activeArtifact: state.active?.artifactDigest || null });
      return state.active;
    });
  }

  async release({ signal, guard } = {}) {
    return this.locked(async () => {
      guard?.();
      signal?.throwIfAborted();
      this.verifyRequirementSet();
      this.verifyWorkspaceProvenance();
      const state = this.readState();
      if (!state.stopping) for (const release of [state.active, state.previous].filter(Boolean)) this.validateRelease(release);
      await this.recoverPromotion(state, { allowUnavailable: true });
      if (state.active) await this.restoreActive(state, { allowUnavailable: true });
      await this.reconcileRuntimeRecoveries(state);
      await this.cleanupRetired(state);
      const sourceHash = computeSourceTreeHash(this.projectDir);
      if (!state.unavailable && state.active?.sourceHash === sourceHash && state.active.contractDigest === this.contractDigest) {
        await this.probeRoute(state.active, state.active.cases);
        return { success: true, release: state.active };
      }

      let candidate;
      try {
        candidate = await this.qualify(state, sourceHash, signal);
      } catch (error) {
        this.audit('QUALIFICATION_FAILED', { sourceHash, reason: error.message.split('\n')[0] });
        throw error;
      }
      guard?.();
      signal?.throwIfAborted();
      const scopeKey = `production:${this.contract.environment}:${candidate.artifactDigest}:${candidate.authorityHmac}`;
      const approval = await this.approvals.checkOrRequestApproval(OPERATION, {
        scopeKey, summary: { artifactDigest: candidate.artifactDigest, environment: this.contract.environment,
          contractDigest: this.contractDigest, acceptanceHmac: candidate.authorityHmac }
      });
      if (!approval.fromRecord) {
        return { success: false, awaitingApproval: Boolean(approval.approvalId), approvalId: approval.approvalId,
          artifactDigest: candidate.artifactDigest, reason: approval.reason };
      }
      const grant = this.approvals.loadAll().approvals.find(item => item.id === approval.approvalId);
      this.checkApprovalIdentity(grant.approver, grant.approverRole);
      this.operatorAttestation(grant, candidate);

      const lease = this.candidateLease();
      state.promotion = { ...lease, artifactDigest: candidate.artifactDigest, cutoverStarted: false };
      this.saveState(state);
      let release;
      try {
        const runtime = await this.startCandidate(candidate, lease);
        await this.stagedProbe(runtime, this.contract.cases, { signal });
        await this.ensureGateway();
        await this.docker(['network', 'connect', runtime.network, this.gateway]);
        if (computeSourceTreeHash(this.projectDir) !== candidate.sourceHash) throw new Error('Source changed after qualification.');
        const currentContract = JSON.parse(fs.readFileSync(path.join(this.root, 'contract.json'), 'utf8'));
        if (digest(canonicalJson(currentContract)) !== this.contractDigest) throw new Error('The operator contract changed after qualification.');
        const recheck = await this.approvals.checkOrRequestApproval(OPERATION, { scopeKey });
        if (!recheck.fromRecord || recheck.approvalId !== grant.id) throw new Error('The promotion approval expired.');
        const operatorApproval = this.operatorAttestation(grant, candidate);
        const approvalVerifiedAtMs = Date.now();
        this.verifyAttestation(operatorApproval, candidate, grant.id, approvalVerifiedAtMs);
        guard?.();
        signal?.throwIfAborted();
        // Once traffic switches, finish verification or restore the previous route before yielding.
        state.promotion.cutoverStarted = true;
        this.saveState(state);
        this.switchRoute({ ...runtime, artifactDigest: candidate.artifactDigest });
        const results = await this.probeRoute({ ...runtime, artifactDigest: candidate.artifactDigest }, this.contract.cases);
        release = this.envelope({
          ...runtime, type: 'DEPLOYMENT_CHECK', target: 'production', projectId: this.contract.projectId,
          environment: this.contract.environment, configDigest: this.configDigest,
          contractDigest: this.contractDigest, sourceHash, artifactDigest: candidate.artifactDigest,
          runnerIdentity: this.contract.baseImage, approvalId: grant.id, operatorApproval, approvalVerifiedAtMs, acceptance: candidate,
          cases: this.contract.cases, results, url: this.url, timestamp: new Date().toISOString()
        });
      } catch (error) {
        try {
          await this.recoverPromotion(state);
        } catch (recoveryError) {
          this.assertLockOwned();
          this.audit('PROMOTION_FAILED', { artifactDigest: candidate.artifactDigest,
            activeArtifact: null, recoveryError: recoveryError.message });
          throw new AggregateError([error, recoveryError], error.message + ' Recovery failed: ' + recoveryError.message);
        }
        this.audit('PROMOTION_FAILED', { artifactDigest: candidate.artifactDigest, activeArtifact: state.active?.artifactDigest || null });
        throw error;
      }
      const retired = state.previous;
      state.previous = state.active;
      state.active = release;
      state.pending = state.promotion = null;
      state.unavailable = state.restoration = null;
      if (retired) this.queueCleanup(state, retired);
      this.saveState(state);
      this.audit('RELEASE_ACTIVE', { artifactDigest: release.artifactDigest, evidenceHmac: release.authorityHmac });
      try {
        await this.cleanupRetired(state);
      } catch (error) {
        return { success: true, release, cleanupWarning: error.message };
      }
      return { success: true, release };
    });
  }

  async status() {
    const state = this.readState();
    if (state.promotion || state.rollback || state.stopping || state.restoration || state.runtimeRecoveries?.length) {
      throw new Error('A release transition is incomplete. Run asef deploy recover before reporting active status.');
    }
    if (state.unavailable) throw new Error('No healthy approved release is available; run recover or qualify a repair.');
    const active = state.active;
    if (!active) return null;
    this.validateRelease(active);
    await this.probeRoute(active, active.cases.filter(item => item.method === 'GET' &&
      ['/healthz', '/readyz'].includes(item.path)));
    return active;
  }

  async rollback() {
    return this.locked(async () => {
      const state = this.readState();
      if (!state.active || !state.previous || state.stopping) {
        throw new Error('No prior approved release is available for this production environment.');
      }
      for (const release of [state.active, state.previous]) this.validateRelease(release);
      const requestedIdentity = { container: state.previous.container, artifactDigest: state.previous.artifactDigest };
      await this.recoverPromotion(state, { allowUnavailable: true });
      // Reconciliation may authenticate a replacement container ID. Resolve the
      // requested destination again instead of retaining its pre-recovery object.
      const requested = [state.active, state.previous].find(release =>
        release?.container === requestedIdentity.container && release.artifactDigest === requestedIdentity.artifactDigest);
      if (!requested) throw new Error('The requested approved rollback destination is no longer retained after recovery.');
      this.validateRelease(requested);
      if (state.active.container === requested.container &&
          state.active.artifactDigest === requested.artifactDigest && !state.unavailable) {
        await this.probeRoute(state.active, state.active.cases);
        return state.active;
      }
      const active = state.active;
      state.rollback = { artifactDigest: requested.artifactDigest, cutoverStarted: false };
      this.saveState(state);
      let previous;
      try {
        previous = await this.ensureReleaseRuntime(requested, state);
        await this.ensureGateway();
        await this.connectGateway(previous);
        state.rollback.cutoverStarted = true;
        this.saveState(state);
        this.switchRoute(previous);
        await this.probeRoute(previous, previous.cases);
      } catch (error) {
        await this.recoverPromotion(state);
        throw error;
      }
      this.saveState({ ...state, active: previous, previous: active, rollback: null,
        restoration: null, unavailable: null });
      this.audit('RELEASE_ROLLED_BACK', { artifactDigest: previous.artifactDigest });
      return previous;
    });
  }

  async stop() {
    return this.locked(async () => {
      const state = this.readState();
      const hadRelease = Boolean(state.active);
      state.stopping = { requestedAt: new Date().toISOString() };
      this.saveState(state);
      await this.finishStop(state);
      return hadRelease;
    });
  }
}

module.exports = { ProductionRelease };
