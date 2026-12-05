const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');

const { EventStore } = require('../engine/persistence/event-store');
const { PipelineRepository, PIPELINE_STATES } = require('../engine/persistence/pipeline-repository');
const { TaskRepository } = require('../engine/persistence/task-repository');
const { LifecycleController } = require('../engine/orchestrator/lifecycle-controller');
const { AutonomousOrchestrator } = require('../engine/orchestrator/pipeline-manager');
const { AgentRegistry } = require('../engine/registries/agent-registry');
const { ToolRegistry } = require('../engine/registries/tool-registry');
const { ApprovalManager } = require('../engine/governance/approval-manager');
const { OPERATIONS } = require('../engine/governance/risk-classifier');
const { TaskRunner } = require('../engine/runtime/task-runner');
const { DeploymentManager } = require('../engine/deployment/deployment-manager');
const { executeInSandbox } = require('../cli/execution-sandbox');
const { ExternalBenchmarkEvaluator } = require('../benchmarks/external-evaluator');
const { runCleanRoomBenchmark } = require('../benchmarks/clean-room-runner');

function makeTmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('Adversarial Persistence: Empty Provenance Rejected, Mid-Stream Corruption Throws, Torn Tail Salvaged, HMAC Stops Chain Rewrite & Events Reconcile Snapshot', () => {
  const dir = makeTmpDir('asef-adv-evt-');
  try {
    const store = new EventStore(dir, { hmacKey: 'test-event-hmac-secret' });

    // Empty stream fails strict non-empty provenance check
    const emptyCheck = store.verifyIntegrity({ requireNonEmpty: true });
    assert.equal(emptyCheck.valid, false);
    assert.equal(emptyCheck.empty, true);

    store.append({ type: 'PIPELINE_CREATED', pipelineState: 'CREATED', stageIndex: 0, actor: 'orchestrator', payload: { projectId: 'adv-1' } });
    store.append({ type: 'STATE_ANALYZING', pipelineState: 'ANALYZING', stageIndex: 0, actor: 'orchestrator', payload: { reason: 'init' } });
    assert.equal(store.verifyIntegrity({ requireNonEmpty: true }).valid, true);

    // Torn incomplete trailing line after crash is tolerated gracefully
    fs.appendFileSync(store.eventsFile, '{"event_id":"TORN-LINE"', 'utf8');
    const salvaged = store.readAll();
    assert.equal(salvaged.length, 2);
    assert.equal(store.verifyIntegrity({ requireNonEmpty: true }).truncatedTrailingLine, true);

    // Mid-stream corruption (invalid line followed by another line) must NOT be ignored!
    fs.appendFileSync(store.eventsFile, '\n{"event_id":"EVT-99","sequence":2,"timestamp":"2026-01-01T00:00:00Z","type":"T","pipeline_state":"CREATED","actor":"a","payload":{}}\n', 'utf8');
    assert.throws(() => store.readAll(), /EventStore Corruption/i);
    assert.equal(store.verifyIntegrity().valid, false);

    // Clean HMAC-protected forgery check on fresh directory
    const dir2 = makeTmpDir('asef-adv-hmac-');
    try {
      const s2 = new EventStore(dir2, { hmacKey: 'secret-key-alpha' });
      s2.append({ type: 'PIPELINE_CREATED', pipelineState: 'CREATED', stageIndex: 0, actor: 'orchestrator', payload: { projectId: 'hmac-test' } });
      const lines = fs.readFileSync(s2.eventsFile, 'utf8').trim().split(/\r?\n/);
      const tampered = JSON.parse(lines[0]);
      tampered.hmac_signature = '0'.repeat(64);
      fs.writeFileSync(s2.eventsFile, JSON.stringify(tampered) + '\n', 'utf8');
      assert.equal(s2.verifyIntegrity({ requireNonEmpty: true }).valid, false);

      // Snapshot reconciliation from authoritative events.jsonl when state snapshot is deleted/stale
      const dir3 = makeTmpDir('asef-adv-reconcile-');
      try {
        const lc = new LifecycleController(dir3);
        lc.initializePipeline({ projectId: 'rec-demo' });
        lc.transition(PIPELINE_STATES.ANALYZING, 'step 1', 1);
        // Simulate crash wiping pipeline-state.json after events.jsonl was appended
        fs.rmSync(lc.pipelineRepo.stateFile);
        const rec = lc.recoverIfInterrupted();
        assert.equal(rec.recovered, true);
        assert.equal(lc.getState().lifecycleState, PIPELINE_STATES.PAUSED);
        assert.equal(lc.getState().pausedFromState, PIPELINE_STATES.ANALYZING);
      } finally {
        fs.rmSync(dir3, { recursive: true, force: true });
      }
    } finally {
      fs.rmSync(dir2, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Worker Lease Fencing: Atomic Claim Contention and Stale-Worker Write/Completion Rejection', async () => {
  const dir = makeTmpDir('asef-adv-fence-');
  try {
    const taskRepo = new TaskRepository(dir);
    taskRepo.upsertTask({ id: 'TASK-FENCE', status: 'READY', title: 'Write Core Module' });

    // Worker A claims with 25ms TTL (fenceToken = 1)
    const claimA = taskRepo.claimLease('TASK-FENCE', 'worker-a', 25);
    assert.equal(claimA.acquired, true);
    assert.equal(claimA.fenceToken, 1);

    // Worker B cannot claim while lease active
    const contentionB = taskRepo.claimLease('TASK-FENCE', 'worker-b', 5000);
    assert.equal(contentionB.acquired, false);

    // Wait for Worker A lease expiration and let Worker B reclaim (fenceToken = 2)
    await new Promise(r => setTimeout(r, 45));
    taskRepo.reclaimExpiredLeases();
    const claimB = taskRepo.claimLease('TASK-FENCE', 'worker-b', 5000);
    assert.equal(claimB.acquired, true);
    assert.equal(claimB.fenceToken, 2);

    // Slow Worker A attempts state mutation with stale fenceToken = 1 -> strictly rejected
    assert.throws(
      () => taskRepo.upsertTaskWithFence({ id: 'TASK-FENCE', status: 'COMPLETED' }, { workerId: 'worker-a', fenceToken: 1 }),
      /Fencing Violation/i
    );

    // Slow Worker A running inside TaskRunner attempting file write with stale fenceToken = 1 is blocked before disk write
    const toolReg = new ToolRegistry(dir, { agentRegistry: new AgentRegistry() });
    const runner = new TaskRunner({ taskRepository: taskRepo, maxRetries: 0 });
    const runnerRes = await runner.runTask(
      { id: 'TASK-FENCE', name: 'Fenced Write', assignedAgent: 'senior_builder', targetFiles: ['stale.js'] },
      async (_tk, runCtx) => {
        toolReg.writeArtifact('senior_builder', 'stale.js', 'module.exports = { stale: true };', {
          stageIndex: 4,
          leaseGuard: runCtx.leaseGuard
        });
        return { success: true, collectedFiles: ['stale.js'] };
      },
      { workerId: 'worker-a', fenceToken: claimA.fenceToken }
    );

    assert.equal(runnerRes.success, false);
    assert.match(runnerRes.error, /Stale Worker Rejected|fenceToken|owned by/i);
    assert.equal(fs.existsSync(path.join(dir, 'stale.js')), false, 'Stale worker must never write files after losing lease');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Stale Verification Rejection on Resume: Source Mutation After Stage 5 Forces Re-Verification', async () => {
  const dir = makeTmpDir('asef-adv-stale-resume-');
  try {
    let verifyStageRuns = 0;
    const orchestrator = new AutonomousOrchestrator(dir, {
      backend: 'mock',
      allowMockFallback: true,
      allowMockVerification: true,
      maxReworkCycles: 0
    });

    const first = await orchestrator.run({
      projectId: 'stale-resume-demo',
      problemStatement: 'Build a minimal API service',
      deploymentTarget: 'production',
      ephemeralSigningKey: true,
      dryRunDeployment: true
    });
    assert.equal(first.awaitingApproval, true);
    assert.equal(first.lifecycleState, PIPELINE_STATES.BLOCKED);
    const hashBeforeMutation = orchestrator.getStatus().verifiedSourceTreeHash;
    assert.ok(hashBeforeMutation);

    orchestrator.approve(first.approvalId, true, 'release-director');

    // Mutate source file AFTER Stage 5 verification while paused/blocked at Stage 6!
    fs.writeFileSync(path.join(dir, 'src', 'tampered.js'), 'module.exports = { patchedAfterVerify: true };\n', 'utf8');

    const second = await orchestrator.resume({
      deploymentTarget: 'production',
      ephemeralSigningKey: true,
      dryRunDeployment: true,
      executorFn: async ({ stage, task, priorContent }) => {
        if (stage && stage.index === 5) verifyStageRuns++;
        return { isMock: true, content: priorContent || 'OK' };
      }
    });

    assert.equal(second.success, true);
    assert.equal(second.lifecycleState, PIPELINE_STATES.COMPLETED);
    const events = new EventStore(dir).readAll();
    const staleEvents = events.filter(e => e.type === 'STALE_VERIFICATION_DETECTED');
    assert.ok(staleEvents.length >= 1, 'Expected STALE_VERIFICATION_DETECTED event when source mutated after Stage 5');
    assert.notEqual(second.state.verifiedSourceTreeHash, hashBeforeMutation, 'Verified hash must be updated after re-verification');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Adversarial Tool Isolation & Authenticated Approvals: Blocks Unknown Tools, Unregistered Agents, Self-Approval, Forged Tokens & Expired Grants', async () => {
  const dir = makeTmpDir('asef-adv-gov-');
  try {
    const secret = 'super-strong-operator-hmac-secret-key';
    const approvals = new ApprovalManager(dir, {
      projectId: 'gov-demo',
      approvalSecret: secret,
      requireAuthToken: true,
      autonomyMode: 'autonomous',
      approvalPolicy: 'risk-based'
    });
    const tools = new ToolRegistry(dir, {
      agentRegistry: new AgentRegistry(),
      governanceEngine: approvals
    });

    // 1. Unknown tool -> deny by default
    assert.throws(() => tools.authorize('senior_builder', 'arbitrary_shell_exec'), /Unknown tool/i);

    // 2. Unregistered / empty agent -> deny by default
    assert.throws(() => tools.authorize('rogue_external_bot', 'read_file', { relPath: 'README.md' }), /Unregistered agent/i);
    assert.throws(() => tools.authorize('', 'read_file', { relPath: 'README.md' }), /agent identity is required/i);

    // 3. Unauthorized tool grant -> blocked
    assert.throws(() => tools.authorize('requirements_analyst', 'run_tests', { command: 'npm test' }), /not authorized to invoke tool/i);

    // 4. Secret / .env / nested secret / .git / traversal / destructive & command-alias subprocess -> blocked
    assert.throws(() => tools.readFile('senior_builder', '.env'), /restricted|ACCESS_SECRETS|Protected Path/i);
    assert.throws(() => tools.readFile('senior_builder', 'config/.env'), /restricted|ACCESS_SECRETS|Protected Path/i);
    assert.throws(() => tools.readFile('senior_builder', '.git/config'), /restricted|ACCESS_SECRETS|Protected Path/i);
    assert.throws(() => tools.writeArtifact('senior_builder', '../../outside.js', 'bad'), /Path Traversal Blocked/i);
    assert.throws(() => tools.authorize('senior_builder', 'run_tests', { command: 'node -e "console.log(process.env)"' }), /denied by policy/i);
    assert.throws(() => tools.authorize('senior_builder', 'run_tests', { command: 'node -e "require(\'child_process\').execSync(\'id\')"' }), /denied by policy/i);
    assert.throws(() => tools.authorize('senior_builder', 'run_tests', { command: 'bash -c ls' }), /denied by policy/i);
    assert.throws(() => tools.authorize('senior_builder', 'run_tests', { command: 'DROP TABLE users' }), /denied by policy/i);

    // 5. Authenticated Approval, Separation of Duties & Expiry Enforcement
    const req1 = await approvals.checkOrRequestApproval(OPERATIONS.DEPLOY_PRODUCTION, {
      scopeKey: 'prod-1',
      ttlMs: 5000,
      summary: { authorAgents: ['senior_builder'], verifierAgentId: 'test_lead' }
    });
    assert.equal(req1.approved, false);
    assert.ok(req1.approvalId);

    // Author / verifier self-approval blocked
    assert.throws(() => approvals.resolveApproval(req1.approvalId, true, 'senior_builder'), /Separation of Duties/i);
    assert.throws(() => approvals.resolveApproval(req1.approvalId, true, 'test_lead'), /Separation of Duties/i);

    // Missing or invalid HMAC token blocked
    assert.throws(() => approvals.resolveApproval(req1.approvalId, true, 'alice.ops'), /Signed operator token required/i);
    assert.throws(() => approvals.resolveApproval(req1.approvalId, true, 'alice.ops', '', { token: '0'.repeat(64) }), /Invalid cryptographic approval token/i);

    // Valid token succeeds
    const validToken = ApprovalManager.signApprovalToken(secret, req1.approvalId, 'alice.ops', true);
    const resolved = approvals.resolveApproval(req1.approvalId, true, 'alice.ops', 'LGTM', { token: validToken, ttlMs: 15 });
    assert.equal(resolved.status, 'APPROVED');
    assert.equal(resolved.authenticated, true);

    // Expired grant cannot be reused
    await new Promise(r => setTimeout(r, 35));
    const afterExpiry = await approvals.checkOrRequestApproval(OPERATIONS.DEPLOY_PRODUCTION, { scopeKey: 'prod-1' });
    assert.equal(afterExpiry.approved, false, 'Expired approval must never be reused');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Deployment Rollback Verification: Failing Staging V2 Automatically Restores Healthy V1 and Verifies /healthz', async () => {
  const dir = makeTmpDir('asef-adv-rollback-');
  try {
    // 1. Deploy healthy V1 (runnable in both Docker container & local process fallback)
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'rb-demo', version: '1.0.0' }), 'utf8');
    fs.writeFileSync(path.join(dir, 'Dockerfile'), 'FROM node:20-alpine\nWORKDIR /app\nCOPY . .\nUSER node\nEXPOSE 3000\nCMD ["node", "server.js"]\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'server.js'), [
      "const http = require('http');",
      "const srv = http.createServer((req, res) => { res.writeHead(200); res.end('{\"status\":\"v1-ok\"}'); });",
      "srv.listen(parseInt(process.env.PORT || '3000', 10), '0.0.0.0');"
    ].join('\n'), 'utf8');

    const dm = new DeploymentManager(dir);
    const v1 = await dm.deployAndVerify({ projectId: 'rb-demo', target: 'staging' });
    assert.equal(v1.success, true);
    assert.equal(v1.record.status, 'HEALTHY');

    // 2. Deploy intentionally broken V2 that crashes on startup
    fs.writeFileSync(path.join(dir, 'server.js'), "throw new Error('Intentional V2 Crash');\n", 'utf8');
    const v2 = await dm.deployAndVerify({ projectId: 'rb-demo', target: 'staging' });
    assert.equal(v2.success, false);
    assert.equal(v2.record.status, 'ROLLED_BACK');
    assert.ok(v2.rollbackVerification, 'Expected rollbackVerification report');
    assert.equal(v2.rollbackVerification.attempted, true);
    assert.equal(v2.rollbackVerification.restored, true);
    assert.equal(v2.rollbackVerification.restoredDeploymentId, v1.record.deployment_id);
    assert.equal(v2.rollbackVerification.healthPassed, true);
    assert.equal(v2.rollbackVerification.workspaceRestored, true);
    assert.match(fs.readFileSync(path.join(dir, 'server.js'), 'utf8'), /v1-ok/, 'Workspace server.js must be restored to healthy V1 snapshot');

    // Cancellation signal terminates running sandboxed subprocess immediately
    const abortCtrl = new AbortController();
    setTimeout(() => abortCtrl.abort(), 120);
    const abortRes = await executeInSandbox('node -e "setInterval(function(){}, 10000)"', {
      projectDir: dir,
      timeoutMs: 10000,
      abortSignal: abortCtrl.signal
    });
    assert.equal(abortRes.passed, false);
    assert.match(abortRes.error || '', /aborted/i);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('3-Layer Evaluator Anti-Inflation: Filename-Only Stubs Fail and Mock Runs Classify Strictly as SIMULATION_PASS', async () => {
  const stubDir = makeTmpDir('asef-adv-stub-');
  try {
    // Minimal files with misleading names & empty event stream
    fs.writeFileSync(path.join(stubDir, 'package.json'), JSON.stringify({ name: 'fake', scripts: { test: 'node -e "process.exit(0)"' } }), 'utf8');
    fs.writeFileSync(path.join(stubDir, 'README.md'), '# Fake App', 'utf8');
    fs.writeFileSync(path.join(stubDir, 'Dockerfile'), 'FROM node:20\nUSER node\n', 'utf8');
    fs.writeFileSync(path.join(stubDir, '01_requirements_spec.md'), '### [REQ-001] Title\nGiven x When y Then z', 'utf8');
    fs.writeFileSync(path.join(stubDir, '02_tech_decision_record.md'), '# ADR', 'utf8');
    fs.writeFileSync(path.join(stubDir, '03_implementation_plan.md'), '# Plan', 'utf8');
    fs.mkdirSync(path.join(stubDir, 'src', 'db'), { recursive: true });
    fs.mkdirSync(path.join(stubDir, 'src', 'auth'), { recursive: true });
    fs.writeFileSync(path.join(stubDir, 'src', 'db', 'database.js'), 'module.exports = { initialized: true };', 'utf8');
    fs.writeFileSync(path.join(stubDir, 'src', 'auth', 'auth.js'), 'module.exports = { initialized: true };', 'utf8');

    const evalStub = await ExternalBenchmarkEvaluator.evaluate(stubDir, { suite: 'webhook-dispatch' });
    assert.equal(evalStub.passed, false);
    assert.equal(evalStub.classification, 'FAILED');
    assert.equal(evalStub.eventChainValid, false, 'Empty event stream must NOT validate as provenance');
    assert.equal(evalStub.layers.layer2_functional_behavioral.behavioral.score, 0, 'Filename-only stubs must earn 0 behavioral points');
    assert.ok(evalStub.totalScore < 50, `Expected low inflated-prevented score (<50), got ${evalStub.totalScore}`);
  } finally {
    fs.rmSync(stubDir, { recursive: true, force: true });
  }

  for (const suiteName of ['webhook-dispatch', 'standard-saas', 'ai-application']) {
    const simDir = makeTmpDir(`asef-adv-sim-${suiteName}-`);
    try {
      const simRep = await runCleanRoomBenchmark({
        suite: suiteName,
        backend: 'mock',
        allowMockFallback: true,
        allowMockVerification: true,
        targetDir: simDir,
        ephemeralSigningKey: true
      });
      assert.equal(simRep.externalEvaluation.classification, 'SIMULATION_PASS', `Suite ${suiteName} notes: ${JSON.stringify(simRep.externalEvaluation.notes)}`);
      assert.equal(simRep.externalEvaluation.isSimulation, true);
      assert.equal(simRep.externalEvaluation.productionGenerationPassed, false);
      assert.equal(simRep.externalEvaluation.totalScore, 100, `Suite ${suiteName} score: ${JSON.stringify(simRep.externalEvaluation.layers)}`);
    } finally {
      fs.rmSync(simDir, { recursive: true, force: true });
    }
  }
});
