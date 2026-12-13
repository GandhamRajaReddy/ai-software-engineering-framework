const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { AutonomousOrchestrator } = require('../engine/orchestrator/pipeline-manager');
const { ExecutionCoordinator } = require('../engine/orchestrator/execution-coordinator');
const { ProductionRelease } = require('../engine/deployment/production-release');
const {
  PROFILE, PROFILE_PATH, CAPABILITY_SCHEMA_PATH, PROFILE_DIGEST, CAPABILITY_SCHEMA_DIGEST,
  assertProductionCapabilities, digestCapabilities
} = require('../engine/planning/production-capability-admission');
const { HTTP_ONLY, fixtureCapabilityDeclaration } = require('./helpers/http-capability-fixture');
const { witness } = require('./helpers/checkpoint-witness-fixture');

const PROBLEM = 'Build a stateless Node.js HTTP greeting API without a database.';
const LIMITS = { tokenBudget: 500000, costBudgetUsd: 10, taskRetries: 1, maxReworkCycles: 1, wallClockMs: 120000 };
const LINUX_ONLY = process.platform === 'linux' ? false : 'Real ProductionRelease construction requires Linux; portable prepare tests cover admission on every host.';

function environment(t, key, value) {
  const previous = process.env[key];
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
  t.after(() => {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  });
}

function fixture(t, problemStatement = PROBLEM) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'asef-admission-integration-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const projectDir = path.join(directory, 'product');
  const releaseDir = path.join(directory, 'controller');
  fs.mkdirSync(projectDir, { mode: 0o700 });
  fs.mkdirSync(releaseDir, { mode: 0o700 });
  const pair = crypto.generateKeyPairSync('ed25519');
  const contract = {
    profile: PROFILE, workspace: fs.realpathSync(projectDir), projectId: 'admission-greeting',
    environment: 'admission-test', port: 18317, baseImage: 'node@sha256:' + 'a'.repeat(64), files: ['server.js'],
    operators: { alice: { role: 'release-director', publicKey: pair.publicKey.export({ type: 'spki', format: 'pem' }).toString() } },
    requirements: [{ id: 'REQ-001', description: 'Respond to health and greeting HTTP requests.' }],
    cases: [
      { id: 'AC-HEALTH', requirementId: 'REQ-001', method: 'GET', path: '/healthz', status: 200, expectedBody: '{"status":"ok"}' },
      { id: 'AC-READY', requirementId: 'REQ-001', method: 'GET', path: '/readyz', status: 200, expectedBody: '{"ready":true}' },
      { id: 'AC-GREET', requirementId: 'REQ-001', method: 'GET', path: '/', status: 200, expectedBody: 'hello' }
    ]
  };
  contract.capabilityDeclaration = fixtureCapabilityDeclaration({ contract, problemStatement, reviewedBy: 'alice',
    capabilities: HTTP_ONLY, requirementCapabilities: { 'REQ-001': ['http-request-response'] } });
  for (const file of ['approval.key', 'evidence.key']) {
    fs.writeFileSync(path.join(releaseDir, file), crypto.randomBytes(32).toString('hex'), { mode: 0o600 });
  }
  const writeContract = value => fs.writeFileSync(path.join(releaseDir, 'contract.json'), JSON.stringify(value));
  writeContract(contract);
  return { projectDir, releaseDir, contract, writeContract };
}

function releaseData(contract) {
  // Only a contract object is supplied to portable prepare tests. Docker, release
  // qualification and a successful production deployment are never simulated.
  return { contract, contractDigest: digestCapabilities(contract) };
}

function denialCases() {
  return [
    ['missing declaration', contract => { delete contract.capabilityDeclaration; }, /capability admission unknown.*complete operator-reviewed/s],
    ['unknown requested need', contract => { contract.capabilityDeclaration.capabilities.database = 'unknown'; }, /capability admission unknown.*database/s],
    ['incomplete review', contract => { contract.capabilityDeclaration.complete = false; }, /capability admission unknown.*complete coverage/s],
    ['unsupported declared need', contract => { contract.capabilityDeclaration.capabilities.database = 'required'; }, /capability admission unsupported.*database/s],
    ['changed requirement meaning', contract => { contract.requirements[0].description = 'Return a different greeting HTTP response.'; }, /capability admission unknown.*requirement meanings/s],
    ['unmapped requirement', contract => { contract.capabilityDeclaration.requirementCapabilities = {}; }, /capability admission unknown.*requirement/s],
    ['indirect persistent need', contract => {
      const statement = PROBLEM + ' Keep visitor preferences after the service restarts.';
      contract.capabilityDeclaration.problemStatement = statement;
      contract.capabilityDeclaration.problemStatementDigest = crypto.createHash('sha256').update(statement).digest('hex');
    }, /capability admission unsupported.*durable-storage/s],
    ['schema pin tampering', contract => { contract.capabilityDeclaration.schemaDigest = '0'.repeat(64); }, /capability admission unknown.*schema version or digest/s]
  ];
}

