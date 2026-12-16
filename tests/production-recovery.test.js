const { assertProductionCapabilities } = require('../engine/planning/production-capability-admission');
const { HTTP_ONLY, fixtureCapabilityDeclaration } = require('./helpers/http-capability-fixture');
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ProductionRelease } = require('../engine/deployment/production-release');
const { ApprovalManager } = require('../engine/governance/approval-manager');
const { signOperatorApproval } = require('../engine/governance/operator-identity');
const { HealthChecker } = require('../engine/deployment/health-checker');
const { canonicalJson, computeSourceTreeHash } = require('../cli/evidence-registry');

const hash = value => crypto.createHash('sha256').update(value).digest('hex');
const imageId = value => 'sha256:' + hash(value);
const clone = value => JSON.parse(JSON.stringify(value));

// The host boundary is deterministic here: no Docker, processes or network ports
// are used. The public transitions, authenticated disk state, approval receipts,
// Ed25519 decisions and recovery logic are the real implementation on every OS.
function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'asef-recovery-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const projectDir = path.join(directory, 'product');
  const root = path.join(directory, 'controller');
  fs.mkdirSync(projectDir);
  fs.mkdirSync(root);
  const operatorKey = path.join(directory, 'alice.pem');
  const keys = crypto.generateKeyPairSync('ed25519');
  fs.writeFileSync(operatorKey, keys.privateKey.export({ format: 'pem', type: 'pkcs8' }), { mode: 0o600 });
  const cases = [
    { id: 'AC-HEALTH', requirementId: 'REQ-001', path: '/healthz', method: 'GET', status: 200, expectedBody: '{"status":"ok"}' },
    { id: 'AC-READY', requirementId: 'REQ-001', path: '/readyz', method: 'GET', status: 200, expectedBody: '{"ready":true}' },
    { id: 'AC-PRODUCT', requirementId: 'REQ-002', path: '/', method: 'GET', status: 200, expectedBody: 'product' }
  ];
  const baseId = imageId('trusted-node-runtime');
  const contract = {
    profile: 'node-http-single-host-v1', workspace: projectDir, projectId: 'recovery-fixture',
    environment: 'qualified-production', port: 18081, baseImage: 'node@' + baseId,
    files: ['server.js'], operators: {
      alice: { role: 'release-director', publicKey: keys.publicKey.export({ format: 'pem', type: 'spki' }).toString() }
    },
    requirements: [
      { id: 'REQ-001', description: 'The service is live and ready.' },
      { id: 'REQ-002', description: 'The product endpoint returns its contract response.' }
    ], cases
  };
  contract.capabilityDeclaration = fixtureCapabilityDeclaration({ contract, problemStatement: 'Build a stateless Node.js HTTP product endpoint.',
    reviewedBy: 'alice', capabilities: HTTP_ONLY, requirementCapabilities: { 'REQ-001': ['http-request-response'], 'REQ-002': ['http-request-response'] } });
  fs.writeFileSync(path.join(root, 'contract.json'), JSON.stringify(contract));
  fs.writeFileSync(path.join(projectDir, '01_requirements_spec.md'), 'REQ-001 availability\nREQ-002 product\n');
  fs.writeFileSync(path.join(projectDir, 'server.js'), '// fixture version zero\n');

  const controller = Object.create(ProductionRelease.prototype);
  Object.assign(controller, {
    root, projectDir, contract, contractDigest: hash(canonicalJson(contract)), policyDigest: hash('recovery-fixture-policy-v1'),
    configDigest: hash(canonicalJson({
      profile: contract.profile, projectId: contract.projectId, workspace: projectDir,
      environment: contract.environment, runtime: contract.baseImage, port: contract.port
    })),
    approvalKey: crypto.randomBytes(32).toString('hex'), evidenceKey: crypto.randomBytes(32).toString('hex'),
    stateFile: path.join(root, 'releases.json'), router: path.join(root, 'router'),
    gateway: 'asef-gateway-' + hash(root).slice(0, 20), url: 'http://127.0.0.1:' + contract.port
  });
  controller.approvals = new ApprovalManager(root, {
    projectId: contract.projectId, approvalSecret: controller.approvalKey, requireAuthToken: true
  });
  controller.locked = async operation => operation();

  const containers = new Map();
  const networks = new Map();
  const images = new Map([[baseId, { label: 'base', labels: {} }]]);
  const commands = [];
  const routes = [];
  let route = null;
  let failOnce = null;
  const lookup = name => containers.get(name) || [...containers.values()].find(item => item.Id === name);
  const missing = message => Object.assign(new Error(message), { stderr: message });
  const option = (args, flag) => args[args.indexOf(flag) + 1];
  const labels = args => Object.fromEntries(args.flatMap((arg, index) => {
    if (arg !== '--label') return [];
    const value = args[index + 1];
    const position = value.indexOf('=');
    return [[value.slice(0, position), value.slice(position + 1)]];
  }));

  controller.switchRoute = release => {
    route = release ? { container: release.container, artifactDigest: release.artifactDigest } : null;
    routes.push(clone(route));
  };
  controller.docker = async args => {
    commands.push([...args]);
    if (failOnce && failOnce(args)) {
      failOnce = null;
      throw new Error('Injected Docker interruption');
    }
    if (args[0] === 'container' && args[1] === 'inspect') {
      const container = lookup(args.at(-1));
      if (!container) throw missing('No such container: ' + args.at(-1));
      return JSON.stringify(container);
    }
    if (args[0] === 'image' && args[1] === 'inspect') {
      const id = args.at(-1) === contract.baseImage ? baseId : args.at(-1);
      if (!images.has(id)) throw missing('No such image: ' + id);
      return id;
    }
    if (args[0] === 'image' && args[1] === 'ls') {
      const filters = args.flatMap((arg, index) => arg === '--filter' ? [args[index + 1].slice(6)] : []);
      return [...images].filter(([, image]) => filters.every(filter => {
        const index = filter.indexOf('=');
        return image.labels?.[filter.slice(0, index)] === filter.slice(index + 1);
      })).map(([id]) => id).join('\n');
    }
    if (args[0] === 'image' && args[1] === 'rm') {
      const id = args.at(-1);
      if (!images.has(id)) throw missing('No such image: ' + id);
      if ([...containers.values()].some(container => container.Image === id)) throw new Error('Image is still in use');
      images.delete(id);
      return id;
    }
    if (args[0] === 'network') {
      const network = args.at(-1);
      if (args[1] === 'inspect') {
        if (!networks.has(network)) throw missing('No such network: ' + network);
        return JSON.stringify(networks.get(network));
      }
      if (args[1] === 'create') {
        networks.set(network, { Internal: args.includes('--internal'), Labels: labels(args) });
        return network;
      }
      if (args[1] === 'connect' || args[1] === 'disconnect') {
        const target = lookup(args[3]);
        if (!target || !networks.has(args[2])) throw missing('No such network or container');
        if (args[1] === 'connect') target.NetworkSettings.Networks[args[2]] = {};
        else delete target.NetworkSettings.Networks[args[2]];
        return '';
      }
      if (args[1] === 'rm') {
        if (!networks.has(network)) throw missing('network ' + network + ' not found');
        if ([...containers.values()].some(container => container.NetworkSettings.Networks[network])) {
          throw new Error('Network has active endpoints');
        }
        networks.delete(network);
        return network;
      }
    }
    if (args[0] === 'rm') {
      const live = lookup(args.at(-1));
      if (!live) throw missing('No such container');
      containers.delete(live.Name);
      return live.Id;
    }
    if (args[0] === 'start') {
      const live = lookup(args[1]);
      if (!live) throw missing('No such container');
      live.State.Running = true;
      return live.Id;
    }
    if (args[0] === 'run' && args.includes('--entrypoint=node') && args.includes('-e')) {
      const runtime = lookup(args.at(-2));
      if (!runtime?.State.Running) throw new Error('Candidate runtime unavailable');
      const image = images.get(runtime.Image);
      return JSON.stringify(JSON.parse(args.at(-1)).map(item => ({
        id: item.id, requirementId: item.requirementId,
        status: image.stageFailure ? 503 : item.status, passed: !image.stageFailure
      })));
    }
    if (args[0] === 'run') {
      const name = option(args, '--name');
      const isGateway = name === controller.gateway;
      const id = isGateway ? baseId : args.at(-2);
      if (!images.has(id)) throw missing('No such image: ' + id);
      if (containers.has(name)) throw new Error('Container name is already in use');
      const network = args.includes('--network') ? option(args, '--network') : null;
      const live = {
        Id: crypto.randomBytes(32).toString('hex'), Name: name, Image: id, State: { Running: true },
        Config: { Labels: labels(args) },
        NetworkSettings: { SandboxID: 'sandbox-' + name, Networks: network ? { [network]: {} } : {},
          Ports: isGateway ? { '8080/tcp': [{ HostIp: '127.0.0.1', HostPort: String(contract.port) }] } : {} },
        Mounts: isGateway ? [{ Source: controller.router, Destination: '/router', RW: false }] : []
      };
      containers.set(name, live);
      return live.Id;
    }
    throw new Error('Unexpected Docker command in recovery fixture: ' + JSON.stringify(args));
  };
  const request = async (url, options = {}) => {
    const gateway = lookup(controller.gateway);
    if (!gateway?.State.Running) throw new Error('Connection refused');
    if (options.method === 'HEAD') return { statusCode: 503, body: '', headers: {} };
    const live = route && lookup(route.container);
    if (!live?.State.Running || !Object.keys(live.NetworkSettings.Networks).some(network => gateway.NetworkSettings.Networks[network])) {
      throw new Error('No reachable routed runtime');
    }
    const item = cases.find(item => item.path === new URL(url).pathname);
    if (!item) throw new Error('Unexpected fixture HTTP path');
    const image = images.get(live.Image);
    return {
      statusCode: image.routeFailure ? 503 : item.status, body: item.expectedBody,
      headers: { 'x-asef-artifact': route.artifactDigest }
    };
  };
  t.mock.method(HealthChecker, 'requestOnce', request);

  const pending = (label, behavior = {}) => {
    fs.writeFileSync(path.join(projectDir, 'server.js'), '// fixture version ' + label + '\n');
    const artifactDigest = imageId(label);
    images.set(artifactDigest, { label, labels: {}, ...behavior });
    const capability = assertProductionCapabilities({ contract });
    const candidate = controller.envelope({
      type: 'CANDIDATE_ACCEPTANCE', profile: contract.profile, target: 'production',
      projectId: contract.projectId, environment: contract.environment, configDigest: controller.configDigest,
      sourceHash: computeSourceTreeHash(projectDir), artifactDigest, contractDigest: controller.contractDigest,
      policyDigest: controller.policyDigest,
      capabilityDeclarationDigest: capability.declarationDigest, productionProfileDigest: capability.profileDigest, capabilitySchemaDigest: capability.schemaDigest,
      runnerIdentity: contract.baseImage, results: cases.map(item => ({
        id: item.id, requirementId: item.requirementId, status: item.status, passed: true
      })), timestamp: new Date().toISOString()
    });
    const state = controller.readState();
    state.pending = candidate;
    controller.saveState(state);
    return candidate;
  };
  const authorize = async () => {
    const result = await controller.release();
    assert.equal(result.awaitingApproval, true);
    const token = signOperatorApproval(controller.approvalRequest(result.approvalId), 'alice', operatorKey);
    controller.approve(result.approvalId, 'alice', token);
    return result;
  };
  const promote = async (label, behavior) => {
    pending(label, behavior);
    await authorize();
    const result = await controller.release();
    assert.equal(result.success, true);
    return result;
  };
  return { controller, containers, networks, images, commands, routes, pending, authorize, promote, request,
    route: () => route, fail: predicate => { failOnce = predicate; } };
}

