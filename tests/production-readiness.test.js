const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { writeArtifactSafely } = require('../cli/artifact-integrity-manager');
const { computeSourceTreeHash, getValidEvidence, recordEvidence } = require('../cli/evidence-registry');
const { evaluateReleasePolicy } = require('../cli/release-policy-engine');
const { ManifestSigner } = require('../cli/manifest-signer');
const { ProviderExecutionManager } = require('../cli/provider-execution-manager');
const { runVerificationCommandIsolated } = require('../cli/verification-engine');
const { TaskDagScheduler } = require('../cli/task-dag-scheduler');
const { DeploymentManager } = require('../engine/deployment/deployment-manager');
const { HealthChecker } = require('../engine/deployment/health-checker');
const { ApprovalManager } = require('../engine/governance/approval-manager');
const { MetricsCollector } = require('../engine/observability/metrics-collector');
const { AutonomousOrchestrator } = require('../engine/orchestrator/pipeline-manager');
const { EventStore } = require('../engine/persistence/event-store');
const { TaskRepository } = require('../engine/persistence/task-repository');
const { ArchitecturePlanner } = require('../engine/planning/architecture-planner');
const { ContextBuilder } = require('../engine/planning/context-builder');
const { RequirementsPlanner } = require('../engine/planning/requirements-planner');
const { TaskDagPlanner } = require('../engine/planning/task-dag-planner');
const { EngineSkillRegistry } = require('../engine/registries/skill-registry');
const { TaskRunner } = require('../engine/runtime/task-runner');
const { IndependentVerifier } = require('../engine/verification/independent-verifier');
const { runWebhookDispatchAcceptance } = require('../benchmarks/acceptance-suites');
const { UnifiedLLMClient } = require('../resources/free_llm_apis/unified_llm_client');

function workspace(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'asef-readiness-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('artifact writes enforce canonical ownership and reject controller paths and symlinks', t => {
  const dir = workspace(t);
  const outside = workspace(t);
  const linked = path.join(dir, 'linked');
  fs.symlinkSync(outside, linked, process.platform === 'win32' ? 'junction' : 'dir');
  for (const relative of ['.asef/tasks.json', './.ASEF/approvals.json', 'linked/test.js']) {
    assert.throws(() => writeArtifactSafely(relative, 'temporary fixture', dir), /protected|symlink/i);
  }
  assert.throws(() => writeArtifactSafely('./owned.js', '', dir, { forbiddenPaths: new Set(['owned.js']) }), /cross-task/i);
  assert.throws(() => writeArtifactSafely('other.js', '', dir, { allowedPaths: new Set(['owned.js']) }), /task file set/i);
  assert.deepEqual(fs.readdirSync(outside), []);
});

test('build input changes invalidate evidence and prose cannot approve release', async t => {
  const dir = workspace(t);
  const write = (name, data) => fs.writeFileSync(path.join(dir, name), data);
  write('package.json', JSON.stringify({ scripts: { test: 'node -e "process.exit(0)"' } }));
  write('05_verification_report.md', 'Status: APPROVED\nExit Code 0');
  const report = await new IndependentVerifier(dir, { requireIsolation: false }).verifyProject();
  assert.equal(report.passed, false);
  assert.equal(getValidEvidence(dir, 'TEST_EXECUTION').valid, false);
  const result = evaluateReleasePolicy(dir);
  for (const id of ['GATE_2', 'GATE_5']) {
    assert.equal(result.gateResults.find(gate => gate.id === id).passed, false);
  }
  for (const name of ['Dockerfile', 'requirements.txt', 'config.yaml', 'pyproject.toml']) {
    const before = computeSourceTreeHash(dir);
    write(name, 'example input');
    assert.notEqual(computeSourceTreeHash(dir), before);
  }
});