test('public production create rejects unsupported prose before platform or provider dispatch on every host', async t => {
  const f = fixture(t);
  environment(t, 'ASEF_RELEASE_DIR', undefined);
  let dispatched = 0;
  const orchestrator = new AutonomousOrchestrator(f.projectDir, {
    backend: 'direct-llm', trustedFixture: false, executorFn: async () => { dispatched++; throw new Error('Unexpected provider dispatch'); }
  });
  const result = await orchestrator.run({ projectId: f.contract.projectId,
    problemStatement: 'Build a Node.js HTTP API that uses PostgreSQL.', deploymentTarget: 'production' });
  assert.equal(result.success, false);
  assert.equal(result.releaseStatus, 'ADMISSION_REJECTED');
  assert.match(result.error, /node-http-single-host-v1 does not support: database/);
  assert.equal(result.state.currentStageIndex, 0);
  assert.equal(dispatched, 0);
  assert.equal(fs.existsSync(path.join(f.projectDir, '.asef', 'execution-budget.jsonl')), false);
});

test('Linux public create rejects incomplete, unknown, contradictory and tampered declarations before checkpoint or provider spending', { skip: LINUX_ONLY }, async t => {
  environment(t, 'ASEF_BUDGET_CHECKPOINT_CONFIG', undefined);
  environment(t, 'ASEF_RUNNER_IMAGE', undefined);
  for (const [name, mutate, expected] of denialCases()) {
    await t.test(name, async t => {
      const f = fixture(t);
      mutate(f.contract);
      f.writeContract(f.contract);
      environment(t, 'ASEF_RELEASE_DIR', f.releaseDir);
      let dispatched = 0;
      const orchestrator = new AutonomousOrchestrator(f.projectDir, {
        backend: 'direct-llm', trustedFixture: false, executorFn: async () => { dispatched++; throw new Error('Unexpected provider dispatch'); }
      });
      const statement = f.contract.capabilityDeclaration?.problemStatement || PROBLEM;
      const result = await orchestrator.run({ projectId: f.contract.projectId, problemStatement: statement, deploymentTarget: 'production' });
      assert.equal(result.success, false);
      assert.equal(result.releaseStatus, 'ADMISSION_REJECTED');
      assert.match(result.error, expected);
      assert.doesNotMatch(result.error, /checkpoint configuration|Linux Docker|ASEF_RUNNER_IMAGE|Docker is unavailable/);
      assert.equal(result.state.currentStageIndex, 0);
      assert.equal(dispatched, 0);
      assert.equal(fs.existsSync(path.join(f.projectDir, '.asef', 'execution-budget.jsonl')), false);
      assert.equal(fs.existsSync(path.join(f.projectDir, '00_problem_statement.md')), false);
    });
  }
});

test('portable production prepare checks complete capabilities and exact statements with a real HTTPS checkpoint', async t => {
  const remote = await witness(t);
  const f = fixture(t);
  environment(t, 'ASEF_RUNNER_IMAGE', undefined);
  let dispatched = 0;
  const orchestrator = new AutonomousOrchestrator(f.projectDir);
  const options = { ...LIMITS, backend: 'direct-llm', trustedFixture: false,
    deploymentTarget: 'production', projectId: f.contract.projectId, budgetCheckpoint: remote.config,
    executorFn: async () => { dispatched++; throw new Error('Unexpected provider dispatch'); } };
  for (const [name, mutate, expected] of denialCases()) {
    const contract = structuredClone(f.contract);
    mutate(contract);
    const coordinator = new ExecutionCoordinator(f.projectDir, orchestrator.lifecycle, { ...options, productionRelease: releaseData(contract) });
    assert.equal(coordinator.metrics.executionBudget.checkpoint.policy.transport, 'https');
    assert.equal(coordinator.isFixture, false);
    await assert.rejects(coordinator.prepareExecution(null, contract.capabilityDeclaration?.problemStatement || PROBLEM), expected, name);
    assert.equal(coordinator.metrics.data.tokens.totalTokens, 0, name);
    assert.equal(coordinator.metrics.data.reservedTokens, 0, name);
    assert.equal(coordinator.metrics.executionBudget.read().run, null, name);
  }
  for (const statement of ['', PROBLEM + ' Extra requirement.']) {
    const coordinator = new ExecutionCoordinator(f.projectDir, orchestrator.lifecycle, { ...options, productionRelease: releaseData(f.contract) });
    await assert.rejects(coordinator.prepareExecution(null, statement), /capability admission unknown.*original problem statement differs/s);
  }
  const approved = new ExecutionCoordinator(f.projectDir, orchestrator.lifecycle, { ...options, productionRelease: releaseData(f.contract) });
  await assert.rejects(approved.prepareExecution(null, PROBLEM), /Isolated execution requires ASEF_RUNNER_IMAGE/);
  assert.equal(approved.capabilityAdmission.admitted, true);
  assert.equal(approved.executionProfile.capabilityDeclarationDigest, digestCapabilities(f.contract.capabilityDeclaration));
  assert.equal(approved.executionProfile.productionContractDigest, digestCapabilities(f.contract));
  assert.equal(approved.executionProfile.budgetCheckpointPolicy.transport, 'https');
  assert.equal(dispatched, 0);
});

