const { HTTP_ONLY, fixtureCapabilityDeclaration } = require('./helpers/http-capability-fixture');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { RequirementsPlanner } = require('../engine/planning/requirements-planner');
const { ArchitecturePlanner } = require('../engine/planning/architecture-planner');
const { ContextBuilder } = require('../engine/planning/context-builder');
const { TaskDagPlanner } = require('../engine/planning/task-dag-planner');
const { TemplateRegistry } = require('../engine/registries/template-registry');
const { AutonomousOrchestrator, PIPELINE_STATES } = require('../engine/orchestrator/pipeline-manager');
const { ExecutionCoordinator } = require('../engine/orchestrator/execution-coordinator');
const { LifecycleController } = require('../engine/orchestrator/lifecycle-controller');
const { computeSourceTreeHash } = require('../cli/evidence-registry');

function workspace(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'asef-workflow-contract-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function contract(problemStatement = 'Build a Node.js greeting service without a database.') {
  const value = {
    profile: 'node-http-single-host-v1', projectId: 'workflow-test', environment: 'test-production',
    files: ['server.js', 'public/index.html'],
    requirements: [{ id: 'REQ-001', description: 'Respond to health and greeting requests.' }],
    cases: [
      { id: 'AC-HEALTH', requirementId: 'REQ-001', path: '/healthz', method: 'GET', status: 200, expectedBody: '{"status":"ok"}' },
      { id: 'AC-READY', requirementId: 'REQ-001', path: '/readyz', method: 'GET', status: 200, expectedBody: '{"ready":true}' },
      { id: 'AC-GREET', requirementId: 'REQ-001', path: '/', method: 'GET', status: 200, expectedBody: 'hello' }
    ],
    operators: { alice: { role: 'release-director', publicKey: 'operator-identity-must-not-enter-prompt' } }
  };
  value.capabilityDeclaration = fixtureCapabilityDeclaration({ contract: value, problemStatement, reviewedBy: 'alice',
    capabilities: HTTP_ONLY, requirementCapabilities: { 'REQ-001': ['http-request-response'] } });
  return value;
}

test('production admission preserves negated constraints and rejects unsupported capability requests', () => {
  assert.deepEqual(RequirementsPlanner.productionProfileBlockers(
    'Build a stateless Node.js greeting API without a database. No runtime secrets, queues or workers. Avoid Redis.'
  ), []);
  assert.match(RequirementsPlanner.productionProfileBlockers('Use PostgreSQL for durable application state.').join(), /database/);
  assert.match(RequirementsPlanner.productionProfileBlockers('Use runtime secrets for API keys.').join(), /secrets/);
  assert.match(RequirementsPlanner.productionProfileBlockers('Without a database, call the OpenAI external API.').join(), /outbound/);
  assert.match(RequirementsPlanner.productionProfileBlockers('No database, but use PostgreSQL.').join(), /database/);
});

test('public production workflow rejects unsupported requests before provider spending', async t => {
  let dispatched = 0;
  for (const request of [
    'Build a Node.js HTTP API using PostgreSQL.',
    'Build a Node.js HTTP API with runtime secrets and API keys.'
  ]) {
    const dir = workspace(t);
    const orchestrator = new AutonomousOrchestrator(dir, {
      backend: 'direct-llm', trustedFixture: false,
      executorFn: async () => { dispatched++; throw new Error('Provider must not be reached'); }
    });
    const result = await orchestrator.run({ projectId: 'unsupported', problemStatement: request, deploymentTarget: 'production' });
    assert.equal(result.success, false);
    assert.match(result.error, /node-http-single-host-v1 does not support/);
    assert.equal(result.metrics?.tokens.totalTokens || 0, 0);
    assert.equal(result.state.currentStageIndex, 0);
  }
  assert.equal(dispatched, 0);
});