test('planner commands survive scheduling and missing dependencies and outputs fail closed', async t => {
  const dir = workspace(t);
  const [task] = new TaskDagPlanner().parsePlanMarkdown(
    '- [ ] **[TASK-01] Prepare module**\n  - Prerequisites: TASK-02\n  - Files: service.js\n  - Verification: `node --check service.js`'
  );
  const dag = new TaskDagScheduler();
  dag.addTask(task);
  assert.throws(() => dag.getExecutionBatches(), /unknown task/i);
  assert.equal(dag.tasks.get(task.id).verification_command, 'node --check service.js');
  const result = await new IndependentVerifier(dir).verifyTask({ collectedFiles: [] }, task);
  assert.equal(result.passed, false);
  assert.match(result.error, /service.js/);
});

test('completed work is reused only while its inputs, definition, and outputs match', async t => {
  const dir = workspace(t);
  const repo = new TaskRepository(dir);
  const runner = new TaskRunner({ taskRepository: repo, independentVerifier: new IndependentVerifier(dir) });
  const task = { id: 'TASK-01', name: 'Implement parse', required_inputs: ['spec.md'], targetFiles: ['service.js'] };
  fs.writeFileSync(path.join(dir, 'spec.md'), 'version 1');
  let runs = 0;
  const execute = async () => {
    runs++;
    fs.writeFileSync(path.join(dir, 'service.js'), 'module.exports = true;');
    return { success: true, collectedFiles: ['service.js'] };
  };
  assert.equal((await runner.runTask(task, execute)).success, true);
  assert.equal((await runner.runTask(task, execute)).idempotentReplay, true);
  fs.unlinkSync(path.join(dir, 'service.js'));
  assert.equal((await runner.runTask(task, execute)).success, true);
  fs.writeFileSync(path.join(dir, 'spec.md'), 'version 2');
  assert.equal((await runner.runTask(task, execute)).success, true);
  assert.equal((await runner.runTask({ ...task, name: 'Implement updated parse' }, execute)).success, true);
  assert.equal(runs, 4);
});

test('a worker that loses its lease during execution cannot overwrite the new owner status', async t => {
  const dir = workspace(t);
  const repo = new TaskRepository(dir);
  const task = { id: 'TASK-01' };
  const first = repo.claimLease(task.id, 'first');
  const runner = new TaskRunner({
    taskRepository: repo,
    independentVerifier: { verifyTask: () => assert.fail('Stale output reached verification') }
  });
  const result = await runner.runTask(task, async () => {
    repo.releaseLease(task.id, 'first', first.fenceToken);
    const second = repo.claimLease(task.id, 'second');
    repo.upsertTaskWithFence({ id: task.id, status: 'COMPLETED' }, {
      workerId: 'second', fenceToken: second.fenceToken
    });
    return { success: true };
  }, { workerId: 'first', fenceToken: first.fenceToken });
  assert.equal(result.success, false);
  assert.equal(repo.getTask(task.id).status, 'COMPLETED');
});

test('journal repairs a torn tail before adding another event', t => {
  const dir = workspace(t);
  const journal = new EventStore(dir);
  const event = { type: 'PIPELINE_CREATED' };
  journal.append(event);
  fs.appendFileSync(journal.eventsFile, '{"partial":"é');
  journal.append(event);
  assert.deepEqual(journal.readAll().map(record => record.sequence), [0, 1]);
  assert.equal(journal.verifyIntegrity().valid, true);
});

test('stored authenticated approvals remain bound to their original scope', async t => {
  const dir = workspace(t);
  const secret = 'local-regression-fixture';
  const manager = new ApprovalManager(dir, { projectId: 'project', approvalSecret: secret });
  const operation = 'DEPLOY_PRODUCTION';
  const details = { scopeKey: 'production:digest-a' };
  const request = await manager.checkOrRequestApproval(operation, details);
  const role = 'release-director';
  const token = ApprovalManager.signApprovalToken(secret, request.approvalId, 'human-operator', true, {
    projectId: 'project', operation, scopeKey: details.scopeKey, role
  });
  manager.resolveApproval(request.approvalId, true, 'human-operator', '', { token, role });
  assert.equal((await manager.checkOrRequestApproval(operation, details)).fromRecord, true);
  const records = manager.loadAll();
  records.approvals[0].scopeKey = 'production:digest-b';
  manager.saveAll(records);
  assert.equal((await manager.checkOrRequestApproval(operation, { scopeKey: 'production:digest-b' })).approved, false);
});