test('portable prepare rejects coherent replacement declaration or acceptance contract against the original witnessed execution profile', async t => {
  const remote = await witness(t);
  const f = fixture(t);
  environment(t, 'ASEF_RUNNER_IMAGE', undefined);
  let dispatched = 0;
  const orchestrator = new AutonomousOrchestrator(f.projectDir);
  const options = { ...LIMITS, backend: 'direct-llm', trustedFixture: false,
    deploymentTarget: 'production', projectId: f.contract.projectId, budgetCheckpoint: remote.config,
    executorFn: async () => { dispatched++; throw new Error('Unexpected provider dispatch'); } };
  const original = new ExecutionCoordinator(f.projectDir, orchestrator.lifecycle, { ...options, productionRelease: releaseData(f.contract) });
  await assert.rejects(original.prepareExecution(null, PROBLEM), /Isolated execution requires ASEF_RUNNER_IMAGE/);
  const executionProfile = structuredClone(original.executionProfile);

  for (const change of ['declaration', 'acceptance']) {
    const contract = structuredClone(f.contract);
    if (change === 'declaration') {
      contract.capabilityDeclaration.capabilities['static-assets'] = 'required';
      contract.capabilityDeclaration.requirementCapabilities['REQ-001'].push('static-assets');
    } else contract.cases.find(item => item.id === 'AC-GREET').expectedBody = 'different greeting';
    assert.equal(assertProductionCapabilities({ contract, problemStatement: PROBLEM }).admitted, true,
      'The replacement is internally valid; rejection must come from the original authority pin.');
    const changed = new ExecutionCoordinator(f.projectDir, orchestrator.lifecycle, {
      ...options, productionRelease: releaseData(contract), executionProfile
    });
    await assert.rejects(changed.prepareExecution(null, PROBLEM), /pinned execution profile or operator contract changed since run admission/);
  }
  const unchanged = new ExecutionCoordinator(f.projectDir, orchestrator.lifecycle, {
    ...options, productionRelease: releaseData(f.contract), executionProfile
  });
  await assert.rejects(unchanged.prepareExecution(null, PROBLEM), /Isolated execution requires ASEF_RUNNER_IMAGE/);
  assert.equal(dispatched, 0);
});

test('public resume preserves the exact original statement before any production host or provider access', async t => {
  const f = fixture(t);
  let dispatched = 0;
  const orchestrator = new AutonomousOrchestrator(f.projectDir, {
    backend: 'direct-llm', trustedFixture: false, executorFn: async () => { dispatched++; throw new Error('Unexpected provider dispatch'); }
  });
  // Intent-only resume fixture: this checks the immutable public resume input,
  // not a claim that generation or deployment has already occurred.
  orchestrator.lifecycle.initializePipeline({ projectId: f.contract.projectId, problemStatement: PROBLEM, deploymentTarget: 'production' });
  const result = await orchestrator.resume({ problemStatement: PROBLEM + '\n' });
  assert.equal(result.success, false);
  assert.equal(result.releaseStatus, 'ADMISSION_REJECTED');
  assert.match(result.error, /Resume cannot change the original problemStatement/);
  assert.equal(orchestrator.lifecycle.getState().problemStatement, PROBLEM);
  assert.equal(dispatched, 0);
});

