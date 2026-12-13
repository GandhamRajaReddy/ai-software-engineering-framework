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
const { signOperatorApproval, verifyOperatorApproval, MAX_TOKEN_TTL_MS } = require('../engine/governance/operator-identity');
const { canonicalJson, computeSourceTreeHash } = require('../cli/evidence-registry');

const hash = value => crypto.createHash('sha256').update(value).digest('hex');
const PROFILE = 'node-http-single-host-v1';
const OPERATION = 'DEPLOY_PRODUCTION';

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'asef-approval-flow-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const workspace = path.join(directory, 'product');
  const root = path.join(directory, 'controller');
  const keyDirectory = path.join(directory, 'operator');
  for (const name of [workspace, root, keyDirectory]) fs.mkdirSync(name, { mode: 0o700 });
  const privateFiles = {};
  const operators = {};
  for (const actor of ['alice', 'bob']) {
    const pair = crypto.generateKeyPairSync('ed25519');
    privateFiles[actor] = path.join(keyDirectory, actor + '.pem');
    fs.writeFileSync(privateFiles[actor], pair.privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
    operators[actor] = { role: 'release-director', publicKey: pair.publicKey.export({ type: 'spki', format: 'pem' }) };
  }
  const contract = {
    profile: PROFILE, workspace: fs.realpathSync(workspace), projectId: 'approval-fixture', environment: 'production',
    port: 3100, baseImage: 'node@sha256:' + 'a'.repeat(64), files: ['server.js'], operators,
    requirements: [
      { id: 'REQ-001', description: 'Health and readiness identify an available application.' },
      { id: 'REQ-002', description: 'The business endpoint returns the approved response.' }
    ],
    cases: [
      { id: 'AC-HEALTH', requirementId: 'REQ-001', path: '/healthz', method: 'GET', status: 200, expectedBody: '{"status":"ok"}' },
      { id: 'AC-READY', requirementId: 'REQ-001', path: '/readyz', method: 'GET', status: 200, expectedBody: '{"ready":true}' },
      { id: 'AC-BUSINESS', requirementId: 'REQ-002', path: '/', method: 'GET', status: 200, expectedBody: 'hello' }
    ]
  };
  fs.writeFileSync(path.join(workspace, '01_requirements_spec.md'), contract.requirements
    .map(item => `${item.id}: ${item.description}`).join('\n'));
  fs.writeFileSync(path.join(workspace, 'server.js'), '// Approval-boundary fixture; no application is executed.\n');
  contract.capabilityDeclaration = fixtureCapabilityDeclaration({ contract, problemStatement: 'Build a stateless Node.js HTTP greeting API.',
    reviewedBy: 'alice', capabilities: HTTP_ONLY, requirementCapabilities: { 'REQ-001': ['http-request-response'], 'REQ-002': ['http-request-response'] } });
  fs.writeFileSync(path.join(root, 'contract.json'), JSON.stringify(contract));
  fs.writeFileSync(path.join(root, 'approval.key'), crypto.randomBytes(32).toString('hex'), { mode: 0o600 });
  fs.writeFileSync(path.join(root, 'evidence.key'), crypto.randomBytes(32).toString('hex'), { mode: 0o600 });

  function newController() {
    if (process.platform === 'linux') return new ProductionRelease(workspace, root);
    // The profile's Linux/Docker constructor gate is tested by integration. Exercise its
    // portable authority methods on Windows too, using the same persisted inputs.
    const instance = Object.create(ProductionRelease.prototype);
    instance.projectDir = fs.realpathSync(workspace);
    instance.root = fs.realpathSync(root);
    instance.contract = JSON.parse(fs.readFileSync(path.join(root, 'contract.json'), 'utf8'));
    instance.contractDigest = hash(canonicalJson(instance.contract));
    instance.configDigest = hash(canonicalJson({
      profile: PROFILE, projectId: instance.contract.projectId, workspace: instance.projectDir,
      environment: instance.contract.environment, runtime: instance.contract.baseImage, port: instance.contract.port
    }));
    instance.approvalKey = fs.readFileSync(path.join(root, 'approval.key'), 'utf8').trim();
    instance.evidenceKey = fs.readFileSync(path.join(root, 'evidence.key'), 'utf8').trim();
    instance.stateFile = path.join(root, 'releases.json');
    instance.router = path.join(root, 'router');
    instance.gateway = 'asef-gateway-' + hash(instance.root).slice(0, 20);
    instance.url = `http://127.0.0.1:${instance.contract.port}`;
    instance.approvals = new ApprovalManager(root, {
      projectId: instance.contract.projectId, approvalSecret: instance.approvalKey, requireAuthToken: true
    });
    return instance;
  }

  const controller = newController();
  const capability = assertProductionCapabilities({ contract });
  const candidate = controller.envelope({
    type: 'CANDIDATE_ACCEPTANCE', profile: PROFILE, target: 'production',
    projectId: contract.projectId, environment: contract.environment, configDigest: controller.configDigest,
    sourceHash: computeSourceTreeHash(workspace), artifactDigest: 'sha256:' + 'b'.repeat(64),
    contractDigest: controller.contractDigest, runnerIdentity: contract.baseImage,
    capabilityDeclarationDigest: capability.declarationDigest, productionProfileDigest: capability.profileDigest, capabilitySchemaDigest: capability.schemaDigest,
    results: contract.cases.map(item => ({ id: item.id, requirementId: item.requirementId, status: item.status, passed: true })),
    timestamp: new Date().toISOString()
  });
  const request = async (instance = controller) => {
    const decision = await instance.approvals.checkOrRequestApproval(OPERATION, {
      scopeKey: `production:${instance.contract.environment}:${candidate.artifactDigest}:${candidate.authorityHmac}`,
      summary: { artifactDigest: candidate.artifactDigest, environment: instance.contract.environment,
        contractDigest: instance.contractDigest, acceptanceHmac: candidate.authorityHmac }
    });
    assert.equal(decision.pending, true);
    return instance.approvalRequest(decision.approvalId);
  };
  return { directory, workspace, root, contract, controller, candidate, privateFiles, newController, request };
}

