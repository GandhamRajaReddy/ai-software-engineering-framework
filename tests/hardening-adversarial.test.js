const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');

const { EventStore } = require('../engine/persistence/event-store');
const { PostgresPersistenceAdapter } = require('../engine/persistence/persistence-adapter');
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
const { ProviderExecutionManager } = require('../cli/provider-execution-manager');
const { ExternalBenchmarkEvaluator } = require('../benchmarks/external-evaluator');
const { runCleanRoomBenchmark, runRecoveryBenchmark } = require('../benchmarks/clean-room-runner');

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

test('Worker Lease Fencing: Atomic Claim Contention and Stale-Worker Write/Completion Rejection', async t => {
  const dir = makeTmpDir('asef-adv-fence-');
  try {
    const taskRepo = new TaskRepository(dir);
    taskRepo.upsertTask({ id: 'TASK-FENCE', status: 'READY', title: 'Write Core Module' });

    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    // Worker A claims with 120ms TTL (fenceToken = 1)
    const claimA = taskRepo.claimLease('TASK-FENCE', 'worker-a', 120);
    assert.equal(claimA.acquired, true);
    assert.equal(claimA.fenceToken, 1);

    // Check both sides of expiry independently of filesystem latency.
    now = claimA.lease.expiresAtMs - 1;
    const contentionB = taskRepo.claimLease('TASK-FENCE', 'worker-b', 5000);
    assert.equal(contentionB.acquired, false);

    // At the exact deadline worker B can reclaim (fenceToken = 2).
    now = claimA.lease.expiresAtMs;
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
      trustedFixture: true,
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

    orchestrator.approve(first.approvalId, true, 'release-director', 'Approved production release', { role: 'release-director' });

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

    assert.equal(second.awaitingApproval, true);
    assert.equal(second.lifecycleState, PIPELINE_STATES.BLOCKED);
    assert.notEqual(second.approvalId, first.approvalId);
    assert.notEqual(second.state.verifiedSourceTreeHash, hashBeforeMutation);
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

    // Missing mandatory claims rejected at both sign and verify time; role policy enforced
    assert.throws(() => ApprovalManager.signApprovalToken(secret, req1.approvalId, 'alice.ops', true), /projectId, operation, scopeKey, role/i);
    const lowRoleTok = ApprovalManager.signApprovalToken(secret, req1.approvalId, 'alice.ops', true, {
      projectId: 'gov-demo', operation: OPERATIONS.DEPLOY_PRODUCTION, scopeKey: 'prod-1', role: 'operator'
    });
    assert.throws(() => approvals.resolveApproval(req1.approvalId, true, 'alice.ops', 'LGTM', { token: lowRoleTok }), /Role "operator" is not authorized/i);

    // Valid token with explicit scope + authorized role succeeds
    const validToken = ApprovalManager.signApprovalToken(secret, req1.approvalId, 'alice.ops', true, {
      projectId: 'gov-demo', operation: OPERATIONS.DEPLOY_PRODUCTION, scopeKey: 'prod-1', role: 'release-director', ttlMs: 60000
    });
    const resolved = approvals.resolveApproval(req1.approvalId, true, 'alice.ops', 'LGTM', { token: validToken, ttlMs: 15 });
    assert.equal(resolved.status, 'APPROVED');
    assert.equal(resolved.authenticated, true);

    // Unsigned callback self-asserting authenticated:true must never yield authenticated:true
    const cbUnsigned = new ApprovalManager(dir, {
      projectId: 'cb-proj',
      requireAuthToken: false,
      autonomyMode: 'autonomous',
      approvalPolicy: 'risk-based',
      onApprovalRequired: async () => ({ approved: true, approver: 'bob.ops', authenticated: true, role: 'release-director' })
    });
    const cbRes = await cbUnsigned.checkOrRequestApproval(OPERATIONS.DEPLOY_PRODUCTION, { scopeKey: 'prod-cb-1' });
    assert.equal(cbRes.approved, true);
    assert.equal(cbRes.authenticated, false, 'Callback without signed token must never self-assert authenticated=true');

    const cbStrict = new ApprovalManager(dir, {
      projectId: 'cb-proj',
      approvalSecret: secret,
      requireAuthToken: true,
      autonomyMode: 'autonomous',
      approvalPolicy: 'risk-based',
      onApprovalRequired: async () => ({ approved: true, approver: 'bob.ops', authenticated: true })
    });
    await assert.rejects(
      () => cbStrict.checkOrRequestApproval(OPERATIONS.DEPLOY_PRODUCTION, { scopeKey: 'prod-cb-2' }),
      /signed operator token/i
    );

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
      "const srv = http.createServer((req, res) => {",
      "  res.writeHead(200, { 'Content-Type': 'application/json' });",
      "  res.end(JSON.stringify(req.url === '/readyz' ? { ready: true } : { status: 'v1-ok' }));",
      "});",
      "srv.listen(parseInt(process.env.PORT || '3000', 10), '0.0.0.0');"
    ].join('\n'), 'utf8');

    const dm = new DeploymentManager(dir, { localOnly: true });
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
      assert.ok(simRep.telemetry && simRep.telemetry.finalSourceTreeHash, 'Expected secret-redacted telemetry block');
    } finally {
      // Windows can retain a handle briefly after the benchmark exits.
      fs.rmSync(simDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }
});