test('recovery rejects altered authenticated state before any runtime side effect', async t => {
  const f = fixture(t);
  const { release } = await f.promote('one');
  const state = JSON.parse(fs.readFileSync(f.controller.stateFile));
  state.cleanup.push({ container: 'unrelated-container', artifactDigest: imageId('unrelated') });
  fs.writeFileSync(f.controller.stateFile, JSON.stringify(state));
  const commandsBefore = f.commands.length;
  await assert.rejects(f.controller.recover(), /state authentication failed/);
  assert.equal(f.commands.length, commandsBefore);
  assert.equal(f.route().artifactDigest, release.artifactDigest);
});

test('a controller HMAC receipt cannot replace an independent operator decision', async t => {
  const f = fixture(t);
  const first = (await f.promote('one')).release;
  f.pending('two');
  const pending = await f.controller.release();
  const request = f.controller.approvalRequest(pending.approvalId);
  const receipt = ApprovalManager.signApprovalToken(f.controller.approvalKey, pending.approvalId, 'alice', true, {
    projectId: request.projectId, operation: request.operation, scopeKey: request.scopeKey,
    role: 'release-director', jti: crypto.randomUUID()
  });
  f.controller.approvals.resolveApproval(pending.approvalId, true, 'alice', '', { token: receipt });
  await assert.rejects(f.controller.release(), /Independent operator approval evidence is required/);
  assert.equal(f.controller.readState().active.artifactDigest, first.artifactDigest);
  assert.equal(f.route().artifactDigest, first.artifactDigest);
});