test('production controller accepts independent credentials and rechecks persisted proof after restart', async t => {
  const { controller, candidate, privateFiles, newController, request } = fixture(t);
  const exported = await request();
  const token = controller.issueToken(exported.approvalId, 'alice', privateFiles.alice);
  const approved = controller.approve(exported.approvalId, 'alice', token);
  assert.equal(approved.status, 'APPROVED');
  assert.equal(approved.approver, 'alice');
  const restarted = newController();
  const grant = restarted.approvals.loadAll().approvals.find(item => item.id === exported.approvalId);
  const proof = restarted.operatorAttestation(grant, candidate);
  assert.equal(proof.token, token);
  assert.deepEqual(proof.request, JSON.parse(JSON.stringify(exported)));
  assert.equal(restarted.verifyAttestation(proof, candidate, grant.id).sub, 'alice');
  assert.throws(() => restarted.approve(grant.id, 'alice', token), /pending|replay|resolved/i);
  assert.ok(restarted.approvals.loadAll().usedTokenIds.includes(grant.tokenJti));
});

test('production controller cannot issue or accept approval using a name or shared HMAC key alone', async t => {
  const { controller, request } = fixture(t);
  const exported = await request();
  assert.throws(() => controller.issueToken(exported.approvalId, 'alice'), /private-key/);
  const forgedOperator = ApprovalManager.signApprovalToken(controller.approvalKey, exported.approvalId, 'alice', true, {
    projectId: exported.projectId, operation: exported.operation, scopeKey: exported.scopeKey, role: 'release-director'
  });
  assert.throws(() => controller.approve(exported.approvalId, 'alice', forgedOperator), /operator approval token/i);
  assert.equal(controller.approvals.listPending().length, 1);
  assert.equal(controller.approvals.loadAll().usedTokenIds.length, 0);
});

test('production controller rejects valid signatures for another actor, image, environment or contract', async t => {
  const { controller, privateFiles, request } = fixture(t);
  const exported = await request();
  assert.throws(() => controller.issueToken(exported.approvalId, 'alice', privateFiles.bob), /does not authenticate/);
  const bob = signOperatorApproval(exported, 'bob', privateFiles.bob);
  assert.throws(() => controller.approve(exported.approvalId, 'alice', bob), /signing operator/);
  for (const [field, value] of Object.entries({
    approvalId: 'APR-other-request', artifactDigest: 'sha256:' + 'd'.repeat(64),
    environment: 'staging', contractDigest: 'e'.repeat(64)
  })) {
    const changed = structuredClone(exported);
    changed[field] = value;
    changed.scopeKey = `production:${changed.environment}:${changed.artifactDigest}:${changed.acceptanceHmac}`;
    const token = signOperatorApproval(changed, 'alice', privateFiles.alice);
    assert.throws(() => controller.approve(exported.approvalId, 'alice', token), /does not match/, field);
  }
  assert.equal(controller.approvals.listPending().length, 1);
});