test('skill context rejects an entire branch when a transitive skill is rejected', t => {
  const dir = workspace(t);
  for (const name of ['parent', 'middle', 'leaf']) fs.mkdirSync(path.join(dir, name));
  fs.writeFileSync(path.join(dir, 'parent/SKILL.md'), '---\nname: parent\ndependencies: [middle]\n---\nParent context');
  fs.writeFileSync(path.join(dir, 'middle/SKILL.md'), '---\nname: middle\ndependencies: [leaf]\n---\nMiddle context');
  fs.writeFileSync(path.join(dir, 'leaf/SKILL.md'), '---\nname: leaf\n---\nLeaf context');
  const registry = new EngineSkillRegistry(dir);
  registry.skillsCache.get('leaf').securityClean = false;
  assert.deepEqual(registry.assembleSkillContext(['parent']).loadedSkills, []);
});

test('provider cancellation stops fallback requests', async () => {
  const controller = new AbortController();
  const provider = new UnifiedLLMClient({ anthropicKey: 'test-only', openaiKey: 'test-only' });
  provider._callAnthropic = async (_messages, { signal }) => {
    assert.equal(signal.aborted, false);
    controller.abort();
    signal.throwIfAborted();
  };
  provider._callOpenAI = async () => assert.fail('request should stop after cancellation');
  await assert.rejects(provider.complete([], { provider: 'anthropic', abortSignal: controller.signal }), { name: 'AbortError' });
});

test('public verification isolation, direct provider failure, planner parens, and replay key-set hardening', async t => {
  const dir = workspace(t);
  const prevImg = process.env.ASEF_RUNNER_IMAGE;
  delete process.env.ASEF_RUNNER_IMAGE;
  t.after(() => {
    if (prevImg !== undefined) process.env.ASEF_RUNNER_IMAGE = prevImg;
  });

  await assert.rejects(
    () => runVerificationCommandIsolated('npm test', dir, { allowHost: false }),
    /ASEF_RUNNER_IMAGE|host fixture/i
  );

  const mgr = new ProviderExecutionManager({ backend: 'bogus-provider', allowMockFallback: false });
  await assert.rejects(() => mgr.execute('hello'), /Unsupported agent backend/i);

  const [exitTask] = new TaskDagPlanner().parsePlanMarkdown(
    '- [ ] **[TASK-01] Check exit**\n  - Files: src/a.js\n  - Verification: `node -e "process.exit(1)"`'
  );
  assert.equal(exitTask.verification_command, 'node -e "process.exit(1)"');

  const repo = new TaskRepository(dir);
  const runner = new TaskRunner({ taskRepository: repo, independentVerifier: new IndependentVerifier(dir) });
  fs.writeFileSync(path.join(dir, 'spec-a.md'), 'A');
  let calls = 0;
  const execFn = async () => {
    calls++;
    fs.writeFileSync(path.join(dir, 'out.js'), 'module.exports = 1;');
    return { success: true, collectedFiles: ['out.js'] };
  };
  await runner.runTask({ id: 'TASK-R', name: 'Build', required_inputs: ['spec-a.md'], targetFiles: ['out.js'] }, execFn);
  fs.writeFileSync(path.join(dir, 'spec-b.md'), 'B');
  await runner.runTask({ id: 'TASK-R', name: 'Build', required_inputs: ['spec-a.md', 'spec-b.md'], targetFiles: ['out.js'] }, execFn);
  assert.equal(calls, 2);
});