test('recovery restores the committed image after interrupted cutover and lost runtime infrastructure', async t => {
  const f = fixture(t);
  const first = (await f.promote('one')).release;
  const candidate = f.pending('two');
  const state = f.controller.readState();
  const lease = f.controller.candidateLease();
  state.promotion = { ...lease, artifactDigest: candidate.artifactDigest };
  f.controller.saveState(state);
  const interrupted = await f.controller.startCandidate(candidate, lease);
  f.controller.switchRoute({ ...interrupted, artifactDigest: candidate.artifactDigest });
  f.containers.delete(first.container);
  f.containers.delete(f.controller.gateway);

  const recovered = await f.controller.recover();
  assert.equal(recovered.artifactDigest, first.artifactDigest);
  assert.equal(recovered.url, first.url);
  assert.notEqual(recovered.containerId, first.containerId);
  assert.equal(f.controller.readState().promotion, null);
  assert.equal(f.route().artifactDigest, first.artifactDigest);
  assert.equal(f.containers.has(lease.container), false);
  assert.equal(f.images.has(candidate.artifactDigest), true, 'Pending qualification still owns its image');
  assert.equal((await f.request(first.url)).statusCode, 200);
});

test('recovery refuses a substituted container identity or image', async t => {
  for (const field of ['Id', 'Image']) {
    await t.test(field, async nested => {
      const f = fixture(nested);
      const active = (await f.promote('one')).release;
      f.containers.get(active.container)[field] = field === 'Image' ? imageId('substitution') : 'substituted-container-id';
      const before = f.commands.length;
      await assert.rejects(f.controller.recover(), /container identity changed/);
      const effects = f.commands.slice(before).filter(args => ['run', 'start', 'rm'].includes(args[0]) ||
        (args[0] === 'network' && ['create', 'connect', 'disconnect', 'rm'].includes(args[1])));
      assert.deepEqual(effects, []);
      assert.equal(f.controller.readState().active.artifactDigest, active.artifactDigest);
    });
  }
});