test('a forged internal approval receipt cannot start a production candidate without external proof', async t => {
  const { controller, candidate, request } = fixture(t);
  const exported = await request();
  const receipt = ApprovalManager.signApprovalToken(controller.approvalKey, exported.approvalId, 'alice', true, {
    projectId: exported.projectId, operation: exported.operation, scopeKey: exported.scopeKey,
    role: 'release-director', jti: crypto.randomUUID()
  });
  controller.approvals.resolveApproval(exported.approvalId, true, 'alice', '', { token: receipt });
  // Only qualification and the OS lock are replaced. The actual release method must
  // reject the forged receipt before it asks Docker to start or switch anything.
  controller.locked = async fn => fn();
  controller.qualify = async () => candidate;
  let started = 0;
  controller.startCandidate = async () => { started++; throw new Error('Unexpected candidate start'); };
  await assert.rejects(controller.release(), /Independent operator approval evidence is required/);
  assert.equal(started, 0);
  assert.equal(controller.readState().active, null);
});

test('re-signing tampered operator evidence with controller authority cannot forge the operator decision', async t => {
  const { controller, candidate, privateFiles, newController, request } = fixture(t);
  const exported = await request();
  const token = controller.issueToken(exported.approvalId, 'alice', privateFiles.alice);
  const grant = controller.approve(exported.approvalId, 'alice', token);
  const proofFile = controller.attestationFile(grant.id, grant.tokenJti);
  const proof = JSON.parse(fs.readFileSync(proofFile, 'utf8'));
  const parts = proof.token.split('.');
  const claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  claims.approved = false;
  parts[1] = Buffer.from(JSON.stringify(claims)).toString('base64url');
  proof.token = parts.join('.');
  fs.writeFileSync(proofFile, JSON.stringify(controller.envelope(proof)));
  assert.throws(() => newController().operatorAttestation(grant, candidate), /signature/);
});

test('retained release verifies its original approval after expiry but the expired token cannot authorize cutover', async t => {
  const setup = fixture(t);
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const { controller, candidate, privateFiles, newController, request } = setup;
  const exported = await request();
  const token = controller.issueToken(exported.approvalId, 'alice', privateFiles.alice);
  const grant = controller.approve(exported.approvalId, 'alice', token);
  const proof = controller.operatorAttestation(grant, candidate);
  const release = controller.envelope({
    type: 'DEPLOYMENT_CHECK', target: 'production', projectId: controller.contract.projectId,
    environment: controller.contract.environment, configDigest: controller.configDigest,
    contractDigest: candidate.contractDigest, sourceHash: candidate.sourceHash, artifactDigest: candidate.artifactDigest,
    url: controller.url, approvalId: grant.id, operatorApproval: proof, approvalVerifiedAtMs: now,
    acceptance: candidate, cases: controller.contract.cases, results: candidate.results, timestamp: new Date(now).toISOString()
  });
  controller.saveState({ active: release, previous: null, pending: null, promotion: null, cleanup: [] });
  now += MAX_TOKEN_TTL_MS + 1;
  const restarted = newController();
  assert.throws(() => restarted.operatorAttestation(grant, candidate), /expired/);
  assert.throws(() => verifyOperatorApproval(token, exported, restarted.contract.operators), /expired/);
  // The embedded operator request/signature makes retained evidence independent of
  // the mutable pending-approval store and separate attestation-file lookup.
  fs.rmSync(restarted.attestationFile(grant.id, grant.tokenJti));
  const retained = restarted.readState().active;
  assert.equal(restarted.validateRelease(retained).artifactDigest, candidate.artifactDigest);
  const changedTime = restarted.envelope({ ...retained, approvalVerifiedAtMs: now });
  assert.throws(() => restarted.validateRelease(changedTime), /expired/);
});

test('release evidence cannot change image or approval proof under a stale envelope', async t => {
  const { controller, candidate, privateFiles, request } = fixture(t);
  const exported = await request();
  const token = controller.issueToken(exported.approvalId, 'alice', privateFiles.alice);
  const grant = controller.approve(exported.approvalId, 'alice', token);
  const proof = controller.operatorAttestation(grant, candidate);
  assert.throws(() => controller.verifyAttestation({ ...proof, token: 'forged' }, candidate, grant.id), /missing or invalid/);
  assert.throws(() => controller.verifyAttestation(proof,
    { ...candidate, artifactDigest: 'sha256:' + 'd'.repeat(64) }, grant.id), /does not match/);
  assert.throws(() => controller.verifyAttestation(proof, candidate, 'APR-other-request'), /does not match/);
});
