const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { execFile, spawn } = require('node:child_process');
const { once } = require('node:events');
const { promisify } = require('node:util');
const { setTimeout: wait } = require('node:timers/promises');
const { scanContent } = require('../../cli/skillspector-scanner');
const { validatePathContainment } = require('../../cli/artifact-integrity-manager');
const {
  authenticateEnvelope, verifyEnvelope, canonicalJson, computeSourceTreeHash, getBuildInputManifest
} = require('../../cli/evidence-registry');
const { ApprovalManager } = require('../governance/approval-manager');
const { atomicWriteFileSync, appendLineDurableSync } = require('../persistence/persistence-adapter');
const { HealthChecker } = require('./health-checker');

const runFile = promisify(execFile);
const DIGEST = /^sha256:[a-f0-9]{64}$/;
const IMAGE = /^[a-z0-9][a-z0-9./:_-]*@sha256:[a-f0-9]{64}$/;
const PROFILE = 'node-http-single-host-v1';
const OPERATION = 'DEPLOY_PRODUCTION';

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
  const operators = contract.operators;
  if (!operators || typeof operators !== 'object' || Array.isArray(operators) || !Object.keys(operators).length) {
    throw new Error('The operator contract needs at least one production approver.');
  }
  for (const role of Object.values(operators)) ApprovalManager.assertRoleAuthorized(OPERATION, role);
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
    this.contractDigest = digest(canonicalJson(this.contract));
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

  async docker(args, timeout = 30000) {
    const { stdout } = await runFile('docker', args, { timeout, maxBuffer: 1024 * 1024 });
    return stdout.trim();
  }

  readState() {
    if (!fs.existsSync(this.stateFile)) return { active: null, previous: null, pending: null, promotion: null };
    return JSON.parse(fs.readFileSync(this.stateFile, 'utf8'));
  }

  saveState(state) {
    atomicWriteFileSync(this.stateFile, JSON.stringify(state, null, 2));
  }

  envelope(fields) {
    const record = { authorityVersion: 2, ...fields };
    record.authorityHmac = authenticateEnvelope(record, this.evidenceKey);
    return record;
  }

  audit(type, fields = {}) {
    appendLineDurableSync(path.join(this.root, 'release-events.jsonl'), JSON.stringify(this.envelope({
      type, projectId: this.contract.projectId, environment: this.contract.environment,
      contractDigest: this.contractDigest, timestamp: new Date().toISOString(), ...fields
    })));
  }

  async locked(fn) {
    // The broker holds a kernel lock until this controller closes its pipe or exits.
    const broker = spawn('flock', ['-n', '-E', '75', path.join(this.root, 'release.lock'),
      'sh', '-c', 'printf "locked\n"; cat >/dev/null'], { stdio: ['pipe', 'pipe', 'ignore'] });
    const ended = once(broker, 'exit');
    broker.stdin.on('error', () => {});
    try {
      const acquired = await Promise.race([
        once(broker.stdout, 'data').then(([chunk]) => chunk.toString().startsWith('locked')),
        ended.then(() => false)
      ]);
      if (!acquired) throw new Error('Production lock is unavailable. Check for another release operation and verify flock is installed.');
      return await fn();
    } finally {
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
    if (!Object.hasOwn(this.contract.operators, actor) || this.contract.operators[actor] !== role) {
      throw new Error('The operator or role is absent from the production contract.');
    }
  }

  issueToken(id, actor) {
    const role = this.contract.operators[actor];
    this.checkApprovalIdentity(actor, role);
    const pending = this.approvals.listPending().find(item => item.id === id && item.operation === OPERATION);
    if (!pending || pending.details?.contractDigest !== this.contractDigest) {
      throw new Error('No pending approval for the current operator contract.');
    }
    return ApprovalManager.signApprovalToken(this.approvalKey, id, actor, true, {
      projectId: pending.projectId, operation: pending.operation, scopeKey: pending.scopeKey, role
    });
  }

  approve(id, actor, token) {
    const pending = this.approvals.listPending().find(item => item.id === id && item.operation === OPERATION);
    if (!pending || pending.details?.contractDigest !== this.contractDigest) {
      throw new Error('No pending approval for the current operator contract.');
    }
    const claims = ApprovalManager.verifyApprovalToken(this.approvalKey, token, {
      approvalId: id, projectId: pending.projectId, operation: pending.operation, scopeKey: pending.scopeKey,
      approver: actor, approved: true
    });
    this.checkApprovalIdentity(actor, claims.role);
    return this.approvals.resolveApproval(id, true, actor, '', { token });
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

  async packageImage(sourceHash) {
    const snapshot = fs.mkdtempSync(path.join(this.root, 'build-'));
    const builder = 'asef-package-' + crypto.randomUUID();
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
      await this.docker(['create', '--pull=never', '--name', builder, '--network=none', this.contract.baseImage]);
      await this.docker(['cp', snapshot, builder + ':/app']);
      const artifactDigest = await this.docker(['commit', builder], 90000);
      if (!DIGEST.test(artifactDigest)) throw new Error('Docker did not return an immutable image ID.');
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
    await this.docker(['network', 'create', '--internal', network]);
    const containerId = await this.docker([
      'run', '-d', '--pull=never', '--restart=unless-stopped', '--name', container, '--network', network,
      ...containerLimits, '--env=NODE_ENV=production', '--env=PORT=3000', '--workdir=/app',
      '--entrypoint=node', candidate.artifactDigest, 'server.js'
    ]);
    const actual = await this.inspect(containerId);
    if (actual?.Image !== candidate.artifactDigest || !actual.State?.Running) {
      throw new Error('The runtime did not start the qualified image.');
    }
    return { ...lease, containerId };
  }

  async removeCandidate(candidate) {
    if (!candidate) return;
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

  async stagedProbe(runtime, cases) {
    // The probe runs in a separate trusted image on the private candidate network.
    const program = `
      const http = require('node:http');
      const [hostname, raw] = process.argv.slice(1);
      (async () => {
        const results = [];
        for (const item of JSON.parse(raw)) {
          let response;
          for (let attempt = 0; attempt < 15 && !response; attempt++) {
            try {
              response = await new Promise((resolve, reject) => {
                const request = http.request({ hostname, port: 3000, path: item.path, method: item.method,
                  timeout: 1000, headers: { 'content-type': 'application/json' } }, res => {
                  let body = '';
                  res.setEncoding('utf8');
                  res.on('data', chunk => {
                    body += chunk;
                    if (body.length > 65536) request.destroy(new Error('Response too large'));
                  });
                  res.on('end', () => resolve({ status: res.statusCode, body }));
                  res.on('error', reject);
                });
                request.on('timeout', () => request.destroy(new Error('Probe timed out')));
                request.on('error', reject);
                request.end(item.body === undefined ? undefined : JSON.stringify(item.body));
              });
            } catch {
              await new Promise(resolve => setTimeout(resolve, 150));
            }
          }
          results.push({ id: item.id, requirementId: item.requirementId, status: response?.status ?? null,
            passed: response?.status === item.status && response?.body === item.expectedBody });
        }
        process.stdout.write(JSON.stringify(results));
      })().catch(() => { process.exitCode = 1; });
    `;
    const stdout = await this.docker(['run', '--rm', '--pull=never', '--network', runtime.network,
      ...containerLimits, '--entrypoint=node', this.contract.baseImage, '-e', program,
      runtime.container, JSON.stringify(cases)], 60000);
    const results = JSON.parse(stdout);
    if (results.length !== cases.length || results.some((result, i) => result.id !== cases[i].id || !result.passed)) {
      throw new Error('Independent stage acceptance failed: ' + results.filter(item => !item.passed).map(item => item.id).join(', '));
    }
    return results;
  }

  candidateLease() {
    const id = crypto.randomUUID();
    return { container: 'asef-candidate-' + id, network: 'asef-release-' + id };
  }

  async qualify(state, sourceHash) {
    const cached = state.pending;
    if (cached?.sourceHash === sourceHash && cached.contractDigest === this.contractDigest &&
        verifyEnvelope(cached, this.evidenceKey)) return cached;
    const artifactDigest = await this.packageImage(sourceHash);
    const lease = this.candidateLease();
    state.qualification = { ...lease, artifactDigest };
    this.saveState(state);
    let results;
    try {
      const runtime = await this.startCandidate({ artifactDigest }, lease);
      results = await this.stagedProbe(runtime, this.contract.cases);
    } finally {
      await this.removeCandidate(lease);
      if (!results) await this.docker(['image', 'rm', artifactDigest]);
      state.qualification = null;
      this.saveState(state);
    }
    const record = this.envelope({
      type: 'CANDIDATE_ACCEPTANCE', profile: PROFILE, target: 'production',
      projectId: this.contract.projectId, environment: this.contract.environment, configDigest: this.configDigest,
      sourceHash, artifactDigest, contractDigest: this.contractDigest, runnerIdentity: this.contract.baseImage,
      results, timestamp: new Date().toISOString()
    });
    state.pending = record;
    this.saveState(state);
    this.audit('CANDIDATE_QUALIFIED', { artifactDigest, acceptanceHmac: record.authorityHmac });
    return record;
  }

  async ensureGateway() {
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
      '--publish', `127.0.0.1:${this.contract.port}:8080`,
      '--mount', `type=bind,source=${this.router},target=/router,readonly`,
      ...containerLimits, '--entrypoint=node', this.contract.baseImage, '/router/gateway.js'
    ]);
    for (let attempt = 0; attempt < 20; attempt++) {
      try {
        await HealthChecker.requestOnce(this.url, { method: 'HEAD', timeoutMs: 500 });
        const ready = await this.inspect(this.gateway);
        if (ready?.State?.Running && ready.NetworkSettings?.SandboxID) return;
      } catch {
        // The gateway may still be starting.
      }
      await wait(150);
    }
    throw new Error('The production gateway did not start.');

  }

  switchRoute(release) {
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
    } finally {
      fs.rmSync(temporary, { force: true });
    }
  }

  async probeRoute(release, cases) {
    const live = await this.inspect(release.container);
    if (!live?.State?.Running || live.Image !== release.artifactDigest ||
        live.Id !== release.containerId) throw new Error('Active container does not match the approved artifact.');
    const results = [];
    for (const item of cases) {
      let response;
      for (let attempt = 0; !response && attempt < 10; attempt++) {
        try {
          response = await HealthChecker.requestOnce(this.url + item.path, { method: item.method, body: item.body, timeoutMs: 1800 });
        } catch {
          await wait(150);
        }
      }
      if (response?.headers['x-asef-artifact'] !== release.artifactDigest ||
          response.statusCode !== item.status || response.body !== item.expectedBody) {
        throw new Error(`Production route failed case ${item.id}.`);
      }
      results.push({ id: item.id, requirementId: item.requirementId, status: response.statusCode, passed: true });
    }
    return results;
  }

  async recoverPromotion(state) {
    if (state.qualification) {
      await this.removeCandidate(state.qualification);
      try {
        await this.docker(['image', 'rm', state.qualification.artifactDigest]);
      } catch (error) {
        if (!/no such image/i.test(error.stderr || '')) throw error;
      }
      state.qualification = null;
      this.saveState(state);
    }
    if (!state.promotion && !state.rollback) return;
    this.switchRoute(state.active);
    if (state.active) await this.probeRoute(state.active, state.active.cases);
    await this.removeCandidate(state.promotion);
    state.promotion = null;
    state.rollback = null;
    this.saveState(state);
    this.audit('ROUTE_RECOVERED', { activeArtifact: state.active?.artifactDigest || null });
  }

  async release() {
    return this.locked(async () => {
      this.verifyRequirementSet();
      this.verifyWorkspaceProvenance();
      const state = this.readState();
      if (state.active && (!verifyEnvelope(state.active, this.evidenceKey) ||
          state.active.configDigest !== this.configDigest || state.active.url !== this.url)) {
        throw new Error('Active release authority or runtime configuration changed. Decommission the prior profile explicitly.');
      }
      if (state.previous && (!verifyEnvelope(state.previous, this.evidenceKey) ||
          state.previous.configDigest !== this.configDigest || state.previous.target !== 'production')) {
        throw new Error('Previous release evidence is invalid for this production environment.');
      }
      await this.recoverPromotion(state);
      const sourceHash = computeSourceTreeHash(this.projectDir);
      if (state.active?.sourceHash === sourceHash && state.active.contractDigest === this.contractDigest) {
        await this.probeRoute(state.active, state.active.cases);
        return { success: true, release: state.active };
      }

      let candidate;
      try {
        candidate = await this.qualify(state, sourceHash);
      } catch (error) {
        this.audit('QUALIFICATION_FAILED', { sourceHash, reason: error.message.split('\n')[0] });
        throw error;
      }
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

      const lease = this.candidateLease();
      state.promotion = lease;
      this.saveState(state);
      let release;
      try {
        const runtime = await this.startCandidate(candidate, lease);
        await this.stagedProbe(runtime, this.contract.cases);
        await this.ensureGateway();
        await this.docker(['network', 'connect', runtime.network, this.gateway]);
        if (computeSourceTreeHash(this.projectDir) !== candidate.sourceHash) throw new Error('Source changed after qualification.');
        const currentContract = JSON.parse(fs.readFileSync(path.join(this.root, 'contract.json'), 'utf8'));
        if (digest(canonicalJson(currentContract)) !== this.contractDigest) throw new Error('The operator contract changed after qualification.');
        const recheck = await this.approvals.checkOrRequestApproval(OPERATION, { scopeKey });
        if (!recheck.fromRecord || recheck.approvalId !== grant.id) throw new Error('The promotion approval expired.');
        this.switchRoute({ ...runtime, artifactDigest: candidate.artifactDigest });
        const results = await this.probeRoute({ ...runtime, artifactDigest: candidate.artifactDigest }, this.contract.cases);
        release = this.envelope({
          ...runtime, type: 'DEPLOYMENT_CHECK', target: 'production', projectId: this.contract.projectId,
          environment: this.contract.environment, configDigest: this.configDigest,
          contractDigest: this.contractDigest, sourceHash, artifactDigest: candidate.artifactDigest,
          runnerIdentity: this.contract.baseImage, approvalId: grant.id, acceptance: candidate,
          cases: this.contract.cases, results, url: this.url, timestamp: new Date().toISOString()
        });
      } catch (error) {
        await this.recoverPromotion(state);
        this.audit('PROMOTION_FAILED', { artifactDigest: candidate.artifactDigest, activeArtifact: state.active?.artifactDigest || null });
        throw error;
      }
      const retired = state.previous;
      this.saveState({ active: release, previous: state.active, pending: null, promotion: null });
      this.audit('RELEASE_ACTIVE', { artifactDigest: release.artifactDigest, evidenceHmac: release.authorityHmac });
      if (retired) {
        try {
          await this.removeCandidate(retired);
        } catch (error) {
          return { success: true, release, cleanupWarning: error.message };
        }
      }
      return { success: true, release };
    });
  }

  async status() {
    const active = this.readState().active;
    if (!active) return null;
    if (!verifyEnvelope(active, this.evidenceKey)) throw new Error('Production release evidence is invalid.');
    await this.probeRoute(active, active.cases.filter(item => item.method === 'GET' &&
      ['/healthz', '/readyz'].includes(item.path)));
    return active;
  }

  async rollback() {
    return this.locked(async () => {
      const state = this.readState();
      const { active, previous } = state;
      if (!active || !previous || ![active, previous].every(release =>
        verifyEnvelope(release, this.evidenceKey) && release.configDigest === this.configDigest &&
        release.projectId === this.contract.projectId && release.environment === this.contract.environment)) {
        throw new Error('No prior approved release is available for this production environment.');
      }
      await this.recoverPromotion(state);
      await this.stagedProbe(previous, previous.cases);
      state.rollback = true;
      this.saveState(state);
      this.switchRoute(previous);
      try {
        await this.probeRoute(previous, previous.cases);
      } catch (error) {
        await this.recoverPromotion(state);
        throw error;
      }
      this.saveState({ ...state, active: previous, previous: active, rollback: null });
      this.audit('RELEASE_ROLLED_BACK', { artifactDigest: previous.artifactDigest });
      return previous;
    });
  }

  async stop() {
    return this.locked(async () => {
      const state = this.readState();
      await this.removeContainer(this.gateway);
      for (const release of [state.qualification, state.promotion, state.active, state.previous]) await this.removeCandidate(release);
      this.saveState({ active: null, previous: null, pending: null, promotion: null });
      this.audit('PRODUCTION_STOPPED', { artifactDigest: state.active?.artifactDigest || null });
      return Boolean(state.active);
    });
  }
}

module.exports = { ProductionRelease };