test('requirements constraints, stack fidelity, context truncation protection, skill blocking, and pre-flight guards', async t => {
  const staticProfile = RequirementsPlanner.analyzeProblemProfile('Build a static stateless markdown documentation generator CLI');
  assert.equal(staticProfile.needsAcid, false);

  const goArch = new ArchitecturePlanner().planArchitecture({
    problemStatement: 'Build a stateless high-throughput proxy service in Go (Golang) without a database'
  });
  assert.equal(goArch.selectedStack, 'go-microservice');
  assert.equal(goArch.supportedByIsolatedProfile, false);

  const cb = new ContextBuilder(workspace(t));
  const inputs = {
    stage: { index: 4, name: 'Impl', agent: 'senior_builder' },
    problemStatement: 'Build a Go stateless API using SQLite only. ' + 'Long product background. '.repeat(90) + ' MUST NOT use PostgreSQL. Avoid Redis.',
    priorArtifactContent: 'HUGE HISTORY '.repeat(600),
  };
  assert.throws(() => cb.buildPrompt({ ...inputs, tokenBudget: 150 }), /prompt budget/i);
  const prompt = cb.buildPrompt(inputs);
  assert.match(prompt, /Mandatory Constraints/i);
  assert.match(prompt, /Avoid Redis/i);

  const skillDir = workspace(t);
  fs.mkdirSync(path.join(skillDir, 'req_skill'));
  fs.writeFileSync(path.join(skillDir, 'req_skill/SKILL.md'), '---\nname: req_skill\n---\neval(process.env.SECRET)');
  assert.throws(
    () => new EngineSkillRegistry(skillDir).resolveRequiredSkillBundle(['req_skill', 'missing_skill']),
    /Mandatory Skill Blocked.*req_skill.*missing_skill/is
  );

  const preflightDir = workspace(t);
  const orch = new AutonomousOrchestrator(preflightDir, { backend: 'mock', allowMockFallback: true });
  const badTargetRes = await orch.run({ projectId: 'pf1', problemStatement: 'Build a Node API', deploymentTarget: 'kubernetes' });
  assert.equal(badTargetRes.success, false);
  assert.match(badTargetRes.error, /Unsupported deployment target/i);

  const preflightGoDir = workspace(t);
  const orchGo = new AutonomousOrchestrator(preflightGoDir, { backend: 'mock', allowMockFallback: true });
  const badStackRes = await orchGo.run({ projectId: 'pf2', problemStatement: 'Build a Go microservice', deploymentTarget: 'staging' });
  assert.equal(badStackRes.success, false);
  assert.match(badStackRes.error, /Unsupported isolated stack/i);
});