test('Linux public resume rejects coherently changed production authority while retaining real witnessed budget and original policy', { skip: LINUX_ONLY }, async t => {
  const remote = await witness(t);
  const f = fixture(t);
  environment(t, 'ASEF_RELEASE_DIR', f.releaseDir);
  environment(t, 'ASEF_RUNNER_IMAGE', undefined);
  let dispatched = 0;
  const options = { ...LIMITS, backend: 'direct-llm', trustedFixture: false, budgetCheckpoint: remote.config,
    executorFn: async () => { dispatched++; throw new Error('Unexpected provider dispatch'); } };
  const orchestrator = new AutonomousOrchestrator(f.projectDir, options);
  const controller = new ProductionRelease(f.projectDir, f.releaseDir);
  const coordinator = new ExecutionCoordinator(f.projectDir, orchestrator.lifecycle, {
    ...options, deploymentTarget: 'production', projectId: f.contract.projectId, productionRelease: controller
  });
  await assert.rejects(coordinator.prepareExecution(null, PROBLEM), /Isolated execution requires ASEF_RUNNER_IMAGE/);
  coordinator.metrics.admitRun(LIMITS);
  // Seed the resume handoff using real ledger and pipeline APIs; the runtime
  // preflight intentionally stopped before Docker. No production run is claimed.
  const savedProfile = JSON.parse(JSON.stringify(coordinator.executionProfile));
  orchestrator.lifecycle.initializePipeline({ projectId: f.contract.projectId, problemStatement: PROBLEM,
    deploymentTarget: 'production', runPolicy: { ...LIMITS, backend: 'direct-llm', executionKind: 'injected',
      executionBudgetVersion: 1, executionProfile: savedProfile } });
  for (const change of ['declaration', 'acceptance']) {
    const contract = structuredClone(f.contract);
    if (change === 'declaration') {
      contract.capabilityDeclaration.capabilities['static-assets'] = 'required';
      contract.capabilityDeclaration.requirementCapabilities['REQ-001'].push('static-assets');
    } else contract.cases.find(item => item.id === 'AC-GREET').expectedBody = 'changed greeting';
    f.writeContract(contract);
    const result = await orchestrator.resume();
    assert.equal(result.success, false);
    assert.equal(result.releaseStatus, 'ADMISSION_REJECTED');
    assert.match(result.error, /pinned execution profile or operator contract changed since run admission/);
    assert.deepEqual(orchestrator.lifecycle.getState().runPolicy.executionProfile, savedProfile);
    assert.equal(coordinator.metrics.executionBudget.read().metrics.tokens.totalTokens, 0);
    assert.equal(dispatched, 0);
  }
});

test('Linux ProductionRelease validates structured declarations and pins admission implementation, catalog and schema bytes', { skip: LINUX_ONLY }, t => {
  const f = fixture(t);
  const original = new ProductionRelease(f.projectDir, f.releaseDir);
  assert.equal(original.capabilityAdmission.admitted, true);
  assert.equal(original.capabilityAdmission.profileDigest, PROFILE_DIGEST);
  assert.equal(original.capabilityAdmission.schemaDigest, CAPABILITY_SCHEMA_DIGEST);
  const invalid = structuredClone(f.contract);
  invalid.capabilityDeclaration.capabilities['unclassified-capability'] = 'unknown';
  f.writeContract(invalid);
  assert.throws(() => new ProductionRelease(f.projectDir, f.releaseDir), /capability admission unknown.*unclassified-capability/s);
  f.writeContract(f.contract);

  // Intercept reads of one trusted input at a time, without modifying the shared
  // checkout. A byte change must invalidate controller policy even when parsed
  // JSON meaning is unchanged. This exercises the real constructor's policy pin.
  for (const target of [PROFILE_PATH, CAPABILITY_SCHEMA_PATH, require.resolve('../engine/planning/production-capability-admission')]) {
    const originalRead = fs.readFileSync;
    const patchedRead = t.mock.method(fs, 'readFileSync', (file, ...args) => {
      const content = originalRead(file, ...args);
      if (typeof file !== 'string' || path.resolve(file) !== path.resolve(target)) return content;
      return Buffer.isBuffer(content) ? Buffer.concat([content, Buffer.from('\n')]) : content + '\n';
    });
    try {
      const changed = new ProductionRelease(f.projectDir, f.releaseDir);
      assert.notEqual(changed.policyDigest, original.policyDigest, path.basename(target));
      assert.equal(changed.contractDigest, original.contractDigest);
    } finally { patchedRead.mock.restore(); }
  }
});
