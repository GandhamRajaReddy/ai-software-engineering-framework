const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');

const { EventStore } = require('../engine/persistence/event-store');
const { PipelineRepository, PIPELINE_STATES } = require('../engine/persistence/pipeline-repository');
const { TaskRepository } = require('../engine/persistence/task-repository');
const { AgentRegistry } = require('../engine/registries/agent-registry');
const { EngineSkillRegistry } = require('../engine/registries/skill-registry');
const { TemplateRegistry } = require('../engine/registries/template-registry');
const { ProviderRegistry } = require('../engine/registries/provider-registry');
const { ToolRegistry } = require('../engine/registries/tool-registry');
const { ApprovalManager } = require('../engine/governance/approval-manager');
const { OPERATIONS } = require('../engine/governance/risk-classifier');
const { RequirementsPlanner } = require('../engine/planning/requirements-planner');
const { TaskDagPlanner } = require('../engine/planning/task-dag-planner');
const { writeArtifactSafely, collectArtifactsSafely } = require('../cli/artifact-integrity-manager');
const { evaluateReleasePolicy } = require('../cli/release-policy-engine');
const { AutonomousOrchestrator } = require('../engine/orchestrator/pipeline-manager');
const { DeploymentManager } = require('../engine/deployment/deployment-manager');
const { runCleanRoomBenchmark } = require('../benchmarks/clean-room-runner');
const { IndependentVerifier } = require('../engine/verification/independent-verifier');

function makeTmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('Engine Persistence: EventStore enforces schema, idempotency, and tamper-evident hash chain', () => {
  const dir = makeTmpDir('asef-evt-');
  try {
    const store = new EventStore(dir);
    const e1 = store.append({
      type: 'PIPELINE_CREATED',
      pipelineState: 'CREATED',
      stageIndex: 0,
      actor: 'orchestrator',
      idempotencyKey: 'init-001',
      payload: { projectId: 'demo' }
    });
    assert.equal(e1.duplicate, false);

    // Duplicate idempotency key returns deduplicated event
    const dup = store.append({
      type: 'PIPELINE_CREATED',
      pipelineState: 'CREATED',
      stageIndex: 0,
      actor: 'orchestrator',
      idempotencyKey: 'init-001',
      payload: { projectId: 'demo' }
    });
    assert.equal(dup.duplicate, true);

    store.append({
      type: 'STATE_ANALYZING',
      pipelineState: 'ANALYZING',
      stageIndex: 0,
      actor: 'orchestrator',
      payload: {}
    });

    const check = store.verifyIntegrity();
    assert.equal(check.valid, true);
    assert.equal(check.eventCount, 2);

    // Tamper event stream directly on disk and assert integrity failure
    const lines = fs.readFileSync(store.eventsFile, 'utf8').trim().split('\n');
    const tampered = JSON.parse(lines[0]);
    tampered.payload.projectId = 'hacked';
    fs.writeFileSync(store.eventsFile, [JSON.stringify(tampered), lines[1]].join('\n') + '\n', 'utf8');

    const failedCheck = store.verifyIntegrity();
    assert.equal(failedCheck.valid, false);
    assert.match(failedCheck.reason, /Tampered event detected/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Engine Persistence: Explicit State Machine forbids skipping verification and supports crash recovery', () => {
  const dir = makeTmpDir('asef-state-');
  try {
    const repo = new PipelineRepository(dir);
    repo.createInitialState({ projectId: 'state-test', problemStatement: 'Test API' });

    repo.transitionState(PIPELINE_STATES.ANALYZING);
    repo.transitionState(PIPELINE_STATES.REQUIREMENTS_READY);
    repo.transitionState(PIPELINE_STATES.ARCHITECTURE_READY);
    repo.transitionState(PIPELINE_STATES.PLANNED);
    repo.transitionState(PIPELINE_STATES.EXECUTING);
    repo.transitionState(PIPELINE_STATES.OUTPUT_GENERATED);

    // Cannot bypass VERIFYING directly to COMPLETED
    assert.throws(() => {
      repo.transitionState(PIPELINE_STATES.COMPLETED);
    }, /Invalid pipeline lifecycle transition/);

    // Simulated crash mid-flight while VERIFYING
    repo.transitionState(PIPELINE_STATES.VERIFYING);
    const recovery = repo.recoverInterrupted();
    assert.equal(recovery.recovered, true);
    assert.equal(recovery.recoveredFrom, PIPELINE_STATES.VERIFYING);
    assert.equal(repo.load().lifecycleState, PIPELINE_STATES.PAUSED);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Engine Persistence: Worker Leases, Expired Lease Recovery & Optimistic File Conflict Guard', () => {
  const dir = makeTmpDir('asef-lease-');
  try {
    const taskRepo = new TaskRepository(dir);
    taskRepo.upsertTask({ id: 'T-01', status: 'RUNNING', targetFiles: ['src/app.js'] });

    const claim1 = taskRepo.claimLease('T-01', 'worker-A', 60000);
    assert.equal(claim1.acquired, true);

    const claim2 = taskRepo.claimLease('T-01', 'worker-B', 60000);
    assert.equal(claim2.acquired, false);
    assert.match(claim2.reason, /currently leased by worker/);

    // Expire lease forcefully and reclaim
    const store = taskRepo.loadAll();
    store.tasks['T-01'].lease.expiresAtMs = Date.now() - 1000;
    taskRepo.saveAll(store);

    const reclaimed = taskRepo.reclaimExpiredLeases();
    assert.equal(reclaimed.length, 1);
    assert.equal(reclaimed[0].taskId, 'T-01');
    assert.equal(taskRepo.getTask('T-01').status, 'READY');

    // Optimistic file baseline conflict guard
    writeArtifactSafely('src/app.js', 'const v = 1;', dir);
    const baselines = taskRepo.captureFileBaselines(['src/app.js']);
    // External concurrent edit mutates src/app.js
    writeArtifactSafely('src/app.js', 'const v = 2;', dir);

    assert.throws(() => {
      writeArtifactSafely('src/app.js', 'const v = 3;', dir, { expectedBaseHashes: baselines });
    }, /Artifact Conflict Detected/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Engine Registries & Governance: Dynamic Specialist Routing, Tool Authorization & Production Approval Gate', async () => {
  const dir = makeTmpDir('asef-reg-');
  try {
    const agentReg = new AgentRegistry();
    assert.ok(agentReg.listAgents().length >= 8);
    assert.equal(agentReg.verifyDualControl('senior_builder', 'senior_builder'), false);
    assert.equal(agentReg.verifyDualControl('senior_builder', 'test_lead'), true);

    // API-only problem skips design_critic UI specialist
    const apiProfile = RequirementsPlanner.analyzeProblemProfile('Build a high-throughput Go microservice API with PostgreSQL');
    const apiTeam = agentReg.selectSpecialistsForProject({ ...apiProfile, deploymentTarget: 'staging' }).map(a => a.agent_id);
    assert.ok(!apiTeam.includes('design_critic'), 'API-only service should skip frontend UI agent');

    // SaaS dashboard activates design_critic
    const saasProfile = RequirementsPlanner.analyzeProblemProfile('Build a multi-tenant analytics dashboard web app UI with React');
    const saasTeam = agentReg.selectSpecialistsForProject({ ...saasProfile, deploymentTarget: 'staging' }).map(a => a.agent_id);
    assert.ok(saasTeam.includes('design_critic'), 'Dashboard app should activate UI/Frontend agent');

    // ToolRegistry blocks unauthorized tool calls
    const toolReg = new ToolRegistry(dir, { agentRegistry: agentReg });
    await assert.rejects(
      () => toolReg.runTests('requirements_analyst', 'npm test'),
      /not authorized to invoke tool/
    );

    // TemplateRegistry resolves framework contracts cleanly even from an empty temp projectDir
    const tplReg = new TemplateRegistry();
    const planTpl = tplReg.getContractTemplate('contracts/implementation_plan_template.md');
    assert.ok(planTpl && planTpl.content.includes('Implementation Plan'));

    // ProviderRegistry circuit breaker + cost estimate
    const provReg = new ProviderRegistry({ failureThreshold: 2 });
    provReg.recordProviderFailure('direct-llm');
    provReg.recordProviderFailure('direct-llm');
    assert.equal(provReg.getCircuitState('direct-llm').state, 'OPEN');

    // SkillRegistry blocks poisoned skill text via SkillSpector
    const skillReg = new EngineSkillRegistry();
    assert.ok(skillReg.discoverCompatibleSkills({ stack: 'fastapi-postgres', stageIndex: 4 }).length > 0);

    // Governance blocks production deploy without approval, then unblocks after resolveApproval
    const gov = new ApprovalManager(dir, { autonomyMode: 'autonomous', approvalPolicy: 'risk-based' });
    const stagingGate = await gov.checkOrRequestApproval(OPERATIONS.DEPLOY_STAGING, { scopeKey: 's1' });
    assert.equal(stagingGate.approved, true);

    const prodGate = await gov.checkOrRequestApproval(OPERATIONS.DEPLOY_PRODUCTION, { scopeKey: 'p1' });
    assert.equal(prodGate.approved, false);
    assert.ok(prodGate.approvalId);

    gov.resolveApproval(prodGate.approvalId, true, 'release-admin', 'Approved production release', { role: 'release-director' });
    const prodGateAfter = await gov.checkOrRequestApproval(OPERATIONS.DEPLOY_PRODUCTION, { scopeKey: 'p1' });
    assert.equal(prodGateAfter.approved, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Autonomous Software Factory: Clean-Room Webhook Dispatch Benchmark with Rework Loop & Live HTTP Probe', async () => {
  const dir = makeTmpDir('asef-cleanroom-bench-');
  let queueAttempts = 0;

  try {
    // Deterministic AI model executor simulating authentic multi-stage generation including a real bug caught by verifier
    const simulatedExecutor = async ({ stage, task, prompt }) => {
      if (stage.index === 1) {
        return {
          isMock: false,
          actualBackend: 'direct-llm',
          usage: { promptTokens: 400, completionTokens: 250, totalTokens: 650 },
          content: [
            '# Requirements Specification',
            '### [REQ-001] Webhook Registration & HMAC Signing',
            '- **Acceptance Criteria (AC-001):** Given a tenant endpoint and secret, when dispatching payload, then sign X-Webhook-Signature with HMAC-SHA256.',
            '### [REQ-002] Async Retry Queue with Exponential Backoff',
            '- **Acceptance Criteria (AC-002):** Given failed delivery, when retrying, then schedule exponential delay.'
          ].join('\n')
        };
      }

      if (stage.index === 2) {
        return {
          isMock: false,
          actualBackend: 'direct-llm',
          usage: { promptTokens: 350, completionTokens: 220, totalTokens: 570 },
          content: '# Tech Decision Record\n\nSelected Stack: Node.js + PostgreSQL + Queue Worker\n'
        };
      }

      if (stage.index === 3) {
        return {
          isMock: false,
          actualBackend: 'direct-llm',
          usage: { promptTokens: 300, completionTokens: 200, totalTokens: 500 },
          content: [
            '# Implementation Plan: Webhook Dispatch SaaS',
            '- [ ] **[TASK-001] Scaffold Package & Core Metadata**',
            '  - Prerequisites: None',
            '  - Files: package.json, README.md, LICENSE',
            '- [ ] **[TASK-002] Webhook HMAC, Store & Exponential Retry Queue**',
            '  - Prerequisites: TASK-001',
            '  - Files: src/db/store.js, src/auth.js, src/queue.js',
            '- [ ] **[TASK-003] HTTP Server, Health Probes & Tenant Routes**',
            '  - Prerequisites: TASK-002',
            '  - Files: server.js, public/index.html',
            '- [ ] **[TASK-004] Real Integration & Security Test Suite**',
            '  - Prerequisites: TASK-003',
            '  - Files: tests/app.test.js'
          ].join('\n')
        };
      }

      if (stage.index === 4 && task) {
        if (task.id === 'TASK-001') {
          return {
            isMock: false,
            actualBackend: 'direct-llm',
            content: [
              '```filepath:package.json',
              JSON.stringify({
                name: 'webhook-dispatch-cleanroom',
                version: '1.0.0',
                scripts: { test: 'node --test tests/app.test.js' }
              }, null, 2),
              '```',
              '```filepath:README.md',
              '# Multi-Tenant Webhook Dispatch SaaS\nProduction-ready webhook delivery service with HMAC-SHA256 signatures and exponential backoff.',
              '```',
              '```filepath:LICENSE',
              'MIT License',
              '```'
            ].join('\n')
          };
        }

        if (task.id === 'TASK-002') {
          queueAttempts++;
          // First attempt returns broken HMAC signature (missing sha256= prefix) so IndependentVerifier rejects and triggers REWORK_REQUIRED!
          const returnWrongSig = queueAttempts === 1 && !/Verification Failure & Rework/i.test(prompt);
          const signFn = returnWrongSig
            ? `function signPayload(secret, payload) { return 'wrong-digest'; }`
            : `function signPayload(secret, payload) { return 'sha256=' + crypto.createHmac('sha256', secret).update(JSON.stringify(payload)).digest('hex'); }`;

          return {
            isMock: false,
            actualBackend: 'direct-llm',
            content: [
              '```filepath:src/db/store.js',
              `const fs = require('fs');`,
              `const path = require('path');`,
              `const STORE_FILE = path.join(__dirname, '..', '..', '.data', 'tenant-store.json');`,
              `function _load() { try { return JSON.parse(fs.readFileSync(STORE_FILE, 'utf8')); } catch (e) { return { endpoints: [] }; } }`,
              `function _save(d) { fs.mkdirSync(path.dirname(STORE_FILE), { recursive: true }); fs.writeFileSync(STORE_FILE, JSON.stringify(d, null, 2), 'utf8'); }`,
              `function saveEndpoint(tenantId, url, secret) { const d = _load(); d.endpoints.push({ tenantId, url, secret }); _save(d); }`,
              `function getTenantEndpoints(tenantId) { return _load().endpoints.filter(e => e.tenantId === tenantId); }`,
              `module.exports = { saveEndpoint, getTenantEndpoints };`,
              '```',
              '```filepath:src/auth.js',
              `function verifyBearer(headerVal) { return typeof headerVal === 'string' && headerVal.startsWith('Bearer ') && headerVal.length > 10; }`,
              `module.exports = { verifyBearer };`,
              '```',
              '```filepath:src/queue.js',
              `const fs = require('fs');`,
              `const path = require('path');`,
              `const crypto = require('crypto');`,
              `const QUEUE_FILE = path.join(__dirname, '..', '.data', 'deliveries.json');`,
              `function _readQ() { try { return JSON.parse(fs.readFileSync(QUEUE_FILE, 'utf8')); } catch (e) { return []; } }`,
              `function _writeQ(items) { fs.mkdirSync(path.dirname(QUEUE_FILE), { recursive: true }); fs.writeFileSync(QUEUE_FILE, JSON.stringify(items, null, 2), 'utf8'); }`,
              signFn,
              `function verifySignature(secret, payload, signature) { const expected = signPayload(secret, payload); const a = Buffer.from(String(signature)); const b = Buffer.from(expected); return a.length === b.length && crypto.timingSafeEqual(a, b); }`,
              `function nextBackoffMs(attempt) { return 100 * Math.pow(2, attempt); }`,
              `function recordDeliveryAttempt(tenantId, deliveryId, status, attempt = 1) { const q = _readQ().filter(x => x.deliveryId !== deliveryId); q.push({ tenantId, deliveryId, status, attempt }); _writeQ(q); }`,
              `function getDeliveries(tenantId) { return _readQ().filter(x => x.tenantId === tenantId); }`,
              `module.exports = { signPayload, verifySignature, nextBackoffMs, recordDeliveryAttempt, getDeliveries };`,
              '```'
            ].join('\n')
          };
        }

        if (task.id === 'TASK-003') {
          return {
            isMock: false,
            actualBackend: 'direct-llm',
            content: [
              '```filepath:server.js',
              `const http = require('http');`,
              `const { signPayload, nextBackoffMs } = require('./src/queue');`,
              `const PORT = parseInt(process.env.PORT || '3000', 10);`,
              `const server = http.createServer((req, res) => {`,
              `  if (req.url === '/healthz' || req.url === '/readyz') {`,
              `    res.writeHead(200, { 'Content-Type': 'application/json' });`,
              `    return res.end(JSON.stringify({ status: 'ok', ready: true }));`,
              `  }`,
              `  res.writeHead(200, { 'Content-Type': 'application/json' });`,
              `  res.end(JSON.stringify({ service: 'webhook-dispatch', sigSample: signPayload('k', { ok: 1 }), retry1: nextBackoffMs(1) }));`,
              `});`,
              `if (require.main === module) { server.listen(PORT, '0.0.0.0'); }`,
              `module.exports = { server };`,
              '```',
              '```filepath:public/index.html',
              `<!DOCTYPE html><html><head><title>Webhook Console</title></head><body><h1>Webhook Delivery Analytics</h1></body></html>`,
              '```'
            ].join('\n')
          };
        }

        if (task.id === 'TASK-004') {
          return {
            isMock: false,
            actualBackend: 'direct-llm',
            content: [
              '```filepath:tests/app.test.js',
              `// @covers REQ-001 REQ-002 REQ-003 REQ-004`,
              `const test = require('node:test');`,
              `const assert = require('node:assert/strict');`,
              `const { signPayload, nextBackoffMs } = require('../src/queue');`,
              `test('REQ-001 REQ-002 REQ-003 REQ-004 Webhook HMAC signing and backoff', () => {`,
              `  const sig = signPayload('secret-key', { event: 'invoice.paid' });`,
              `  assert.ok(sig.startsWith('sha256=') && sig.length > 20, 'Invalid signature format: ' + sig);`,
              `  assert.equal(nextBackoffMs(2), 400);`,
              `});`,
              '```'
            ].join('\n')
          };
        }
      }

      if (stage.index === 6) {
        return {
          isMock: false,
          actualBackend: 'direct-llm',
          content: [
            '```filepath:Dockerfile',
            'FROM node:20-alpine',
            'WORKDIR /app',
            'COPY package.json ./',
            'COPY . .',
            'RUN addgroup -S app && adduser -S app -G app',
            'USER app',
            'EXPOSE 3000',
            'HEALTHCHECK CMD wget -qO- http://localhost:3000/healthz || exit 1',
            'CMD ["node", "server.js"]',
            '```'
          ].join('\n')
        };
      }

      return { isMock: false, actualBackend: 'direct-llm', content: 'OK' };
    };

    const report = await runCleanRoomBenchmark({
      suite: 'webhook-dispatch',
      targetDir: dir,
      executorFn: simulatedExecutor,
      deploymentTarget: 'staging',
      ephemeralSigningKey: true
    });

    // Verify Rework Loop actually ran: TASK-002 failed verification cycle #0 and succeeded on cycle #1!
    assert.ok(queueAttempts >= 2, `Expected rework loop to re-run TASK-002 at least twice, observed ${queueAttempts}`);
    assert.equal(report.orchestrationResult.success, true);
    assert.equal(report.orchestrationResult.lifecycleState, PIPELINE_STATES.COMPLETED);
    assert.ok(report.orchestrationResult.metrics.reworkCycles >= 1, 'Expected recorded reworkCycles >= 1');

    // Verify independent 3-Layer ExternalBenchmarkEvaluator passed all dimensions including behavioral probes
    assert.equal(report.externalEvaluation.passed, true, `External eval failed: ${JSON.stringify(report.externalEvaluation)}`);
    assert.equal(report.externalEvaluation.classification, 'SIMULATION_PASS');
    assert.equal(report.externalEvaluation.externalTestExitCode, 0);
    assert.equal(report.externalEvaluation.eventChainValid, true);
    assert.ok(report.externalEvaluation.layers.layer2_functional_behavioral.score >= 35, 'Expected Layer 2 behavioral acceptance >= 35');
    assert.equal(report.externalEvaluation.totalScore, 100, `Expected 100/100 score, got ${report.externalEvaluation.totalScore}: ${JSON.stringify(report.externalEvaluation.notes)}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('IndependentVerifier: Rejects zero-test empty runner output and enforces dual control', async () => {
  const dir = makeTmpDir('asef-zero-test-');
  try {
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
      name: 'zero-test',
      version: '1.0.0',
      scripts: { test: 'node -e "console.log(\'tests 0\\npass 0\')"' }
    }), 'utf8');

    const verifier = new IndependentVerifier(dir, { agentRegistry: new AgentRegistry(), requireIsolation: false });
    await assert.rejects(
      () => verifier.verifyProject({ authorAgents: ['test_lead'], selectedStack: 'modern-ts-fullstack' }),
      /Dual Control Violation/
    );

    const res = await verifier.verifyProject({ authorAgents: ['senior_builder'], selectedStack: 'modern-ts-fullstack' });
    assert.equal(res.passed, false);
    assert.ok(res.reworkReasons.some(r => /executed 0 tests/i.test(r)));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Autonomous Software Factory: Production Target Enforces Human Approval Gate Before Resume -> Completion', async () => {
  const dir = makeTmpDir('asef-prod-gate-');
  try {
    const orchestrator = new AutonomousOrchestrator(dir, {
      trustedFixture: true,
      backend: 'mock',
      allowMockFallback: true,
      allowMockVerification: true,
      maxReworkCycles: 0
    });

    const firstPass = await orchestrator.run({
      projectId: 'prod-approval-demo',
      problemStatement: 'Build a minimal API service with PostgreSQL',
      autonomy: 'autonomous',
      approvalPolicy: 'risk-based',
      deploymentTarget: 'production',
      ephemeralSigningKey: true,
      dryRunDeployment: true
    });

    // Must halt at BLOCKED awaiting human production approval
    assert.equal(firstPass.awaitingApproval, true);
    assert.equal(firstPass.lifecycleState, PIPELINE_STATES.BLOCKED);
    assert.ok(firstPass.approvalId);

    // Operator grants approval and resumes
    orchestrator.approve(firstPass.approvalId, true, 'security-director', 'Approved production release', { role: 'security-lead' });
    const secondPass = await orchestrator.resume({
      deploymentTarget: 'production',
      ephemeralSigningKey: true,
      dryRunDeployment: true
    });

    assert.equal(secondPass.success, true);
    assert.equal(secondPass.lifecycleState, PIPELINE_STATES.COMPLETED);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Autonomous Orchestrator: Integration Checkpoint Triggers Rework and ContextBuilder Injects Dependency Files', async () => {
  const dir = makeTmpDir('asef-checkpoint-ctx-');
  try {
    let task2Calls = 0;
    let task2ReworkPrompt = '';
    let task3Prompt = '';

    const executorFn = async ({ stage, task, prompt, priorContent }) => {
      if (stage && stage.index === 4 && task) {
        if (task.id === 'TASK-002') {
          task2Calls++;
          if (task2Calls === 1) {
            return {
              isMock: false,
              content: [
                '```filepath:src/db/store.js',
                'const brokenSyntax = ;',
                '```'
              ].join('\n')
            };
          }
          task2ReworkPrompt = prompt;
          return {
            isMock: false,
            content: [
              '```filepath:src/db/store.js',
              'function createTenantStore() { return { ok: true, mode: "isolated" }; }',
              'module.exports = { createTenantStore };',
              '```',
              '```filepath:src/db/schema.sql',
              'CREATE TABLE IF NOT EXISTS tenants (id VARCHAR(64) PRIMARY KEY);',
              '```'
            ].join('\n')
          };
        }

        if (task.id === 'TASK-003') {
          task3Prompt = prompt;
        }

        return {
          isMock: false,
          content: 'Materialize bounded task artifacts via framework scaffold.'
        };
      }

      return {
        isMock: true,
        content: priorContent || '# Stage Artifact\n\nDeterministic execution output.'
      };
    };

    const orchestrator = new AutonomousOrchestrator(dir, {
      trustedFixture: true,
      backend: 'mock',
      allowMockFallback: true,
      maxReworkCycles: 1
    });

    const result = await orchestrator.run({
      projectId: 'checkpoint-ctx-demo',
      problemStatement: 'Build a multi-tenant REST API service in Node.js with PostgreSQL',
      autonomy: 'autonomous',
      approvalPolicy: 'risk-based',
      deploymentTarget: 'staging',
      ephemeralSigningKey: true,
      dryRunDeployment: true,
      executorFn
    });

    assert.equal(result.success, true, `Expected pipeline completion, got: ${JSON.stringify(result)}`);
    assert.equal(result.lifecycleState, PIPELINE_STATES.COMPLETED);
    assert.equal(task2Calls, 2, 'Expected TASK-002 to execute twice after integration checkpoint failure');
    assert.match(task2ReworkPrompt, /Integration checkpoint failed after batch/i);
    assert.match(task3Prompt, /Upstream Contracts & Existing Interfaces/i);
    assert.match(task3Prompt, /createTenantStore/);

    const events = new EventStore(dir).readAll();
    const checkpoints = events.filter(e => e.type === 'INTEGRATION_CHECKPOINT');
    assert.ok(checkpoints.some(e => e.payload && e.payload.passed === false), 'Expected failed INTEGRATION_CHECKPOINT event');
    assert.ok(checkpoints.some(e => e.payload && e.payload.passed === true), 'Expected passing INTEGRATION_CHECKPOINT event on rework');
    assert.ok(events.some(e => e.pipeline_state === PIPELINE_STATES.REWORK_REQUIRED), 'Expected REWORK_REQUIRED lifecycle transition');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Artifact Integrity & Multi-Stack Release Gate: Language-Comment Fences, Bold Markdown DAG, and Python Gate Clearance', () => {
  const dir = makeTmpDir('asef-python-gate-');
  try {
    const llmResponse = [
      '```python',
      '# filepath: app/main.py',
      'def health():',
      '    return {"status": "ok"}',
      '```',
      '```javascript',
      '// filepath: helper.js',
      'module.exports = { ok: true };',
      '```',
      '```Dockerfile',
      'FROM python:3.12-slim',
      'USER appuser',
      'EXPOSE 8000',
      'HEALTHCHECK CMD exit 0',
      '```'
    ].join('\n');

    const forbiddenPaths = new Set(['helper.js']);
    const records = collectArtifactsSafely(llmResponse, null, dir, { forbiddenPaths });
    assert.ok(records.some(r => r.relativePath === 'app/main.py'), 'Should parse ```python + # filepath header');
    assert.ok(records.some(r => r.relativePath.toLowerCase() === 'dockerfile'), 'Should preserve extensionless Dockerfile fence');
    assert.ok(!fs.existsSync(path.join(dir, 'helper.js')), 'Should block cross-task peer overwrite via forbiddenPaths');
    assert.ok(fs.readFileSync(path.join(dir, 'app/main.py'), 'utf8').startsWith('def health():'), 'Should strip filepath comment header cleanly');

    // Populate Python project manifest + verification docs without package.json
    fs.writeFileSync(path.join(dir, 'requirements.txt'), 'fastapi==0.115.0\nuvicorn==0.30.0\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'README.md'), '# FastAPI Service\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'LICENSE'), 'MIT\n', 'utf8');
    fs.writeFileSync(path.join(dir, '01_requirements_spec.md'), '# Spec\n### [REQ-001] Health\nGiven a request When GET /healthz Then 200 OK\n', 'utf8');
    fs.writeFileSync(path.join(dir, '05_verification_report.md'), '# Report\n> **Status:** APPROVED\nExit Code: 0\n', 'utf8');

    const gate = evaluateReleasePolicy(dir);
    const gate3 = gate.gateResults.find(g => g.id === 'GATE_3');
    const gate4 = gate.gateResults.find(g => g.id === 'GATE_4');
    assert.equal(gate3.passed, true, `Python Gate 3 failed: ${gate3.evidence}`);
    assert.equal(gate4.passed, true, `Python Gate 4 failed without package.json: ${gate4.evidence}`);

    // Verify bold markdown plan synthesis (**Prerequisites:** / **Files:**) parses cleanly
    const planner = new TaskDagPlanner({ agentRegistry: new AgentRegistry() });
    const parsed = planner.parsePlanMarkdown([
      '- [ ] **[TASK-001] Schema Setup**',
      '  - **Assigned Agent:** `senior_builder`',
      '  - **Prerequisites:** None',
      '  - **Files:** `app/models.py`, `requirements.txt`',
      '- [ ] **[TASK-002] API Routes**',
      '  - **Assigned Agent:** `senior_builder`',
      '  - **Prerequisites:** TASK-001',
      '  - **Files:** `app/main.py`'
    ].join('\n'));
    assert.equal(parsed.length, 2);
    assert.deepEqual(parsed[1].dependsOn, ['TASK-001']);
    assert.deepEqual(parsed[0].targetFiles, ['app/models.py', 'requirements.txt']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Autonomy Modes & DeploymentManager: Assisted Mode Gates Stage 4, Crash Resume Restores Plan DAG & Parses Container Port', async () => {
  const dir = makeTmpDir('asef-assisted-port-');
  try {
    // 1. DeploymentManager port parsing & ephemeral port allocation
    fs.writeFileSync(path.join(dir, 'Dockerfile'), 'FROM python:3.12-slim\nUSER appuser\nEXPOSE 8085\n', 'utf8');
    const dm = new DeploymentManager(dir);
    assert.equal(dm.parseDockerfilePort(), 8085);
    const freePort = await DeploymentManager.findFreePort();
    assert.ok(Number.isInteger(freePort) && freePort > 1024);

    // 2. Assisted autonomy halts at BLOCKED awaiting confirmation before Stage 4 execution
    fs.rmSync(path.join(dir, 'Dockerfile'), { force: true });
    const orchestrator = new AutonomousOrchestrator(dir, {
      trustedFixture: true,
      backend: 'mock',
      allowMockFallback: true,
      allowMockVerification: true,
      autonomy: 'assisted',
      deploymentTarget: 'staging',
      ephemeralSigningKey: true,
      dryRunDeployment: true
    });

    const first = await orchestrator.run({
      projectId: 'assisted-demo',
      problemStatement: 'Build a minimal REST API service'
    });
    assert.equal(first.awaitingApproval, true);
    assert.equal(first.lifecycleState, PIPELINE_STATES.BLOCKED);
    assert.ok(first.approvalId);

    // Approve stage entry, then auto-approve subsequent release gate via onApprovalRequired on resume
    orchestrator.approve(first.approvalId, true, 'lead-architect');
    const second = await orchestrator.resume({
      preApprovedOperations: ['DEPLOY_STAGING', 'SIGN_RELEASE'],
      ephemeralSigningKey: true,
      dryRunDeployment: true
    });
    assert.equal(second.success, true, `Expected assisted resume completion, got: ${JSON.stringify(second)}`);
    assert.equal(second.lifecycleState, PIPELINE_STATES.COMPLETED);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