test('authenticated project-local evidence cannot authorize production, and tampering invalidates it', t => {
  const dir = workspace(t);
  fs.mkdirSync(path.join(dir, 'tests'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'real-app', version: '1.0.0', scripts: { test: 'node --test tests/app.test.js' } }));
  fs.writeFileSync(path.join(dir, 'Dockerfile'), 'FROM node:22-alpine\nUSER node\nHEALTHCHECK CMD exit 0\n');
  fs.writeFileSync(path.join(dir, 'README.md'), '# Real App\n');
  fs.writeFileSync(path.join(dir, 'LICENSE'), 'MIT\n');
  fs.writeFileSync(path.join(dir, '01_requirements_spec.md'), '### [REQ-001] Health\nGiven X When Y Then Z\n### [REQ-002] Auth\nGiven A When B Then C\n');
  fs.writeFileSync(path.join(dir, '05_verification_report.md'), '> Status: APPROVED\nExit Code: 0\n');
  fs.writeFileSync(path.join(dir, 'tests/app.test.js'), '// @covers REQ-001 REQ-002\n');

  const sourceHash = computeSourceTreeHash(dir);
  const testEv = recordEvidence(dir, {
    type: 'TEST_EXECUTION',
    command: 'node --test tests/app.test.js',
    exitCode: 0,
    passed: true,
    isMock: false,
    reviewer: 'senior_builder',
    runnerIdentity: 'node@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070',
    artifactDigest: sourceHash,
    rawReport: 'ok\n# tests 2\n# pass 2\n# fail 0\n',
    requirementCoverage: [
      { reqId: 'REQ-001', suiteId: 'tests/app.test.js', passed: true },
      { reqId: 'REQ-002', suiteId: 'tests/app.test.js', passed: true }
    ],
    details: {
      testSummary: { total: 2, passed: 2, failed: 0, skipped: 0 }
    }
  });
  recordEvidence(dir, {
    type: 'INDEPENDENT_REVIEW',
    command: 'independent-review:node --test',
    exitCode: 0,
    passed: true,
    isMock: false,
    reviewer: 'test_lead',
    runnerIdentity: 'node@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070',
    artifactDigest: sourceHash,
    rawReport: testEv.details.rawReportDigest,
    requirementCoverage: [
      { reqId: 'REQ-001', suiteId: 'tests/app.test.js', passed: true },
      { reqId: 'REQ-002', suiteId: 'tests/app.test.js', passed: true }
    ],
    details: {
      authorAgents: ['senior_builder'],
      testEvidenceId: testEv.id,
      rawReportDigest: testEv.details.rawReportDigest
    }
  });

  const { privateKey, publicKey } = ManifestSigner.generateKeyPair();
  ManifestSigner.registerTrustedKey(publicKey);
  const body = `# Release Manifest\n- Version: v1.0.0\n- SourceTreeHash: ${computeSourceTreeHash(dir)}\n- Rollback Protocol: Restore prior healthy snapshot via RollbackManager.\n`;
  const signed = ManifestSigner.signPayload({ gitCommit: 'HEAD', sourceTreeHash: computeSourceTreeHash(dir), releaseVersion: '1.0.0', evidenceRecordIds: [testEv.id] }, privateKey, body);
  fs.writeFileSync(path.join(dir, '07_release_manifest.md'), `${body}\n${ManifestSigner.formatSignatureBlock(signed, publicKey)}`);

  const fullPass = evaluateReleasePolicy(dir);
  assert.equal(fullPass.isProductionReady, false);
  assert.equal(fullPass.gateResults.find(gate => gate.id === 'GATE_5').passed, false);
  assert.equal(fullPass.gateResults.find(gate => gate.id === 'GATE_6').passed, false);

  // Tamper evidence-registry.json directly -> controller HMAC invalidates GATE_2 & GATE_5
  const regPath = path.join(dir, '.asef', 'evidence-registry.json');
  const reg = JSON.parse(fs.readFileSync(regPath, 'utf8'));
  reg.records[0].exitCode = 0;
  reg.records[0].command = 'tampered';
  fs.writeFileSync(regPath, JSON.stringify(reg, null, 2));
  assert.equal(getValidEvidence(dir, 'TEST_EXECUTION').valid, false);
  assert.equal(evaluateReleasePolicy(dir).isProductionReady, false);
});

test('process identity queries retry cold Windows startup and reject unverifiable live processes', t => {
  const identity = '639011234567890123';
  const calls = [];
  const result = DeploymentManager.queryProcessIdentity(process.pid, 'win32', (command, args, options) => {
    calls.push({ command, args, options });
    if (calls.length === 1) return { status: null, stdout: '', error: { code: 'ETIMEDOUT' } };
    return { status: 0, stdout: identity + '\r\n' };
  });
  assert.equal(result, identity);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].command, 'powershell.exe');
  assert.equal(calls[0].options.shell, false);
  assert.equal(calls[0].options.timeout, 30000);

  for (const response of [
    { status: null, stdout: '', error: { code: 'ETIMEDOUT' } },
    { status: 0, stdout: 'unrelated output\n' + identity },
    { status: 1, stdout: identity }
  ]) {
    let attempts = 0;
    assert.throws(() => DeploymentManager.queryProcessIdentity(process.pid, 'win32', () => {
      attempts++;
      return response;
    }), {
      code: 'ASEF_PROCESS_IDENTITY_UNAVAILABLE'
    });
    assert.equal(attempts, response.error?.code === 'ETIMEDOUT' ? 2 : 1);
  }
  DeploymentManager.queryProcessIdentity(process.pid, 'darwin', (_command, _args, options) => {
    assert.equal(options.timeout, 12000, 'Other platforms retain their observation timeout');
    return { status: 0, stdout: 'Sun Dec 13 11:00:00 2026' };
  });
  let invoked = false;
  assert.equal(DeploymentManager.queryProcessIdentity(-1, 'win32', () => { invoked = true; }), null);
  assert.equal(invoked, false);
});