test('an interrupted stop resumes cleanup without restarting the service', async t => {
  const f = fixture(t);
  const active = (await f.promote('one')).release;
  f.fail(args => args[0] === 'rm' && args.at(-1) === active.containerId);
  await assert.rejects(f.controller.stop(), /Injected Docker interruption/);
  const interrupted = f.controller.readState();
  assert.ok(interrupted.stopping);
  assert.equal(interrupted.active, null);
  assert.ok(interrupted.cleanup.some(item => item.artifactDigest === active.artifactDigest));
  const before = f.commands.length;

  assert.equal(await f.controller.recover(), null);
  const stopped = f.controller.readState();
  assert.equal(stopped.stopping, null);
  assert.deepEqual(stopped.cleanup, []);
  assert.equal(f.containers.size, 0);
  assert.equal(f.images.has(active.artifactDigest), false);
  assert.equal(f.commands.slice(before).some(args => ['run', 'start'].includes(args[0])), false);
  await assert.rejects(f.request(active.url), /Connection refused/);
});

test('retired cleanup failures are durable and cannot remove active or rollback artifacts', async t => {
  const f = fixture(t);
  const first = (await f.promote('one')).release;
  const second = (await f.promote('two')).release;
  f.fail(args => args[0] === 'image' && args[1] === 'rm' && args.at(-1) === first.artifactDigest);
  const third = await f.promote('three');
  assert.match(third.cleanupWarning, /Injected Docker interruption/);
  assert.ok(f.controller.readState().cleanup.some(item => item.artifactDigest === first.artifactDigest));
  assert.equal(f.images.has(second.artifactDigest), true);
  assert.equal(f.images.has(third.release.artifactDigest), true);

  const state = f.controller.readState();
  f.controller.queueCleanup(state, { artifactDigest: second.artifactDigest });
  f.controller.saveState(state);
  await f.controller.recover();
  assert.deepEqual(f.controller.readState().cleanup, []);
  assert.equal(f.images.has(first.artifactDigest), false);
  assert.equal(f.images.has(second.artifactDigest), true);
  assert.equal(f.images.has(third.release.artifactDigest), true);
  assert.equal(f.route().artifactDigest, third.release.artifactDigest);
});

test('rollback reconstructs its retained runtime and gateway at the same endpoint', async t => {
  const f = fixture(t);
  const first = (await f.promote('one')).release;
  const second = (await f.promote('two')).release;
  f.containers.delete(f.controller.gateway);
  f.containers.delete(first.container);

  const restored = await f.controller.rollback();
  assert.equal(restored.artifactDigest, first.artifactDigest);
  assert.equal(restored.url, first.url);
  assert.notEqual(restored.containerId, first.containerId);
  assert.equal(f.controller.readState().previous.artifactDigest, second.artifactDigest);
  assert.equal((await f.controller.status()).artifactDigest, first.artifactDigest);
  assert.equal((await f.request(first.url)).statusCode, 200);
});

test('failed post-cutover verification restores the old image through a recreated gateway', async t => {
  const f = fixture(t);
  const first = (await f.promote('one')).release;
  const candidate = f.pending('bad-route', { routeFailure: true });
  await f.authorize();
  f.containers.delete(f.controller.gateway);

  await assert.rejects(f.controller.release(), /Production route failed case/);
  assert.ok(f.routes.some(route => route?.artifactDigest === candidate.artifactDigest));
  assert.equal(f.route().artifactDigest, first.artifactDigest);
  assert.equal(f.controller.readState().active.artifactDigest, first.artifactDigest);
  assert.equal(f.controller.readState().promotion, null);
  assert.equal((await f.request(first.url)).statusCode, 200);
});