test('stateless requirements and supporting tasks do not silently introduce a database', () => {
  const profile = RequirementsPlanner.analyzeProblemProfile('Must use Node.js for AI inference without a database. Avoid Redis.');
  const architecture = new ArchitecturePlanner().planArchitecture({ problemStatement: 'Must use Node.js for AI inference without a database. Avoid Redis.' });
  assert.ok(['modern-ts-fullstack', 'mern'].includes(architecture.selectedStack));
  const tasks = new TaskDagPlanner().buildExecutableDag({ profile, architecture });
  const files = tasks.flatMap(task => task.targetFiles);
  assert.ok(files.includes('src/inference.js'));
  assert.ok(!files.some(file => /(?:\/db\/|schema\.sql|migration|queue)/i.test(file)), JSON.stringify(files));
  const spec = RequirementsPlanner.synthesizeBaselineSpec('stateless', 'A stateless queue demonstration', {
    explicitNoDatabase: true, needsAcid: false, needsAsyncQueue: true
  });
  const ids = [...spec.matchAll(/^### \[(REQ-\d+)\]/gm)].map(match => match[1]);
  assert.equal(ids.length, new Set(ids).size, 'Generated requirement IDs must be unique');
  assert.doesNotMatch(spec, /persists state reliably|DB-verified/);
});

test('production blueprint and prompts convey the exact runtime and acceptance contract', t => {
  const dir = workspace(t);
  const approved = contract('Build a Node.js greeting API without a database.');
  const architecture = new ArchitecturePlanner({ templateRegistry: new TemplateRegistry() }).planArchitecture({
    problemStatement: 'Build a Node.js greeting API without a database.', deploymentTarget: 'production', productionContract: approved
  });
  assert.equal(architecture.blueprint.id, 'node-http-single-host-v1');
  assert.equal(architecture.blueprint.stack, 'nodejs-builtins');
  assert.ok(architecture.recommendedSkills.includes('nodejs-backend-engineering'));
  assert.ok(!architecture.recommendedSkills.includes('database-engineering'));
  assert.match(architecture.evaluation.decisionSummary, /Qualified Execution Profile/);
  const prompt = new ContextBuilder(dir, { productionContract: approved }).buildPrompt({
    stage: { index: 4, name: 'Implementation', id: '04' },
    task: { id: 'TASK-1', name: 'Greeting', targetFiles: ['server.js'], acceptance_ids: ['AC-GREET'] }
  });
  for (const value of ['node-http-single-host-v1', 'runtimeFiles', 'public/index.html', 'AC-GREET', 'expectedBody', 'hello']) assert.ok(prompt.includes(value), value);
  assert.doesNotMatch(prompt, /operator-identity-must-not-enter-prompt/);
  const oversized = { ...approved, requirements: [{ id: 'REQ-001', description: 'x'.repeat(8000) }] };
  oversized.capabilityDeclaration = fixtureCapabilityDeclaration({ contract: oversized,
    problemStatement: approved.capabilityDeclaration.problemStatement, reviewedBy: 'alice', capabilities: HTTP_ONLY,
    requirementCapabilities: { 'REQ-001': ['http-request-response'] } });
  assert.throws(() => new ContextBuilder(dir, { productionContract: oversized }).buildPrompt({ tokenBudget: 1000 }), /acceptance contract exceeds/);
});

test('production planning binds case IDs and rejects unapproved runtime outputs before execution', () => {
  const approved = contract();
  const planner = new TaskDagPlanner();
  const tasks = planner.buildExecutableDag({ productionContract: approved });
  assert.deepEqual(tasks.find(task => task.id === 'TASK-002').targetFiles, approved.files);
  assert.ok(tasks.find(task => task.id === 'TASK-003').acceptance_ids.includes('AC-GREET'));
  assert.ok(!tasks.flatMap(task => task.targetFiles).some(file => /database|schema\.sql|\.env/.test(file)));
  const altered = structuredClone(tasks);
  altered[1].targetFiles.push('src/unapproved.js');
  assert.throws(() => planner.validateProductionDag(altered, approved), /unapproved runtime file/);
  const unknown = structuredClone(tasks);
  unknown[1].acceptance_ids.push('AC-FABRICATED');
  assert.throws(() => planner.validateProductionDag(unknown, approved), /unknown acceptance case/);
  const traversal = structuredClone(tasks);
  traversal[2].targetFiles = ['tests/../unapproved.js'];
  assert.throws(() => planner.validateProductionDag(traversal, approved), /noncanonical file path/);
  const omitted = structuredClone(tasks).map(task => ({ ...task, acceptance_ids: [] }));
  assert.throws(() => planner.validateProductionDag(omitted, approved), /omits mandatory acceptance cases/);
});

test('normal planning persists acceptance IDs in its resumable Markdown handoff', async t => {
  const dir = workspace(t);
  const lifecycle = new LifecycleController(dir);
  lifecycle.initializePipeline({ projectId: 'workflow-test' });
  lifecycle.transition(PIPELINE_STATES.ANALYZING);
  lifecycle.transition(PIPELINE_STATES.ARCHITECTURE_READY);
  // The provider transport is deterministic; no model or deployment is claimed.
  const coordinator = new ExecutionCoordinator(dir, lifecycle, {
    backend: 'direct-llm', trustedFixture: false, executorFn: async () => ({ content: 'Use the approved service contract.', actualBackend: 'direct-llm', usage: { totalTokens: 50 } })
  });
  coordinator.productionRelease = { contract: contract() };
  coordinator.contextBuilder.productionContract = contract();
  const planned = await coordinator.runPlanning('Build a Node.js greeting service without a database.', {
    selectedStack: 'modern-ts-fullstack', profile: { explicitNoDatabase: true, needsAcid: false }, recommendedSkills: []
  }, new AbortController());
  const markdown = fs.readFileSync(path.join(dir, '03_implementation_plan.md'), 'utf8');
  assert.match(markdown, /Acceptance Cases:.*AC-GREET/);
  const restored = coordinator.dagPlanner.buildExecutableDag({ planMarkdown: markdown, productionContract: contract() });
  assert.deepEqual(restored.map(task => task.acceptance_ids), planned.map(task => task.acceptance_ids || []));
});

async function recoveryFixture(t, failureCode) {
  const dir = workspace(t);
  const orchestrator = new AutonomousOrchestrator(dir, { backend: 'direct-llm', trustedFixture: false });
  orchestrator.lifecycle.initializePipeline({ projectId: 'workflow-test', problemStatement: 'Build a Node.js greeting service without a database.', deploymentTarget: 'production' });
  // A resumable fixture needs authoritative handoffs, not an ahead snapshot.
  for (const [stage, state] of [PIPELINE_STATES.ANALYZING, PIPELINE_STATES.REQUIREMENTS_READY,
    PIPELINE_STATES.ARCHITECTURE_READY, PIPELINE_STATES.PLANNED, PIPELINE_STATES.EXECUTING].entries()) {
    orchestrator.lifecycle.transition(state, stage === 2 ? 'Selected stack: modern-ts-fullstack' : 'Fixture stage', stage);
    orchestrator.lifecycle.markStageCompleted(stage, ['fixture-stage-' + stage]);
  }
  orchestrator.lifecycle.transition(PIPELINE_STATES.OUTPUT_GENERATED);
  orchestrator.lifecycle.transition(PIPELINE_STATES.VERIFYING);
  orchestrator.lifecycle.markStageCompleted(5, ['05_verification_report.md']);
  orchestrator.lifecycle.transition(PIPELINE_STATES.VERIFIED);
  let releaseCalls = 0;
  const diagnostics = [];
  // This is a control-flow fault fixture. Docker and acceptance behavior are
  // qualified separately by production-release.integration.js.
  t.mock.method(orchestrator.lifecycle, 'isVerificationFresh', () => true);
  t.mock.method(ExecutionCoordinator.prototype, 'prepareExecution', function () {
    this.productionRelease = {
      contract: contract(), contractDigest: 'd'.repeat(64),
      release: async () => {
        releaseCalls++;
        if (releaseCalls === 1) {
          const error = new Error('Independent greeting case failed.');
          error.code = failureCode;
          error.acceptanceResults = [{ id: 'AC-GREET', requirementId: 'REQ-001', status: 500, passed: false }];
          throw error;
        }
        return { success: false, awaitingApproval: true, approvalId: 'approval-after-rework', reason: 'Approval required.' };
      }
    };
    this.archPlanner.productionContract = this.productionRelease.contract;
  });
  // Only the resumable rework state machine is under test here. Actual public
  // production admission and witnessed spending have separate integration tests.
  t.mock.method(orchestrator, '_admit', async function (_state, options) {
    const coordinator = new ExecutionCoordinator(dir, this.lifecycle, { ...options, deploymentTarget: 'none' });
    await coordinator.prepareExecution();
    coordinator.metrics.admitRun({ taskRetries: 1, maxReworkCycles: 1, tokenBudget: 500000, costBudgetUsd: 10, wallClockMs: 1800000 });
    this.activeExecutionBudget = coordinator.metrics;
    return { coordinator };
  });
  t.mock.method(ExecutionCoordinator.prototype, 'runImplementationAndVerification', async function (_problem, _arch, _tasks, options) {
    diagnostics.push(options.deploymentReworkDiagnostics);
    this.lifecycle.transition(PIPELINE_STATES.EXECUTING);
    this.lifecycle.transition(PIPELINE_STATES.OUTPUT_GENERATED);
    this.lifecycle.transition(PIPELINE_STATES.VERIFYING);
    this.lifecycle.transition(PIPELINE_STATES.VERIFIED);
    const current = this.lifecycle.getState();
    current.currentStageIndex = 6;
    this.lifecycle.saveState(current);
    return { success: true };
  });
  const result = await orchestrator.resume({ maxReworkCycles: 1 });
  return { result, diagnostics, releaseCalls };
}

test('resume control flow sends independent candidate failures through bounded rework and retains approval', async t => {
  const { result, diagnostics, releaseCalls } = await recoveryFixture(t, 'CANDIDATE_ACCEPTANCE_FAILED');
  assert.equal(releaseCalls, 2, result.error);
  assert.equal(diagnostics.length, 1);
  assert.match(diagnostics[0], /AC-GREET/);
  assert.equal(result.state.deploymentReworkCount, 1);
  assert.equal(result.awaitingApproval, true);
  assert.equal(result.approvalId, 'approval-after-rework');
  assert.equal(result.releaseStatus, 'APPROVAL_REQUIRED');
});

test('authority and recovery failures never trigger autonomous acceptance rework', async t => {
  const { result, diagnostics, releaseCalls } = await recoveryFixture(t, 'INVALID_OPERATOR_IDENTITY');
  assert.equal(releaseCalls, 1);
  assert.equal(diagnostics.length, 0);
  assert.equal(result.lifecycleState, PIPELINE_STATES.BLOCKED);
  assert.equal(result.releaseStatus, 'BLOCKED');
});

test('candidate rework survives interrupted verification without replaying failed code or resetting its cycle', async t => {
  const dir = workspace(t);
  const orchestrator = new AutonomousOrchestrator(dir, { trustedFixture: true, backend: 'mock' });
  orchestrator.lifecycle.initializePipeline({ projectId: 'rework-durability', deploymentTarget: 'none' });
  const initial = orchestrator.lifecycle.getState();
  initial.lifecycleState = PIPELINE_STATES.PLANNED;
  initial.currentStageIndex = 4;
  orchestrator.lifecycle.saveState(initial);
  orchestrator.lifecycle.transition(PIPELINE_STATES.EXECUTING);
  orchestrator.lifecycle.transition(PIPELINE_STATES.REWORK_REQUIRED, 'Earlier verification fixture failure', 4, { reworkKind: 'verification' });
  orchestrator.lifecycle.transition(PIPELINE_STATES.PLANNED);
  fs.writeFileSync(path.join(dir, '01_requirements_spec.md'), '### [REQ-001] Return the approved greeting.\n');
  const tasks = new TaskDagPlanner().parsePlanMarkdown('- [ ] **[TASK-01] Greeting**\n  - Prerequisites: None\n  - Files: server.js');
  const architecture = { selectedStack: 'modern-ts-fullstack', recommendedSkills: [] };
  let generated = 0;
  const execute = async () => ({
    isMock: false, actualBackend: 'fixture',
    content: '```filepath:server.js\nmodule.exports = ' + JSON.stringify(++generated === 1 ? 'failed-candidate' : 'corrected-candidate') + ';\n```'
  });
  function coordinatorFor(lifecycle, interrupt) {
    const coordinator = new ExecutionCoordinator(dir, lifecycle, { trustedFixture: true, backend: 'mock', executorFn: execute });
    coordinator.productionRelease = { contractDigest: 'd'.repeat(64) };
    // This fixture verifies replay/control flow. Docker HTTP acceptance remains
    // covered by production-release.integration.js, not this verifier double.
    coordinator.independentVerifier.verifyProject = async () => {
      if (interrupt) throw new Error('Controller interruption after durable task completion');
      return {
        passed: true, verifier: 'fixture', sourceTreeHash: computeSourceTreeHash(dir),
        checks: { tests: { command: 'fixture verifier', exitCode: 0, stdout: 'Fixture result' }, security: { critical: 0, high: 0 } }
      };
    };
    return coordinator;
  }
  const initialCoordinator = coordinatorFor(orchestrator.lifecycle, false);
  await initialCoordinator.runImplementationAndVerification('A greeting service.', architecture, tasks, { maxReworkCycles: 1 }, new AbortController());
  assert.equal(generated, 1);
  const pending = { kind: 'candidate-acceptance', cycle: 1, diagnostics: 'Independent AC-GREET failed.' };
  orchestrator.lifecycle.recordCandidateRework(pending);
  const firstOptions = { maxReworkCycles: 1 };
  orchestrator._restoreCandidateRework(pending, firstOptions);
  await assert.rejects(coordinatorFor(orchestrator.lifecycle, true).runImplementationAndVerification(
    'A greeting service.', architecture, tasks, firstOptions, new AbortController()
  ), /Controller interruption/);
  assert.equal(generated, 2, 'The rejected candidate must be regenerated in the new epoch.');
  fs.rmSync(path.join(dir, '.asef', 'pipeline-state.json'));
  for (const interrupt of [true, false]) {
    const resumed = new AutonomousOrchestrator(dir, { trustedFixture: true, backend: 'mock' });
    resumed.lifecycle.recoverIfInterrupted();
    const options = { maxReworkCycles: 1 };
    resumed._restoreCandidateRework(resumed.lifecycle.getState().pendingCandidateRework, options);
    assert.equal(resumed.lifecycle.getState().deploymentReworkCount, 1, 'A restart must not reset or increment the same cycle.');
    const operation = coordinatorFor(resumed.lifecycle, interrupt).runImplementationAndVerification(
      'A greeting service.', architecture, tasks, options, new AbortController()
    );
    if (interrupt) await assert.rejects(operation, /Controller interruption/);
    else assert.equal((await operation).success, true);
    assert.equal(generated, 2, 'Completed corrected tasks should be reused after a crash, not regenerated repeatedly.');
  }
  assert.equal(orchestrator.lifecycle.getState().pendingCandidateRework, undefined);
  assert.equal(orchestrator.lifecycle.getState().deploymentReworkCount, 1);
  assert.match(fs.readFileSync(path.join(dir, 'server.js'), 'utf8'), /corrected-candidate/);
  assert.equal(fs.existsSync(path.join(dir, 'Dockerfile')), false, 'Production verification must not generate an unused Dockerfile.');
  assert.throws(() => orchestrator._restoreCandidateRework({ ...pending, cycle: 2 }, { maxReworkCycles: 1 }), /durable cycle limit/);
  const reference = { profile: 'node-http-single-host-v1', artifactDigest: 'sha256:' + 'a'.repeat(64), environment: 'test', approvalId: 'APR-test', evidenceHmac: 'b'.repeat(64), url: 'http://127.0.0.1:3100' };
  orchestrator.lifecycle.recordReleaseReference(reference);
  fs.rmSync(path.join(dir, '.asef', 'pipeline-state.json'));
  const restored = new LifecycleController(dir);
  restored.recoverIfInterrupted();
  assert.equal(restored.getState().pendingCandidateRework, undefined);
  assert.equal(restored.getState().deploymentReworkCount, 1);
  assert.deepEqual(restored.getState().releaseReference, reference);
});

test('one orchestrator rejects concurrent operations and explicit resume refreshes cancellation', async t => {
  const dir = workspace(t);
  const orchestrator = new AutonomousOrchestrator(dir, { trustedFixture: true, backend: 'mock' });
  let entered;
  const started = new Promise(resolve => { entered = resolve; });
  let release;
  const hold = new Promise(resolve => { release = resolve; });
  let calls = 0;
  t.mock.method(orchestrator, '_executeFromState', async function (_state, options) {
    calls++;
    if (calls === 1) {
      this.lifecycle.transition(PIPELINE_STATES.ANALYZING);
      entered();
      await hold;
      return { cancelled: this.abortController.signal.aborted };
    }
    return { cancelled: this.abortController.signal.aborted, backend: options.backend, customOption: options.customOption };
  });
  const running = orchestrator.run({ projectId: 'cancellation', customOption: 'preserve-session-option' });
  await started;
  await assert.rejects(orchestrator.resume(), /already running/);
  orchestrator.cancel();
  release();
  assert.equal((await running).cancelled, true);
  const resumed = await orchestrator.resume();
  assert.equal(resumed.cancelled, false);
  assert.equal(resumed.backend, 'mock');
  assert.equal(resumed.customOption, 'preserve-session-option');
});