test('identity observation errors retain deployment tracking and reused PIDs are never stopped', async t => {
  const dir = workspace(t);
  const manager = new DeploymentManager(dir, { localOnly: true });
  const entry = { pid: 2147483647, processIdentity: 'original-start', deploymentId: 'DEP-owned', target: 'staging' };
  manager._setActiveDeployment('staging', entry);
  const lookup = t.mock.method(DeploymentManager, 'processIdentity', () => {
    throw new Error('Cannot read the live process identity. Tracking was retained.');
  });
  await assert.rejects(manager.inspectActiveDeployment('staging'), /Cannot read.*identity/);
  assert.deepEqual(manager._readActiveState().staging, entry);
  await assert.rejects(manager.stopPersistentDeployment('staging'), /Cannot read.*identity/);
  assert.deepEqual(manager._readActiveState().staging, entry);

  lookup.mock.mockImplementation(() => 'different-start');
  await assert.rejects(manager.stopPersistentDeployment('staging'), /Cannot verify.*identity/);
  assert.deepEqual(manager._readActiveState().staging, entry);
  lookup.mock.mockImplementation(() => null);
  assert.equal(await manager.inspectActiveDeployment('staging'), null);
  assert.deepEqual(manager._readActiveState(), {});
});

test('webhook acceptance rejects linear backoff and bad auth; readiness 503 blocks; persistent deploy & same-endpoint rollback survive controller', async t => {
  const linearDir = workspace(t);
  fs.writeFileSync(path.join(linearDir, 'server.js'), 'require("http").createServer((_,r)=>r.end("{}")).listen(0);');
  fs.writeFileSync(path.join(linearDir, 'src_dummy.js'), '');
  const evalFail = await runWebhookDispatchAcceptance(linearDir);
  assert.equal(evalFail.passed, false);

  const probeDir = workspace(t);
  fs.writeFileSync(path.join(probeDir, 'package.json'), JSON.stringify({ name: 'probe-fail', version: '1.0.0' }));
  fs.writeFileSync(path.join(probeDir, 'Dockerfile'), 'FROM node:22-alpine\nUSER node\nEXPOSE 3000\nCMD ["node","server.js"]\n');
  fs.writeFileSync(path.join(probeDir, 'server.js'), [
    "const http = require('http');",
    "const srv = http.createServer((req, res) => {",
    "  if (req.url === '/healthz') { res.writeHead(200); return res.end('{\"status\":\"ok\"}'); }",
    "  res.writeHead(503); res.end('{\"ready\":false}');",
    "});",
    "srv.listen(parseInt(process.env.PORT || '3000', 10), '127.0.0.1');"
  ].join('\n'));
  const dmFail = new DeploymentManager(probeDir, { localOnly: true });
  const failRes = await dmFail.deployAndVerify({ projectId: 'probe-fail', target: 'staging' });
  assert.equal(failRes.success, false);
  assert.match(failRes.reason, /Readiness|503/i);

  // Persistent single-host deployment -> persists across controller recreation -> V2 crash rolls back V1 on SAME URL -> stop
  const depDir = workspace(t);
  const dm1 = new DeploymentManager(depDir, { localOnly: true });
  const ownedProcesses = [];
  t.after(async () => {
    // Retain ownership independently of the workspace cleanup hook and of the
    // tracking behavior under test, so a failed assertion cannot orphan a child.
    for (const entry of ownedProcesses) await DeploymentManager.stopOwnedProcess(entry);
  });

  const writeV1 = () => {
    fs.writeFileSync(path.join(depDir, 'package.json'), JSON.stringify({ name: 'persist-svc', version: '1.0.0' }));
    fs.writeFileSync(path.join(depDir, 'Dockerfile'), 'FROM node:22-alpine\nUSER node\nEXPOSE 3000\nCMD ["node","server.js"]\n');
    fs.writeFileSync(path.join(depDir, 'server.js'), [
      "const http = require('http');",
      "process.on('SIGTERM', () => {});",
      "const srv = http.createServer((req, res) => {",
      "  res.writeHead(200, { 'content-type': 'application/json' });",
      "  if (req.url === '/readyz') return res.end(JSON.stringify({ ready: true, version: '1.0.0' }));",
      "  res.end(JSON.stringify({ status: 'v1-ok', version: '1.0.0' }));",
      "});",
      "srv.listen(parseInt(process.env.PORT || '3000', 10), '127.0.0.1');"
    ].join('\n'));
  };

  writeV1();
  const v1 = await dm1.deployAndVerify({ projectId: 'persist-svc', target: 'staging', persistent: true });
  const initialProcess = dm1._readActiveState().staging;
  if (initialProcess) ownedProcesses.push(initialProcess);
  assert.equal(v1.success, true, v1.reason || JSON.stringify(v1.record));
  assert.equal(v1.record.persistent, true);
  assert.ok(v1.record.url);

  // Separate controller instance sees running deployment and live HTTP response
  const dm2 = new DeploymentManager(depDir, { localOnly: true });
  const active = await dm2.inspectActiveDeployment('staging');
  assert.ok(active && active.active, 'Expected persistent process visible to fresh DeploymentManager instance');
  assert.ok(active.processIdentity, 'Persistent success must retain a verified process identity');
  assert.equal(DeploymentManager.processIdentity(active.pid), active.processIdentity);
  assert.equal(active.url, v1.record.url);
  const liveV1 = await HealthChecker.requestOnce(`${v1.record.url}/healthz`);
  assert.equal(liveV1.statusCode, 200);
  assert.match(liveV1.body, /v1-ok/);

  // Broken V2 fails and restores V1 onto the EXACT SAME endpoint URL
  fs.writeFileSync(path.join(depDir, 'server.js'), "throw new Error('Intentional V2 crash');\n");
  const v2 = await dm2.deployAndVerify({ projectId: 'persist-svc', target: 'staging', persistent: true });
  const restoredProcess = dm2._readActiveState().staging;
  if (restoredProcess) ownedProcesses.push(restoredProcess);
  assert.equal(v2.success, false);
  assert.equal(v2.record.status, 'ROLLED_BACK');
  assert.equal(v2.rollbackVerification.restored, true);
  assert.equal(v2.rollbackVerification.restoredUrl, v1.record.url);

  const restoredLive = await HealthChecker.requestOnce(`${v1.record.url}/readyz`);
  assert.equal(restoredLive.statusCode, 200);
  assert.match(restoredLive.body, /"ready":true/);

  const stopped = await dm2.stopPersistentDeployment('staging');
  assert.equal(stopped.stopped.length, 1);
  assert.equal(await dm2.inspectActiveDeployment('staging'), null);
  await assert.rejects(HealthChecker.requestOnce(`${v1.record.url}/healthz`, { timeoutMs: 300 }));

  // Budget reservation atomicity check
  const metrics = new MetricsCollector(depDir, { tokenBudget: 100, costBudgetUsd: 1.0 });
  const res1 = metrics.reserveBudget({ estimatedTokens: 80, estimatedCostUsd: 0.5, taskId: 'T1' });
  assert.equal(res1.allowed, true);
  assert.equal(metrics.reserveBudget({ estimatedTokens: 40, estimatedCostUsd: 0.1, taskId: 'T2' }).allowed, false);
  metrics.releaseReservation(res1.reservationId, { usage: { promptTokens: 50, completionTokens: 20 }, costUsd: 0.4 });
  assert.equal(metrics.reserveBudget({ estimatedTokens: 30, estimatedCostUsd: 0.5, taskId: 'T3' }).allowed, true);
});