test('interrupted rollback returns to the last committed active release', async t => {
  const f = fixture(t);
  const first = (await f.promote('one')).release;
  const second = (await f.promote('two')).release;
  const state = f.controller.readState();
  state.rollback = { artifactDigest: first.artifactDigest };
  f.controller.saveState(state);
  f.controller.switchRoute(first);

  const recovered = await f.controller.recover();
  assert.equal(recovered.artifactDigest, second.artifactDigest);
  assert.equal(f.route().artifactDigest, second.artifactDigest);
  assert.equal(f.controller.readState().rollback, null);
  assert.equal(f.images.has(first.artifactDigest), true);
  assert.equal(f.images.has(second.artifactDigest), true);
});

test('interrupted build cleanup removes labelled orphan images and preserves the active release', async t => {
  const f = fixture(t);
  const active = (await f.promote('one')).release;
  const buildId = crypto.randomUUID();
  const snapshot = fs.mkdtempSync(path.join(f.controller.root, 'build-'));
  const orphan = imageId('orphan-build');
  f.images.set(orphan, { labels: { 'asef.controller': hash(f.controller.root), 'asef.build': buildId } });
  const state = f.controller.readState();
  state.build = { buildId, builder: 'asef-package-' + buildId, snapshot };
  f.controller.saveState(state);

  await f.controller.recover();
  assert.equal(f.controller.readState().build, null);
  assert.deepEqual(f.controller.readState().cleanup, []);
  assert.equal(fs.existsSync(snapshot), false);
  assert.equal(f.images.has(orphan), false);
  assert.equal(f.images.has(active.artifactDigest), true);
  assert.equal(f.route().artifactDigest, active.artifactDigest);
});

test('rollback verifies the healthy destination without requiring the outgoing release to be healthy', async t => {
  for (const failure of ['stageFailure', 'routeFailure']) {
    await t.test(failure, async nested => {
      const f = fixture(nested);
      const first = (await f.promote('one')).release;
      const second = (await f.promote('two')).release;
      f.images.get(second.artifactDigest)[failure] = true;

      const restored = await f.controller.rollback();
      assert.equal(restored.artifactDigest, first.artifactDigest);
      assert.equal(f.route().artifactDigest, first.artifactDigest);
      assert.equal((await f.controller.status()).artifactDigest, first.artifactDigest);
      assert.equal(f.controller.readState().previous.artifactDigest, second.artifactDigest);
    });
  }
});

test('a repair can qualify and promote when the only committed release is unhealthy', async t => {
  const f = fixture(t);
  const first = (await f.promote('one')).release;
  f.images.get(first.artifactDigest).stageFailure = true;
  const repair = f.pending('repair');
  await f.authorize();
  assert.equal(f.route(), null, 'An unhealthy approved release must not remain routed while awaiting repair approval');
  await assert.rejects(f.controller.status(), /unavailable|healthy/i);
  const promoted = await f.controller.release();
  assert.equal(promoted.release.artifactDigest, repair.artifactDigest);
  assert.equal(f.route().artifactDigest, repair.artifactDigest);
  assert.equal(f.controller.readState().previous.artifactDigest, first.artifactDigest);
});

test('rollback distinguishes two authorized runtimes of the same immutable image', async t => {
  const f = fixture(t);
  const first = (await f.promote('one')).release;
  f.pending('two');
  const state = f.controller.readState();
  state.pending = f.controller.envelope({ ...state.pending, artifactDigest: first.artifactDigest });
  f.controller.saveState(state);
  await f.authorize();
  const second = (await f.controller.release()).release;
  assert.equal(second.artifactDigest, first.artifactDigest);
  assert.notEqual(second.container, first.container);
  const stageProbe = f.controller.stagedProbe.bind(f.controller);
  const routeProbe = f.controller.probeRoute.bind(f.controller);
  f.controller.stagedProbe = async (runtime, ...args) => {
    if (runtime.container === second.container) throw new Error('Active runtime became unhealthy');
    return stageProbe(runtime, ...args);
  };
  f.controller.probeRoute = async (runtime, ...args) => {
    if (runtime.container === second.container) throw new Error('Active route became unhealthy');
    return routeProbe(runtime, ...args);
  };

  const restored = await f.controller.rollback();
  assert.equal(restored.container, first.container);
  assert.equal(f.route().container, first.container);
  assert.equal((await f.controller.status()).containerId, first.containerId);
});

