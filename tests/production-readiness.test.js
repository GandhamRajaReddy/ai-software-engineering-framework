const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { writeArtifactSafely } = require('../cli/artifact-integrity-manager');
const { computeSourceTreeHash, getValidEvidence } = require('../cli/evidence-registry');
const { evaluateReleasePolicy } = require('../cli/release-policy-engine');
const { TaskDagScheduler } = require('../cli/task-dag-scheduler');
const { ApprovalManager } = require('../engine/governance/approval-manager');
const { EventStore } = require('../engine/persistence/event-store');
const { TaskRepository } = require('../engine/persistence/task-repository');
const { TaskDagPlanner } = require('../engine/planning/task-dag-planner');
const { EngineSkillRegistry } = require('../engine/registries/skill-registry');
const { TaskRunner } = require('../engine/runtime/task-runner');
const { IndependentVerifier } = require('../engine/verification/independent-verifier');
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
  const report = await new IndependentVerifier(dir).verifyProject();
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