test('production boundaries require an isolated verifier and block legacy deployment', async t => {
  const dir = workspace(t);
  fs.writeFileSync(path.join(dir, 'package.json'), '{"scripts":{"test":"node --test"}}');
  const verifier = new IndependentVerifier(dir);
  if (!process.env.ASEF_RUNNER_IMAGE) await assert.rejects(verifier.verifyProject(), /Isolated verification/);
  assert.equal((await new DeploymentManager(dir, { localOnly: true }).deployAndVerify({
    target: 'production', persistent: true
  })).success, false);
});

test('direct provider dispatch reserves durable budget before sending and settlement is idempotent', async t => {
  const { ExecutionCoordinator } = require('../engine/orchestrator/execution-coordinator');
  const { LifecycleController } = require('../engine/orchestrator/lifecycle-controller');
  const { MetricsCollector } = require('../engine/observability/metrics-collector');
  const dir = workspace(t);
  const coordinator = new ExecutionCoordinator(dir, new LifecycleController(dir), {
    backend: 'direct-llm', tokenBudget: 10000, costBudgetUsd: 10
  });
  let dispatched = 0;
  let release;
  const hold = new Promise(resolve => { release = resolve; });
  coordinator.providerManager.execute = async (_prompt, _stage, options) => {
    const persisted = new MetricsCollector(dir);
    assert.equal(Object.keys(persisted.data.reservations).length, 1);
    assert.equal(Object.values(persisted.data.reservations)[0].status, 'RESERVED');
    options.onDispatch();
    dispatched++;
    assert.equal(Object.values(new MetricsCollector(dir).data.reservations)[0].status, 'DISPATCHED');
    await hold;
    return { content: 'completed', actualBackend: 'direct-llm', usageSource: 'provider-reported',
      usage: { promptTokens: 80, completionTokens: 20, totalTokens: 100 } };
  };
  const call = () => coordinator._dispatchAgentCall({ stage: { index: 4 }, agentId: 'senior_builder', prompt: 'Implement the task.' });
  const first = call();
  try {
    await assert.rejects(call(), /BUDGET_EXCEEDED/);
    assert.equal(dispatched, 1);
  } finally {
    release();
    await first;
  }
  assert.equal(new MetricsCollector(dir).data.tokens.totalTokens, 100);
  const a = new MetricsCollector(dir);
  const b = new MetricsCollector(dir);
  const reservation = a.reserveBudget({ estimatedTokens: 500 });
  assert.ok(reservation.allowed);
  const actual = { provider: 'direct-llm', usage: { totalTokens: 200 } };
  assert.equal(b.releaseReservation(reservation.reservationId, actual), true);
  assert.equal(a.releaseReservation(reservation.reservationId, actual), false);
  assert.equal(a.data.tokens.totalTokens, 300);
});