test('failed cutover uses a freshly healthy retained release and refuses an unhealthy fallback', async t => {
  for (const previousHealthy of [true, false]) {
    await t.test(previousHealthy ? 'healthy previous' : 'no healthy destination', async nested => {
      const f = fixture(nested);
      const first = (await f.promote('one')).release;
      const second = (await f.promote('two')).release;
      const candidate = f.pending('candidate', { routeFailure: true });
      await f.authorize();
      const originalProbe = f.controller.probeRoute.bind(f.controller);
      let failedContainer;
      f.controller.probeRoute = async (release, cases) => {
        if (release.artifactDigest === candidate.artifactDigest) {
          failedContainer = release.container;
          f.images.get(second.artifactDigest).stageFailure = true;
          if (!previousHealthy) f.images.get(first.artifactDigest).stageFailure = true;
        }
        return originalProbe(release, cases);
      };

      await assert.rejects(f.controller.release(), /Production route failed|No healthy approved/i);
      const state = f.controller.readState();
      assert.equal(state.promotion, null);
      if (previousHealthy) {
        assert.equal(f.route().artifactDigest, first.artifactDigest);
        assert.equal((await f.controller.status()).artifactDigest, first.artifactDigest);
      } else {
        assert.equal(f.route(), null);
        assert.ok(state.unavailable);
        await assert.rejects(f.controller.status(), /unavailable|healthy/i);
      }
      assert.equal(f.containers.has(failedContainer), false);
    });
  }
});

test('interrupted rollback recovers a healthy authorized destination when the old active has failed', async t => {
  const f = fixture(t);
  const first = (await f.promote('one')).release;
  const second = (await f.promote('two')).release;
  f.images.get(second.artifactDigest).stageFailure = true;
  const state = f.controller.readState();
  state.rollback = { artifactDigest: first.artifactDigest };
  f.controller.saveState(state);
  f.controller.switchRoute(first);

  const recovered = await f.controller.recover();
  assert.equal(recovered.artifactDigest, first.artifactDigest);
  assert.equal(f.route().artifactDigest, first.artifactDigest);
  assert.equal(f.controller.readState().rollback, null);
  assert.equal(f.images.has(second.artifactDigest), true);
});

test('a bad rollback destination leaves a healthy current release serving', async t => {
  const f = fixture(t);
  const first = (await f.promote('one')).release;
  const second = (await f.promote('two')).release;
  f.images.get(first.artifactDigest).stageFailure = true;
  const before = f.routes.length;
  await assert.rejects(f.controller.rollback(), /Independent stage acceptance failed/);
  assert.equal(f.routes.slice(before).includes(null), false, 'A failure before cutover must not interrupt the healthy route');
  assert.equal(f.route().artifactDigest, second.artifactDigest);
  assert.equal((await f.controller.status()).artifactDigest, second.artifactDigest);
});

test('build and pre-cutover acceptance failures preserve healthy current traffic', async t => {
  const f = fixture(t);
  const first = (await f.promote('one')).release;
  f.pending('rejected', { stageFailure: true });
  await f.authorize();
  const before = f.routes.length;
  await assert.rejects(f.controller.release(), /Independent stage acceptance failed/);
  assert.equal(f.routes.slice(before).includes(null), false);
  assert.equal(f.route().artifactDigest, first.artifactDigest);

  const state = f.controller.readState();
  state.pending = null;
  f.controller.saveState(state);
  f.controller.packageImage = async () => { throw new Error('Image packaging failed'); };
  await assert.rejects(f.controller.release(), /Image packaging failed/);
  assert.equal(f.routes.slice(before).includes(null), false);
  assert.equal((await f.controller.status()).artifactDigest, first.artifactDigest);
});

test('runtime recreation intent recovers a crash after Docker start before the identity commit', async t => {
  const f = fixture(t);
  const active = (await f.promote('one')).release;
  f.containers.delete(active.container);
  const start = f.controller.startCandidate.bind(f.controller);
  f.controller.startCandidate = async (...args) => {
    await start(...args);
    throw new Error('Interrupted after Docker start');
  };
  await assert.rejects(f.controller.recover(), /Interrupted after Docker start/);
  const interrupted = f.controller.readState();
  assert.equal(interrupted.runtimeRecoveries.length, 1);
  assert.equal(interrupted.active.containerId, active.containerId);
  assert.notEqual(f.containers.get(active.container).Id, active.containerId);

  f.controller.startCandidate = start;
  const restored = await f.controller.recover();
  assert.equal(restored.artifactDigest, active.artifactDigest);
  assert.equal(restored.containerId, f.containers.get(active.container).Id);
  assert.deepEqual(f.controller.readState().runtimeRecoveries, []);
  assert.equal((await f.controller.status()).containerId, restored.containerId);
});

test('rollback resolves the requested runtime after interrupted previous-container recreation', async t => {
  const f = fixture(t);
  const first = (await f.promote('one')).release;
  const second = (await f.promote('two')).release;
  f.containers.delete(first.container);
  const state = f.controller.readState();
  state.rollback = { artifactDigest: first.artifactDigest, cutoverStarted: false };
  f.controller.saveState(state);
  const start = f.controller.startCandidate.bind(f.controller);
  f.controller.startCandidate = async (...args) => {
    await start(...args);
    throw new Error('Interrupted before previous-runtime identity commit');
  };
  await assert.rejects(f.controller.ensureReleaseRuntime(state.previous, state), /Interrupted before/);
  const replacementId = f.containers.get(first.container).Id;
  assert.notEqual(replacementId, first.containerId);
  assert.equal(f.controller.readState().previous.containerId, first.containerId);
  assert.equal(f.route().container, second.container);

  f.controller.startCandidate = start;
  const restored = await f.controller.rollback();
  assert.equal(restored.container, first.container);
  assert.equal(restored.containerId, replacementId);
  assert.equal(f.route().container, first.container);
  assert.equal((await f.controller.status()).containerId, replacementId);
  assert.deepEqual(f.controller.readState().runtimeRecoveries, []);
  assert.equal(f.controller.readState().previous.container, second.container);
});