test('OS Multi-Process Contention: Parallel Worker Lease Claiming, Expiry Reclaim, Stale-Worker Rejection & Concurrent Event Appends', async () => {
  const dir = makeTmpDir('asef-adv-multiproc-');
  const repoRoot = path.resolve(__dirname, '..');
  const workers = [];
  let failure;
  const cleanupErrors = [];
  const waitForClose = worker => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Worker ${worker.child.pid || 'unstarted'} did not close after termination; retained ${dir}`)), 5000);
    worker.closedPromise.then(() => { clearTimeout(timer); resolve(); });
  });
  try {
    const taskRepo = new TaskRepository(dir);
    taskRepo.upsertTask({ id: 'TASK-MP', status: 'READY', title: 'Multi-process task' });

    const workerScript = path.join(dir, 'mp-worker.js');
    fs.writeFileSync(workerScript, [
      "const { TaskRepository } = require(" + JSON.stringify(path.join(repoRoot, 'engine', 'persistence', 'task-repository.js')) + ");",
      "const { EventStore } = require(" + JSON.stringify(path.join(repoRoot, 'engine', 'persistence', 'event-store.js')) + ");",
      "const dir = process.argv[2];",
      "const mode = process.argv[3];",
      "const workerId = process.argv[4];",
      "const repo = new TaskRepository(dir);",
      "const store = new EventStore(dir);",
      "if (mode === 'claim-hold') {",
      "  const ttl = parseInt(process.argv[5] || '1200', 10);",
      "  const claim = repo.claimLease('TASK-MP', workerId, ttl);",
      "  console.log(JSON.stringify(claim));",
      "} else if (mode === 'stale-write') {",
      "  const token = parseInt(process.argv[5], 10);",
      "  try {",
      "    repo.upsertTaskWithFence({ id: 'TASK-MP', status: 'COMPLETED' }, { workerId, fenceToken: token });",
      "    console.log(JSON.stringify({ staleAllowed: true }));",
      "    process.exit(0);",
      "  } catch (e) {",
      "    console.log(JSON.stringify({ staleBlocked: true, error: e.message }));",
      "    process.exit(0);",
      "  }",
      "} else if (mode === 'append-events') {",
      "  for (let i = 0; i < 12; i++) {",
      "    store.append({ type: 'MP_TICK', pipelineState: 'EXECUTING', stageIndex: 4, actor: workerId, payload: { i } });",
      "  }",
      "  console.log('APPEND_OK');",
      "}"
    ].join('\n'), 'utf8');

    const runProc = (args) => new Promise((resolve, reject) => {
      const ch = spawn(process.execPath, [workerScript, dir, ...args], { cwd: dir, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      let markClosed;
      const worker = { child: ch, closed: false, closedPromise: new Promise(done => { markClosed = done; }) };
      workers.push(worker);
      let out = '';
      let err = '';
      let workerError;
      let closeDeadline;
      const timeout = setTimeout(() => {
        workerError = new Error(`Worker ${args.join(' ')} exceeded its 15-second deadline.`);
        try { ch.kill('SIGKILL'); } catch (error) { workerError.cause = error; }
        closeDeadline = setTimeout(() => reject(workerError), 5000);
      }, 15000);
      ch.stdout.on('data', d => { out += d.toString(); });
      ch.stderr.on('data', d => { err += d.toString(); });
      ch.on('error', error => { workerError = error; });
      ch.on('close', (code, signal) => {
        worker.closed = true;
        clearTimeout(timeout);
        clearTimeout(closeDeadline);
        markClosed();
        if (workerError) reject(workerError);
        else if (code !== 0) reject(new Error(`Worker ${args.join(' ')} exited ${code} (${signal || 'no signal'}): ${err}`));
        else resolve(out.trim());
      });
    });
    const runTogether = async batches => {
      // Join every child even when another fails, so cleanup cannot race a
      // sibling that still holds this directory as its Windows working directory.
      const results = await Promise.allSettled(batches.map(runProc));
      const errors = results.filter(result => result.status === 'rejected').map(result => result.reason);
      if (errors.length === 1) throw errors[0];
      if (errors.length) throw new AggregateError(errors, 'Concurrent fixture workers failed.');
      return results.map(result => result.value);
    };

    // 1. Two independent OS processes race to claim TASK-MP simultaneously
    const [outA, outB] = await runTogether([
      ['claim-hold', 'proc-worker-1'],
      ['claim-hold', 'proc-worker-2']
    ]);
    const claim1 = JSON.parse(outA);
    const claim2 = JSON.parse(outB);
    assert.equal([claim1.acquired, claim2.acquired].filter(Boolean).length, 1, 'Exactly one OS process must acquire the lease');
    const winner = claim1.acquired ? { id: 'proc-worker-1', token: claim1.fenceToken } : { id: 'proc-worker-2', token: claim2.fenceToken };
    const loserId = winner.id === 'proc-worker-1' ? 'proc-worker-2' : 'proc-worker-1';

    // 2. Let winner lease expire, loser process reclaims with bumped fenceToken
    await new Promise(r => setTimeout(r, 1350));
    taskRepo.reclaimExpiredLeases();
    const reclaimOut = JSON.parse(await runProc(['claim-hold', loserId]));
    assert.equal(reclaimOut.acquired, true);
    assert.ok(reclaimOut.fenceToken > winner.token);

    // 3. Stale winning process tries to mutate task in a separate OS process -> rejected
    const staleRes = JSON.parse(await runProc(['stale-write', winner.id, String(winner.token)]));
    assert.equal(staleRes.staleBlocked, true);
    assert.match(staleRes.error, /Fencing Violation/i);

    // 4. Two concurrent OS processes append 12 events each (24 total) -> valid hash chain 0..23
    const [a1, a2] = await runTogether([
      ['append-events', 'evt-proc-1'],
      ['append-events', 'evt-proc-2']
    ]);
    assert.equal(a1, 'APPEND_OK');
    assert.equal(a2, 'APPEND_OK');
    const chain = new EventStore(dir).verifyIntegrity({ requireNonEmpty: true });
    assert.equal(chain.valid, true, chain.reason);
    assert.equal(chain.eventCount, 24);
  } catch (error) {
    failure = error;
  } finally {
    for (const worker of workers.filter(item => !item.closed)) {
      try { worker.child.kill('SIGKILL'); } catch (error) { cleanupErrors.push(error); }
    }
    const shutdowns = await Promise.allSettled(workers.map(waitForClose));
    cleanupErrors.push(...shutdowns.filter(result => result.status === 'rejected').map(result => result.reason));
    if (workers.every(worker => worker.closed)) {
      // Retry transient Windows handle release only after all actual close events.
      try { await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
      catch (error) { cleanupErrors.push(error); }
    }
  }
  if (failure && cleanupErrors.length) throw new AggregateError([failure, ...cleanupErrors], 'Multi-process fixture failed and cleanup also failed.', { cause: failure });
  if (failure) throw failure;
  if (cleanupErrors.length) throw new AggregateError(cleanupErrors, 'Multi-process fixture cleanup failed.');
});

test('Crash-Injection Reconciliation: Chronological Event Replay Reconciles Stale Snapshots and Post-Verification Invalidations', () => {
  const dir = makeTmpDir('asef-adv-crash-boundary-');
  try {
    const lc = new LifecycleController(dir);
    lc.initializePipeline({ projectId: 'crash-boundary' });
    lc.transition(PIPELINE_STATES.ANALYZING, 'stage 0', 0);
    lc.markStageCompleted(0, ['00_problem_statement.md']);
    lc.transition(PIPELINE_STATES.REQUIREMENTS_READY, 'stage 1', 1);
    lc.markStageCompleted(1, ['01_requirements_spec.md']);
    lc.transition(PIPELINE_STATES.ARCHITECTURE_READY, 'Selected stack: modern-ts-fullstack', 2);

    // Save stale snapshot BEFORE Stage 2 & Stage 5 events, then simulate crash after writing EventStore
    const staleSnapshot = JSON.parse(fs.readFileSync(lc.pipelineRepo.stateFile, 'utf8'));
    lc.markStageCompleted(2, ['02_tech_decision_record.md']);
    lc.transition(PIPELINE_STATES.PLANNED, 'planned', 3);
    lc.markStageCompleted(3, ['03_implementation_plan.md']);
    lc.transition(PIPELINE_STATES.EXECUTING, 'exec', 4);
    lc.markStageCompleted(4, ['server.js']);
    lc.transition(PIPELINE_STATES.OUTPUT_GENERATED, 'out', 4);
    lc.transition(PIPELINE_STATES.VERIFYING, 'verify', 5);
    lc.markStageCompleted(5, ['05_verification_report.md']);
    lc.transition(PIPELINE_STATES.VERIFIED, 'verified', 5);
    lc.invalidateStaleVerification('Injected mutation prior to snapshot write');

    // Overwrite pipeline-state.json back to old stale snapshot -> crash boundary before snapshot flush
    fs.writeFileSync(lc.pipelineRepo.stateFile, JSON.stringify(staleSnapshot, null, 2), 'utf8');

    const freshController = new LifecycleController(dir);
    const rec = freshController.recoverIfInterrupted();
    const reconciledState = freshController.getState();
    assert.equal(reconciledState.stages[2].status, 'COMPLETED');
    assert.equal(reconciledState.stages[4].status, 'COMPLETED');
    // Chronological STALE_VERIFICATION_DETECTED after Stage 5 handoff MUST invalidate Stage 5
    assert.equal(reconciledState.stages[5].status, 'PENDING');
    assert.equal(reconciledState.verifiedSourceTreeHash, null);
    assert.equal(reconciledState.selectedStack, 'modern-ts-fullstack');
    assert.equal(reconciledState.currentStageIndex, 4);
    assert.equal(typeof rec.recovered, 'boolean');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('PostgresPersistenceAdapter End-to-End ACID Transactions: Row-Lock Contention, Reclaim, Fence Violation & Pipeline/Event Storage', async () => {
  // Faithful ACID row-locking Pool implementation verifying exact SQL paths, FOR UPDATE, & rollback
  function createAcidPgPoolHarness() {
    const tables = { pipelines: new Map(), events: [], leases: new Map() };
    let lockChain = Promise.resolve();

    class Client {
      constructor() { this.snapshot = null; this.inTx = false; this.releaseLock = null; }
      async query(sql, params = []) {
        const s = sql.trim();
        if (s === 'BEGIN') {
          let acquired;
          const prev = lockChain;
          lockChain = new Promise(res => { acquired = res; });
          await prev;
          this.releaseLock = acquired;
          this.inTx = true;
          this.snapshot = {
            pipelines: new Map(tables.pipelines),
            events: tables.events.map(e => ({ ...e })),
            leases: new Map(Array.from(tables.leases.entries()).map(([k, v]) => [k, { ...v }]))
          };
          return { rows: [] };
        }
        if (s === 'COMMIT') {
          this.inTx = false;
          this.snapshot = null;
          if (this.releaseLock) { const fn = this.releaseLock; this.releaseLock = null; fn(); }
          return { rows: [] };
        }
        if (s === 'ROLLBACK') {
          if (this.inTx && this.snapshot) {
            tables.pipelines = this.snapshot.pipelines;
            tables.events = this.snapshot.events;
            tables.leases = this.snapshot.leases;
          }
          this.inTx = false;
          this.snapshot = null;
          if (this.releaseLock) { const fn = this.releaseLock; this.releaseLock = null; fn(); }
          return { rows: [] };
        }
        if (/CREATE TABLE IF NOT EXISTS/i.test(s)) return { rows: [] };
        if (/SELECT project_id FROM asef_pipelines/i.test(s)) {
          const row = tables.pipelines.get(params[0]);
          return { rows: row ? [{ project_id: params[0] }] : [] };
        }
        if (/INSERT INTO asef_pipelines/i.test(s)) {
          tables.pipelines.set(params[0], { project_id: params[0], lifecycle_state: params[1], current_stage_index: params[2], state_json: params[3] });
          return { rows: [] };
        }
        if (/SELECT state_json FROM asef_pipelines/i.test(s)) {
          const r = tables.pipelines.get(params[0]);
          return { rows: r ? [{ state_json: r.state_json }] : [] };
        }
        if (/FROM asef_events WHERE project_id = \$1 AND idempotency_key/i.test(s)) {
          const match = tables.events.find(e => e.project_id === params[0] && e.idempotency_key === params[1]);
          return { rows: match ? [match] : [] };
        }
        if (/SELECT sequence, event_hash FROM asef_events/i.test(s)) {
          const list = tables.events.filter(e => e.project_id === params[0]).sort((a, b) => b.sequence - a.sequence);
          return { rows: list.length ? [list[0]] : [] };
        }
        if (/INSERT INTO asef_events/i.test(s)) {
          if (/ON CONFLICT \(event_id\) DO NOTHING/i.test(s) && tables.events.some(e => e.event_id === params[2])) {
            return { rows: [] };
          }
          const dupSeq = tables.events.some(e => e.project_id === params[0] && e.sequence === params[1]);
          if (dupSeq) throw new Error('duplicate key value violates unique constraint "asef_events_project_id_sequence_key"');
          tables.events.push({
            project_id: params[0], sequence: params[1], event_id: params[2], type: params[3],
            pipeline_state: params[4], stage_index: params[5], task_id: params[6], actor: params[7],
            idempotency_key: params[8], prev_hash: params[9], event_hash: params[10], hmac_signature: params[11], payload: params[12],
            event_record: params[13], created_at: params[14]
          });
          return { rows: [] };
        }
        if (/FROM asef_events WHERE project_id = \$1 ORDER BY sequence ASC/i.test(s)) {
          return { rows: tables.events.filter(e => e.project_id === params[0]).sort((a, b) => a.sequence - b.sequence) };
        }
        if (/SELECT pg_advisory_xact_lock/i.test(s)) {
          return { rows: [] };
        }
        if (/SELECT owner, fence_token, expires_at[\s\S]*FROM asef_task_leases/i.test(s)) {
          const key = `${params[0]}::${params[1]}`;
          const r = tables.leases.get(key);
          return { rows: r ? [r] : [] };
        }
        if (/INSERT INTO asef_task_leases[\s\S]*ON CONFLICT[\s\S]*DO NOTHING/i.test(s)) {
          const key = `${params[0]}::${params[1]}`;
          if (!tables.leases.has(key)) {
            tables.leases.set(key, { project_id: params[0], task_id: params[1], owner: null, fence_token: 0, expires_at: null, status: 'READY', task_json: null });
          }
          return { rows: [] };
        }
        if (/UPDATE asef_task_leases\s+SET owner = \$3/i.test(s)) {
          const key = `${params[0]}::${params[1]}`;
          const prev = tables.leases.get(key) || {};
          tables.leases.set(key, { ...prev, project_id: params[0], task_id: params[1], owner: params[2], fence_token: params[3], expires_at: params[4], status: 'RUNNING' });
          return { rows: [] };
        }
        if (/UPDATE asef_task_leases\s+SET status = \$3/i.test(s)) {
          const key = `${params[0]}::${params[1]}`;
          const prev = tables.leases.get(key) || {};
          tables.leases.set(key, { ...prev, status: params[2], task_json: params[3] });
          return { rows: [] };
        }
        if (/INSERT INTO asef_task_leases[\s\S]*DO UPDATE SET owner/i.test(s)) {
          const key = `${params[0]}::${params[1]}`;
          tables.leases.set(key, { project_id: params[0], task_id: params[1], owner: params[2], fence_token: params[3], expires_at: params[4], status: 'RUNNING', task_json: null });
          return { rows: [] };
        }
        if (/INSERT INTO asef_task_leases[\s\S]*DO UPDATE SET status/i.test(s)) {
          const key = `${params[0]}::${params[1]}`;
          const prev = tables.leases.get(key) || {};
          tables.leases.set(key, { ...prev, project_id: params[0], task_id: params[1], owner: params[2], fence_token: params[3], expires_at: params[4], status: params[5], task_json: params[6] });
          return { rows: [] };
        }
        if (/UPDATE asef_task_leases[\s\S]*SET owner = NULL/i.test(s)) {
          const reclaimed = [];
          for (const [k, v] of tables.leases.entries()) {
            if (v.project_id === params[0] && v.owner && Number(v.expires_at) <= Number(params[1])) {
              v.owner = null;
              if (v.status === 'RUNNING' || v.status === 'VERIFYING') v.status = 'READY';
              tables.leases.set(k, v);
              reclaimed.push({ task_id: v.task_id, fence_token: v.fence_token });
            }
          }
          return { rows: reclaimed };
        }
        return { rows: [] };
      }
      release() {
        if (this.releaseLock) { const fn = this.releaseLock; this.releaseLock = null; fn(); }
      }
    }
    return {
      connect: async () => new Client(),
      query: async (sql, params) => { const c = new Client(); try { return await c.query(sql, params); } finally { c.release(); } }
    };
  }

  const adapter = new PostgresPersistenceAdapter('.', { pool: createAcidPgPoolHarness() });
  await adapter.ensureSchema();

  // Pipeline state save/load
  await adapter.savePipelineStateTransactional('pg-proj', { lifecycleState: 'EXECUTING', currentStageIndex: 4 });
  const loadedState = await adapter.loadPipelineState('pg-proj');
  assert.equal(loadedState.lifecycleState, 'EXECUTING');

  // Event append + idempotency
  const e0 = await adapter.appendEventTransactional('pg-proj', { type: 'PIPELINE_CREATED', pipelineState: 'CREATED', idempotencyKey: 'init-1' });
  const e0Dup = await adapter.appendEventTransactional('pg-proj', { type: 'PIPELINE_CREATED', pipelineState: 'CREATED', idempotencyKey: 'init-1' });
  assert.equal(e0.duplicate, false);
  assert.equal(e0Dup.duplicate, true);
  const events = await adapter.readEvents('pg-proj');
  assert.equal(events.length, 1);

  // Concurrent workers racing claimLeaseTransactional
  const [r1, r2] = await Promise.all([
    adapter.claimLeaseTransactional('pg-proj', 'TASK-PG', 'pg-w1', 40),
    adapter.claimLeaseTransactional('pg-proj', 'TASK-PG', 'pg-w2', 5000)
  ]);
  assert.equal([r1.acquired, r2.acquired].filter(Boolean).length, 1);
  const pgWinner = r1.acquired ? { id: 'pg-w1', token: r1.fenceToken } : { id: 'pg-w2', token: r2.fenceToken };
  const pgLoser = pgWinner.id === 'pg-w1' ? 'pg-w2' : 'pg-w1';

  await new Promise(r => setTimeout(r, 60));
  const reclaimed = await adapter.reclaimExpiredLeasesTransactional('pg-proj');
  assert.equal(reclaimed.length, 1);

  const rNew = await adapter.claimLeaseTransactional('pg-proj', 'TASK-PG', pgLoser, 5000);
  assert.equal(rNew.acquired, true);
  assert.ok(rNew.fenceToken > pgWinner.token);

  await assert.rejects(
    () => adapter.upsertTaskWithFenceTransactional('pg-proj', { id: 'TASK-PG', status: 'COMPLETED' }, { workerId: pgWinner.id, fenceToken: pgWinner.token }),
    /Fencing Violation/i
  );
  const okUpdate = await adapter.upsertTaskWithFenceTransactional('pg-proj', { id: 'TASK-PG', status: 'COMPLETED' }, { workerId: pgLoser, fenceToken: rNew.fenceToken });
  assert.equal(okUpdate.status, 'COMPLETED');

  // Orchestrator end-to-end integration using createPersistenceAdapter({ adapterType: 'postgres', pool })
  const { createPersistenceAdapter } = require('../engine/persistence/persistence-adapter');
  const pgPool = createAcidPgPoolHarness();
  const dirA = makeTmpDir('asef-pg-orch-a-');
  const dirB = makeTmpDir('asef-pg-orch-b-');
  try {
    const adapterCheck = createPersistenceAdapter(dirA, { adapterType: 'postgres', pool: pgPool });
    assert.equal(adapterCheck.kind, 'postgresql');
    const orchA = new AutonomousOrchestrator(dirA, {
      trustedFixture: true,
      backend: 'mock',
      allowMockFallback: true,
      allowMockVerification: true,
      adapterType: 'postgres',
      pool: pgPool
    });
    const orchRes = await orchA.run({
      projectId: 'pg-orch-sim',
      problemStatement: 'Build a minimal REST API service',
      deploymentTarget: 'staging',
      ephemeralSigningKey: true,
      dryRunDeployment: true
    });
    assert.equal(orchRes.success, true);
    assert.equal(orchRes.lifecycleState, PIPELINE_STATES.COMPLETED);

    const orchB = new AutonomousOrchestrator(dirB, {
      trustedFixture: true,
      backend: 'mock',
      allowMockFallback: true,
      allowMockVerification: true,
      adapterType: 'postgres',
      pool: pgPool
    });
    await orchB.lifecycle.syncFromAdapter('pg-orch-sim');
    assert.equal(orchB.getStatus().lifecycleState, PIPELINE_STATES.COMPLETED);
    const pgEvs = await orchB.lifecycle.adapter.readEvents('pg-orch-sim');
    assert.ok(pgEvs.some(e => e.type === 'STATE_COMPLETED'));
  } finally {
    fs.rmSync(dirA, { recursive: true, force: true });
    fs.rmSync(dirB, { recursive: true, force: true });
  }
});

test('Claim-Bound Single-Use Approval Tokens & CLI Secret Isolation + Full Process-Tree Cancellation', async () => {
  const dir = makeTmpDir('asef-adv-claim-tree-');
  try {
    const secret = 'claim-bound-operator-secret-key';
    const approvals = new ApprovalManager(dir, {
      projectId: 'claim-proj',
      approvalSecret: secret,
      requireAuthToken: true,
      autonomyMode: 'autonomous',
      approvalPolicy: 'risk-based'
    });

    const req = await approvals.checkOrRequestApproval(OPERATIONS.DEPLOY_PRODUCTION, { scopeKey: 'prod-eu' });
    // Token bound to WRONG projectId rejected
    const wrongProjTok = ApprovalManager.signApprovalToken(secret, req.approvalId, 'op.alice', true, {
      projectId: 'other-proj', operation: OPERATIONS.DEPLOY_PRODUCTION, scopeKey: 'prod-eu', role: 'release-director'
    });
    assert.throws(() => approvals.resolveApproval(req.approvalId, true, 'op.alice', '', { token: wrongProjTok }), /projectId/i);

    // Token bound to WRONG operation rejected
    const wrongOpTok = ApprovalManager.signApprovalToken(secret, req.approvalId, 'op.alice', true, {
      projectId: 'claim-proj', operation: OPERATIONS.DEPLOY_STAGING, scopeKey: 'prod-eu', role: 'release-director'
    });
    assert.throws(() => approvals.resolveApproval(req.approvalId, true, 'op.alice', '', { token: wrongOpTok }), /operation/i);

    // Expired token rejected
    const expTok = ApprovalManager.signApprovalToken(secret, req.approvalId, 'op.alice', true, {
      projectId: 'claim-proj', operation: OPERATIONS.DEPLOY_PRODUCTION, scopeKey: 'prod-eu', role: 'release-director', ttlMs: -10
    });
    assert.throws(() => approvals.resolveApproval(req.approvalId, true, 'op.alice', '', { token: expTok }), /expired/i);

    // Valid claim-bound token succeeds ONCE, replay with same jti blocked
    const goodTok = ApprovalManager.signApprovalToken(secret, req.approvalId, 'op.alice', true, {
      projectId: 'claim-proj', operation: OPERATIONS.DEPLOY_PRODUCTION, scopeKey: 'prod-eu', role: 'release-director', ttlMs: 60000
    });
    const resolved = approvals.resolveApproval(req.approvalId, true, 'op.alice', 'Ship', { token: goodTok });
    assert.equal(resolved.authenticated, true);
    assert.equal(resolved.approverRole, 'release-director');
    assert.throws(() => approvals.resolveApproval(req.approvalId, true, 'op.alice', 'Replay', { token: goodTok }), /replay rejected/i);

    // Scrubbing verifies CLI provider sub-environment strips ASEF internal signing/approval secrets
    const { sanitizeEnvironment } = require('../cli/execution-sandbox');
    const scrubbedCliEnv = sanitizeEnvironment({
      PATH: process.env.PATH,
      ASEF_APPROVAL_SECRET: 'top-secret',
      ASEF_EVENT_HMAC_KEY: 'hmac-secret',
      ASEF_SIGNING_KEY: 'priv-key',
      ANTHROPIC_API_KEY: 'sk-ant-test'
    }, ['ANTHROPIC_API_KEY']);
    assert.equal(scrubbedCliEnv.ASEF_APPROVAL_SECRET, undefined);
    assert.equal(scrubbedCliEnv.ASEF_EVENT_HMAC_KEY, undefined);
    assert.equal(scrubbedCliEnv.ASEF_SIGNING_KEY, undefined);
    assert.equal(scrubbedCliEnv.ANTHROPIC_API_KEY, 'sk-ant-test');

    // Cross-platform full process-tree cancellation kills nested grandchild process
    const pidFile = path.join(dir, 'grandchild.pid');
    const childScript = path.join(dir, 'gc.js');
    const parentScript = path.join(dir, 'parent.js');
    fs.writeFileSync(childScript, `const fs = require('fs'); fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(function(){}, 10000);`, 'utf8');
    fs.writeFileSync(parentScript, `const { spawn } = require('child_process'); spawn(process.execPath, [${JSON.stringify(childScript)}], { stdio: 'ignore' }); setInterval(function(){}, 10000);`, 'utf8');

    const ctrl = new AbortController();
    const waitPid = new Promise((resolve) => {
      const iv = setInterval(() => {
        if (fs.existsSync(pidFile)) {
          const rawPid = fs.readFileSync(pidFile, 'utf8').trim();
          if (/^\d+$/.test(rawPid)) {
            clearInterval(iv);
            ctrl.abort();
            resolve(parseInt(rawPid, 10));
          }
        }
      }, 40);
    });

    const treePromise = executeInSandbox('node parent.js', { projectDir: dir, timeoutMs: 15000, abortSignal: ctrl.signal });
    const [gcPid, sandboxRes] = await Promise.all([waitPid, treePromise]);
    await new Promise(r => setTimeout(r, 250));
    assert.equal(sandboxRes.passed, false);
    assert.match(sandboxRes.error || '', /aborted/i);
    let gcAlive = true;
    try { process.kill(gcPid, 0); } catch (e) { gcAlive = false; }
    if (gcAlive && process.platform === 'linux') {
      // A container init may leave a dead process as a zombie until it reaps the exit status.
      const status = fs.readFileSync(`/proc/${gcPid}/stat`, 'utf8');
      gcAlive = status.slice(status.lastIndexOf(')') + 2, status.lastIndexOf(')') + 3) !== 'Z';
    }
    assert.equal(gcAlive, false, `Grandchild PID ${gcPid} must be terminated on cancellation`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('Release Compatibility Rollback, Deployment-to-Rework Loop & Clean-Room Recovery Benchmark', async () => {
  // 1. Release-level rollback flags V2 schema & env contract modifications while cleaning stray V2 files
  const rbDir = makeTmpDir('asef-adv-rb-compat-');
  try {
    fs.writeFileSync(path.join(rbDir, 'package.json'), JSON.stringify({ name: 'compat-app', version: '1.0.0' }), 'utf8');
    fs.writeFileSync(path.join(rbDir, 'Dockerfile'), 'FROM node:20-alpine\nWORKDIR /app\nCOPY . .\nUSER node\nEXPOSE 3000\nCMD ["node", "server.js"]\n', 'utf8');
    fs.writeFileSync(path.join(rbDir, '.env.example'), 'PORT=3000\nDB_URL=postgres://localhost/db\n', 'utf8');
    fs.mkdirSync(path.join(rbDir, 'db'), { recursive: true });
    fs.writeFileSync(path.join(rbDir, 'db', 'schema.sql'), 'CREATE TABLE items (id INT PRIMARY KEY);\n', 'utf8');
    fs.writeFileSync(path.join(rbDir, 'server.js'), "const http=require('http');http.createServer((q,s)=>{s.writeHead(200);s.end('{\"status\":\"ok\"}');}).listen(parseInt(process.env.PORT||'3000',10),'0.0.0.0');", 'utf8');

    const dm = new DeploymentManager(rbDir, { localOnly: true });
    const v1 = await dm.deployAndVerify({ projectId: 'compat-app', target: 'staging' });
    assert.equal(v1.success, true);

    // Mutate schema, env contract, add stray V2 file, and break server.js
    fs.writeFileSync(path.join(rbDir, 'db', 'schema.sql'), 'CREATE TABLE items (id INT PRIMARY KEY, extra TEXT);\n', 'utf8');
    fs.writeFileSync(path.join(rbDir, '.env.example'), 'PORT=3000\nDB_URL=postgres://localhost/db\nNEW_KEY=1\n', 'utf8');
    fs.writeFileSync(path.join(rbDir, 'v2-only-stray.js'), 'module.exports = {};\n', 'utf8');
    fs.writeFileSync(path.join(rbDir, 'server.js'), "throw new Error('V2 Boom');\n", 'utf8');

    const v2 = await dm.deployAndVerify({ projectId: 'compat-app', target: 'staging' });
    assert.equal(v2.success, false);
    assert.equal(v2.record.status, 'BLOCKED', 'Schema-incompatible release must block unsafe automatic code rollback');
    assert.equal(v2.rollbackVerification.blockedBySchemaIncompatibility, true);
    assert.equal(v2.rollbackVerification.rollbackScope, 'BLOCKED_SCHEMA_INCOMPATIBLE');
    assert.equal(v2.rollbackVerification.compatibilityReport.schemaCompatible, false);
    assert.equal(v2.rollbackVerification.compatibilityReport.envContractCompatible, false);
    assert.equal(fs.existsSync(path.join(rbDir, 'v2-only-stray.js')), true, 'Blocked rollback must preserve V2 workspace until downgrade verified');

    const v2Authorized = await dm.deployAndVerify({
      projectId: 'compat-app',
      target: 'staging',
      allowSchemaIncompatibleRollback: true
    });
    assert.equal(v2Authorized.success, false);
    assert.equal(v2Authorized.record.status, 'ROLLED_BACK');
    assert.equal(v2Authorized.rollbackVerification.rollbackScope, 'application-with-verified-schema-downgrade');
    assert.equal(fs.existsSync(path.join(rbDir, 'v2-only-stray.js')), false, 'Authorized rollback must remove stray files added in failed V2');
  } finally {
    fs.rmSync(rbDir, { recursive: true, force: true });
  }

  // 2. Clean-Room Recovery Benchmark (real OS child process crash exit 137 -> separate OS resume -> 3-layer pass)
  const recDir = makeTmpDir('asef-adv-rec-bench-');
  try {
    const recRep = await runRecoveryBenchmark({
      suite: 'webhook-dispatch',
      backend: 'mock',
      allowMockFallback: true,
      allowMockVerification: true,
      targetDir: recDir,
      ephemeralSigningKey: true
    });
    assert.equal(recRep.passed, true, `Recovery benchmark failed: ${JSON.stringify(recRep)}`);
    assert.equal(recRep.classification, 'SIMULATION_RECOVERY_PASS');
    assert.equal(recRep.phase1ExitCode, 137, 'Phase 1 must perform real abrupt child-process exit 137');
    assert.notEqual(recRep.phase1Pid, recRep.phase2Pid, 'Phase 1 and Phase 2 must run in separate OS processes');
    assert.equal(recRep.allStagesCompleted, true);
    assert.deepEqual(recRep.duplicateTaskCompletions, []);
    assert.equal(recRep.crashRecoveryEventRecorded, true);
    assert.equal(recRep.phase2FinalState, PIPELINE_STATES.COMPLETED);
    assert.equal(recRep.externalEvaluation.totalScore, 100);
    assert.ok(recRep.telemetry && Array.isArray(recRep.telemetry.promptAndResponseHashes));

    await assert.rejects(
      runRecoveryBenchmark({ suite: 'webhook-dispatch', backend: 'direct-llm' }),
      /requires? an isolated acceptance evaluator/i
    );
  } finally {
    fs.rmSync(recDir, { recursive: true, force: true });
  }

  // 3. Deployment-to-Rework Loop: Unhealthy Stage 6 triggers Bounded Rework -> fixed server.js -> Stage 6+7 COMPLETED
  const depReworkDir = makeTmpDir('asef-adv-dep-rework-');
  try {
    let srvAttempts = 0;
    const orch = new AutonomousOrchestrator(depReworkDir, {
      trustedFixture: true,
      backend: 'mock',
      allowMockFallback: true,
      allowMockVerification: true,
      maxReworkCycles: 1,
      executorFn: async ({ stage, task, priorContent }) => {
        if (stage && stage.index === 4 && task && task.targetFiles && task.targetFiles.includes('server.js')) {
          srvAttempts++;
          if (srvAttempts === 1) {
            return {
              isMock: false,
              actualBackend: 'direct-llm',
              content: [
                '```filepath:src/auth.js',
                'function verifyBearer(h){ return typeof h === "string" && h.startsWith("Bearer "); } module.exports = { verifyBearer };',
                '```',
                '```filepath:server.js',
                "throw new Error('Stage 6 Boot Crash');",
                '```'
              ].join('\n')
            };
          }
          return {
            isMock: false,
            actualBackend: 'direct-llm',
            content: [
              '```filepath:src/auth.js',
              'function verifyBearer(h){ return typeof h === "string" && h.startsWith("Bearer "); } module.exports = { verifyBearer };',
              '```',
              '```filepath:server.js',
              "const http=require('http');http.createServer((q,s)=>{s.writeHead(200);s.end('{\"status\":\"ok\"}');}).listen(parseInt(process.env.PORT||'3000',10),'0.0.0.0');",
              '```'
            ].join('\n')
          };
        }
        return { isMock: true, content: priorContent || 'OK' };
      }
    });
    const res = await orch.run({
      projectId: 'dep-rework-demo',
      problemStatement: 'Build a minimal REST API service',
      deploymentTarget: 'staging',
      ephemeralSigningKey: true
    });
    assert.equal(res.success, true, `Expected recovery after Stage 6 rework, got: ${JSON.stringify(res)}`);
    assert.equal(res.lifecycleState, PIPELINE_STATES.COMPLETED);
    assert.ok(srvAttempts >= 2, `Expected server.js rework attempt >= 2, got ${srvAttempts}`);
    const evs = new EventStore(depReworkDir).readAll();
    assert.ok(evs.some(e => e.type === 'STATE_REWORK_REQUIRED' && /Deployment unhealthy/i.test((e.payload && e.payload.reason) || '')));
  } finally {
    fs.rmSync(depReworkDir, { recursive: true, force: true });
  }

  // 4. Event-First Ordering Crash Injection & Persisted Deployment Rework Budget Across resume()
  const efDir = makeTmpDir('asef-adv-eventfirst-');
  try {
    const lcCrash = new LifecycleController(efDir, { faultAfterEventAppend: 'STATE_ANALYZING' });
    lcCrash.initializePipeline({ projectId: 'ef-proj' });
    assert.throws(() => lcCrash.transition(PIPELINE_STATES.ANALYZING, 'Start analysis'), /Injected|Simulated Crash/i);
    // Snapshot was still CREATED before crash, while EventStore holds STATE_ANALYZING
    const lcRecover = new LifecycleController(efDir);
    const recOut = lcRecover.recoverIfInterrupted();
    assert.equal(recOut.reconciledFromEvents, true);
    assert.equal(lcRecover.getState().lifecycleState, PIPELINE_STATES.PAUSED);

    // Persisted deployment rework budget survives across crash/resume
    const repo = new PipelineRepository(efDir);
    const sInit = repo.createInitialState({ projectId: 'rework-budget-proj' });
    assert.equal(sInit.deploymentReworkCount, 0);
    repo.transitionState(PIPELINE_STATES.ANALYZING);
    repo.transitionState(PIPELINE_STATES.REQUIREMENTS_READY);
    repo.transitionState(PIPELINE_STATES.ARCHITECTURE_READY);
    repo.transitionState(PIPELINE_STATES.PLANNED);
    repo.transitionState(PIPELINE_STATES.EXECUTING);
    repo.transitionState(PIPELINE_STATES.OUTPUT_GENERATED);
    repo.transitionState(PIPELINE_STATES.VERIFYING);
    repo.transitionState(PIPELINE_STATES.VERIFIED);
    repo.transitionState(PIPELINE_STATES.PACKAGING);
    repo.transitionState(PIPELINE_STATES.REWORK_REQUIRED, { reason: 'Health check failed', reworkKind: 'deployment' });
    assert.equal(repo.load().deploymentReworkCount, 1);
  } finally {
    fs.rmSync(efDir, { recursive: true, force: true });
  }
});

test('benchmark HTTP probe joins the server before returning its working directory', async t => {
  const dir = makeTmpDir('asef-probe-close-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  fs.writeFileSync(path.join(dir, 'server.js'), `
    const fs = require('node:fs');
    fs.writeFileSync('pid', String(process.pid));
    process.on('SIGTERM', () => setTimeout(() => {
      fs.writeFileSync('closed', 'yes');
      process.exit(0);
    }, 100));
    require('node:http').createServer((req, res) => res.end('{"ready":true}'))
      .listen(Number(process.env.PORT), '127.0.0.1');
  `);
  const { probeLiveHttpServer } = require('../benchmarks/acceptance-suites');
  const result = await probeLiveHttpServer(dir);
  assert.equal(result.passed, true);
  if (process.platform !== 'win32') assert.equal(fs.readFileSync(path.join(dir, 'closed'), 'utf8'), 'yes');
  const pid = Number(fs.readFileSync(path.join(dir, 'pid')));
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
});