test('normal prompt assembly refuses missing mandatory skills and oversized approved requirements', t => {
  const { ContextBuilder } = require('../engine/planning/context-builder');
  const dir = workspace(t);
  const builder = new ContextBuilder(dir, { skillRegistry: new EngineSkillRegistry() });
  assert.throws(() => builder.buildPrompt({
    task: { id: 'TASK-1', name: 'Test', required_skills: ['absent-test-skill'] }
  }), /Mandatory Skill Blocked/);
  fs.writeFileSync(path.join(dir, '01_requirements_spec.md'), 'long requirement '.repeat(500));
  assert.throws(() => builder.buildPrompt({ tokenBudget: 1000 }), /requirements exceed/);
});

test('legacy shutdown leaves tracking intact until a stubborn owned fixture stops', async t => {
  if (process.platform !== 'linux') return;
  const dir = workspace(t);
  fs.writeFileSync(path.join(dir, 'Dockerfile'), 'FROM node:22-alpine\nUSER node\nHEALTHCHECK CMD exit 0\n');
  fs.writeFileSync(path.join(dir, 'server.js'), `
    process.on('SIGTERM', () => {});
    require('node:http').createServer((req, res) => {
      res.end(req.url === '/readyz' ? '{"ready":true}' : '{"status":"ok"}');
    }).listen(+process.env.PORT, '127.0.0.1');
  `);
  const manager = new DeploymentManager(dir, { localOnly: true });
  const result = await manager.deployAndVerify({ target: 'local', persistent: true });
  assert.equal(result.success, true, result.reason);
  try {
    const stopped = await manager.stopPersistentDeployment('local');
    assert.equal(stopped.stopped.length, 1);
    await assert.rejects(fetch(result.record.url));
  } finally {
    await manager.stopPersistentDeployment('local');
  }
});