test('runtime recreation intent never authorizes a different image or another controller container', async t => {
  for (const substitution of ['image', 'controller']) {
    await t.test(substitution, async nested => {
      const f = fixture(nested);
      const active = (await f.promote('one')).release;
      const state = f.controller.readState();
      state.runtimeRecoveries = [{ container: active.container, artifactDigest: active.artifactDigest,
        network: active.network, previousContainerId: active.containerId }];
      f.controller.saveState(state);
      const live = f.containers.get(active.container);
      live.Id = 'new-runtime-id';
      if (substitution === 'image') live.Image = imageId('unapproved image');
      else live.Config.Labels['asef.controller'] = 'another controller';
      await assert.rejects(f.controller.recover(), /container identity changed/);
      assert.equal(f.route(), null);
      assert.equal(f.controller.readState().active.containerId, active.containerId);
    });
  }
});

test('a healthy fallback settles an interrupted outgoing-container recreation without declaring it healthy', async t => {
  const f = fixture(t);
  const first = (await f.promote('one')).release;
  const second = (await f.promote('two')).release;
  f.containers.delete(second.container);
  const start = f.controller.startCandidate.bind(f.controller);
  f.controller.startCandidate = async (...args) => {
    const runtime = await start(...args);
    if (runtime.container === second.container) throw new Error('Interrupted outgoing-runtime start');
    return runtime;
  };
  const recovered = await f.controller.recover();
  assert.equal(recovered.container, first.container);
  const state = f.controller.readState();
  assert.deepEqual(state.runtimeRecoveries, []);
  assert.equal(state.previous.containerId, f.containers.get(second.container).Id);
  assert.equal((await f.controller.status()).container, first.container);
});

test('Windows route fixtures flush a writable renamed file and propagate flush failures', t => {
  const f = fixture(t);
  const route = path.join(f.controller.router, 'route.json');
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  const original = Object.fromEntries(['openSync', 'closeSync', 'fsyncSync', 'writeFileSync', 'renameSync']
    .map(name => [name, fs[name]]));
  const descriptors = new Map();
  const events = [];
  let failFinalFlush = false;
  t.mock.method(fs, 'openSync', (filename, flags, ...args) => {
    const fd = original.openSync(filename, flags, ...args);
    descriptors.set(fd, { filename, flags });
    return fd;
  });
  t.mock.method(fs, 'closeSync', fd => {
    descriptors.delete(fd);
    return original.closeSync(fd);
  });
  t.mock.method(fs, 'writeFileSync', (filename, data, options) => {
    const result = original.writeFileSync(filename, data, options);
    if (typeof filename === 'string' && filename.startsWith(route + '.')) {
      assert.equal(options.flush, true, 'The temporary file must be flushed before publication');
      events.push('temporary-flushed');
    }
    return result;
  });
  t.mock.method(fs, 'renameSync', (from, to) => {
    assert.equal(events.at(-1), 'temporary-flushed');
    const result = original.renameSync(from, to);
    events.push('renamed');
    return result;
  });
  t.mock.method(fs, 'fsyncSync', fd => {
    const descriptor = descriptors.get(fd);
    if (fs.fstatSync(fd).isDirectory() || descriptor?.flags === 'r') {
      throw Object.assign(new Error('Windows refuses directory/read-only handle flushing'), { code: 'EPERM' });
    }
    if (descriptor?.filename === route) {
      assert.equal(descriptor.flags, 'r+');
      if (failFinalFlush) throw Object.assign(new Error('Injected route flush failure'), { code: 'EIO' });
      events.push('published-file-flushed');
    }
    return original.fsyncSync(fd);
  });
  Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
  try {
    assert.throws(() => new ProductionRelease(f.controller.projectDir, f.controller.root), /Production requires Linux Docker/);
    ProductionRelease.prototype.switchRoute.call(f.controller, null);
    assert.deepEqual(events, ['temporary-flushed', 'renamed', 'published-file-flushed']);
    events.length = 0;
    failFinalFlush = true;
    assert.throws(() => ProductionRelease.prototype.switchRoute.call(f.controller, null), { code: 'EIO' });
    assert.equal(descriptors.size, 0, 'All handles close even when durability confirmation fails');
    assert.deepEqual(fs.readdirSync(f.controller.router), ['route.json']);
  } finally {
    Object.defineProperty(process, 'platform', platform);
  }
});

test('release lock loss fences a suspended callback after a successor acquires ownership', async t => {
  const { EventEmitter } = require('node:events');
  const { PassThrough } = require('node:stream');
  const f = fixture(t);
  const controller = f.controller;
  controller.locked = ProductionRelease.prototype.locked.bind(controller);
  controller.switchRoute = ProductionRelease.prototype.switchRoute.bind(controller);
  const brokers = [];
  controller._spawnLockBroker = () => {
    const broker = new EventEmitter();
    broker.exitCode = broker.signalCode = null;
    broker.stdin = new PassThrough();
    broker.stdout = new PassThrough();
    const exit = () => {
      if (broker.exitCode !== null) return;
      broker.exitCode = 0;
      broker.emit('exit', 0, null);
    };
    broker.stdin.on('finish', exit);
    broker.stdin.on('close', exit);
    process.nextTick(() => broker.stdout.write('locked\n'));
    brokers.push(broker);
    return broker;
  };
  let resume;
  let entered;
  let leaseSignal;
  const acquired = new Promise(resolve => { entered = resolve; });
  const paused = new Promise(resolve => { resume = resolve; });
  const first = controller.locked(async ({ signal }) => {
    leaseSignal = signal;
    entered();
    await paused;
    assert.throws(() => controller.saveState(controller.readState()), /lock.*lost/i);
    assert.throws(() => controller.switchRoute(null), /lock.*lost/i);
    assert.throws(() => controller.audit('STALE_OWNER'), /lock.*lost/i);
    await assert.rejects(ProductionRelease.prototype.docker.call(controller, ['rm', 'must-not-run']), /lock.*lost/i);
    return 'stale callback completed';
  });
  const rejected = assert.rejects(first, /lock.*lost/i);
  await acquired;
  brokers[0].stdin.destroy();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(leaseSignal.aborted, true);
  await controller.locked(async () => {
    controller.saveState({ active: null, previous: null, pending: null, cleanup: [], successor: true });
    controller.switchRoute(null);
  });
  resume();
  await rejected;
  assert.equal(controller.readState().successor, true);
  assert.equal(fs.existsSync(path.join(controller.root, 'release-events.jsonl')), false);
});

test('Linux controllers exclude competitors, recover a killed broker and commit once',
  { skip: process.platform !== 'linux', timeout: 20000 }, async t => {
    const f = fixture(t);
    const first = (await f.promote('stable')).release;
    const candidate = f.pending('next');
    const approval = await f.authorize();
    const owner = f.controller;
    delete owner.locked;
    // Same authenticated store and synthetic host, independent async lock scopes.
    const successor = Object.assign(Object.create(ProductionRelease.prototype), owner);
    let broker;
    owner._spawnLockBroker = () => (broker = ProductionRelease.prototype._spawnLockBroker.call(owner));
    const start = owner.startCandidate.bind(owner);
    const entered = Promise.withResolvers();
    const paused = Promise.withResolvers();
    owner.startCandidate = async (...args) => {
      const runtime = await start(...args);
      entered.resolve();
      await paused.promise;
      owner.assertLockOwned();
      return runtime;
    };
    const attempt = owner.release();
    try {
      await Promise.race([entered.promise, attempt.then(() => assert.fail('promotion did not pause'))]);
      const interrupted = successor.readState().promotion;
      assert.equal(interrupted.cutoverStarted, false);
      await assert.rejects(successor.release(), /lock is unavailable/);
      assert.equal(f.route().artifactDigest, first.artifactDigest);
      const exited = require('node:events').once(broker, 'exit');
      assert.ok(broker.kill('SIGKILL'));
      await exited;
      assert.equal((await successor.recover()).artifactDigest, first.artifactDigest);
      assert.equal(f.containers.has(interrupted.container), false);
      assert.equal(successor.readState().promotion, null);
      const committed = (await successor.release()).release;
      assert.equal(committed.approvalId, approval.approvalId);
      assert.equal(committed.artifactDigest, candidate.artifactDigest);
      assert.equal((await successor.release()).release.containerId, committed.containerId);
      // A retry probes the route again, but must never commit another promotion.
      const events = fs.readFileSync(path.join(owner.root, 'release-events.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
      assert.equal(events.filter(e => e.type === 'RELEASE_ACTIVE' && e.artifactDigest === candidate.artifactDigest).length, 1);
    } finally {
      paused.resolve();
      await assert.rejects(attempt, /lock.*lost/i);
    }
    assert.equal(owner.readState().active.artifactDigest, candidate.artifactDigest);
    assert.equal(owner.readState().previous.artifactDigest, first.artifactDigest);
    assert.equal(f.route().artifactDigest, candidate.artifactDigest);
  });
