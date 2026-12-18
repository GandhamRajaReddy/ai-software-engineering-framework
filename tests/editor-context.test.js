const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { buildContextPacket } = require('../engine/editor/context-packet');

function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'asef-context-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const framework = path.join(root, '.asef', 'framework');
  const artifacts = path.join(root, '.asef', 'editor', 'artifacts');
  fs.mkdirSync(framework, { recursive: true });
  fs.mkdirSync(artifacts, { recursive: true });
  const ref = (name, content) => {
    const filename = path.join(framework, name);
    fs.writeFileSync(filename, content);
    return { path: filename, sha256: crypto.createHash('sha256').update(content).digest('hex') };
  };
  fs.writeFileSync(path.join(artifacts, '01_requirements_spec.md'), '# Requirements\nREQ-001: Preserve keyboard navigation.\n');
  for (const name of ['02_tech_decision_record.md', '02_architecture_spec.md', '02_design_brief.md', 'architecture.json', '03_implementation_plan.md', 'tasks.json']) {
    fs.writeFileSync(path.join(artifacts, name), `Recorded design and dependency context: ${name}`);
  }
  const context = { projectDir: root, frameworkRoot: framework, artifactDir: artifacts,
    currentStage: 4, status: 'IN_PROGRESS', goal: 'Build an accessible project gallery.',
    limits: { maxReworkCycles: 3 }, blockers: [], stale: [],
    stage: { index: 4, name: 'Implementation', artifacts: ['04_patch_contract.md'] },
    nextTask: { id: 'TASK-002', dependsOn: ['TASK-001'], requirementIds: ['REQ-001'], files: ['gallery.js'], checks: ['node --test'], skills: ['frontend-design'] },
    artifacts: [{ name: '04_patch_contract.md', path: path.join(artifacts, '04_patch_contract.md'), exists: false }],
    guidance: { lifecycle: ref('guide.md', 'Read the complete workflow.'),
      skills: [{ id: 'frontend-design', ...ref('skill.md', 'Use accessible interaction patterns.'), dependencies: [] }],
      personas: [], templates: [], optionalReferences: [ref('extra.md', 'Optional background.')] },
    handoff: { nextAction: 'Implement TASK-002.', evidenceBoundary: 'Ordinary editor evidence.' }
  };
  return { root, framework, artifacts, ref, context };
}

test('context packet preserves the original objective, requirement reference and ready task within an exact byte budget', t => {
  const f = fixture(t);
  const packet = buildContextPacket(f.context, { budgetBytes: 8000 });
  assert.equal(packet.goal, f.context.goal);
  assert.deepEqual(packet.nextTask, f.context.nextTask);
  assert.ok(packet.requiredReferences.some(x => x.path.endsWith('01_requirements_spec.md')));
  assert.ok(packet.requiredReferences.some(x => x.path.endsWith('tasks.json')));
  assert.ok(packet.requiredReferences.some(x => x.roles.includes('skill:frontend-design')));
  assert.equal(packet.usage.modelContextBudgetEnforced, false);
  assert.equal(packet.usage.providerTokens, null);
  const bytes = Buffer.byteLength(JSON.stringify(packet, null, 2) + '\n');
  assert.equal(packet.usage.packetBytes, bytes);
  assert.ok(bytes <= 8000);
});

test('context budget cannot silently truncate the user objective or mandatory references', t => {
  const f = fixture(t); f.context.goal = 'Important requirement. '.repeat(1000);
  assert.throws(() => buildContextPacket(f.context, { budgetBytes: 4096 }), /mandatory|budget/i);
  assert.equal(f.context.goal.length, 'Important requirement. '.repeat(1000).length);
});

test('identical guidance is deduplicated by content while preserving all roles and paths', t => {
  const f = fixture(t);
  f.context.guidance.personas.push(f.ref('persona.md', 'Use accessible interaction patterns.'));
  const p = buildContextPacket(f.context);
  const refs = p.requiredReferences.filter(x => x.sha256 === f.context.guidance.skills[0].sha256);
  assert.equal(refs.length, 1);
  assert.ok(refs[0].roles.includes('persona'));
  assert.equal(refs[0].equivalentPaths.length, 2);
});

test('optional references are omitted explicitly before any mandatory input is dropped', t => {
  const f = fixture(t);
  const base = buildContextPacket(f.context, { budgetBytes: 12000 });
  for (let i = 0; i < 50; i++) f.context.guidance.optionalReferences.push(f.ref(`optional-${i}.md`, `Background ${i}`));
  const packet = buildContextPacket(f.context, { budgetBytes: Math.max(4096, base.usage.packetBytes + 200) });
  assert.ok(packet.omittedOptionalReferences > 0);
  assert.equal(packet.requiredReferences.length, base.requiredReferences.length);
  assert.equal(packet.goal, f.context.goal);
  assert.ok(packet.usage.packetBytes <= packet.usage.budgetBytes);
});

test('context packets reject a changed supposedly pinned reference', t => {
  const f = fixture(t); fs.appendFileSync(f.context.guidance.lifecycle.path, 'Changed.');
  assert.throws(() => buildContextPacket(f.context), /digest|changed/i);
});

test('context packets refuse references outside the product and linked source inputs', t => {
  const f = fixture(t);
  f.context.nextTask.files = ['../outside.js'];
  assert.throws(() => buildContextPacket(f.context), /path|outside/i);
  f.context.nextTask.files = ['gallery.js'];
  fs.writeFileSync(path.join(f.root, 'real.js'), 'real');
  fs.linkSync(path.join(f.root, 'real.js'), path.join(f.root, 'gallery.js'));
  assert.throws(() => buildContextPacket(f.context), /link|regular/i);
});

test('native usage separates emitted bytes from client counters and rejects duplicate or late settlement', t => {
  const { meterContextPacket } = require('../engine/editor/context-packet');
  const { summarizeUsage } = require('../engine/editor/native-usage');
  const packet = buildContextPacket(fixture(t).context);
  const meter = meterContextPacket(packet);
  const receipt = { client: 'codex', invocationId: 'private-synthetic-id', inputTokens: 12, outputTokens: 9, costMicrosUsd: 0 };
  for (const patch of [{ client: 'model' }, { prompt: 'never store' }, { inputTokens: 1.5 }, { outputTokens: -1 }]) {
    assert.throws(() => meter.report({ ...receipt, ...patch }));
  }
  meter.report(receipt);
  assert.throws(() => meter.report(receipt));
  const sample = meter.finish();
  assert.equal(sample.payloadBytes, packet.usage.packetBytes);
  assert.ok(!JSON.stringify(sample).includes(receipt.invocationId));
  assert.equal(packet.usage.providerTokens, null);
  const partial = meterContextPacket(packet);
  partial.report({ client: 'codex', invocationId: 'next', inputTokens: 4 });
  const observations = [sample, partial.finish()];
  assert.deepEqual(summarizeUsage(observations), { calls: 2, receipts: 2, payloadBytes: 2 * sample.payloadBytes,
    inputTokens: 16, outputTokens: null, costMicrosUsd: null });
  const unknown = meterContextPacket(packet);
  assert.equal(summarizeUsage([...observations, unknown.finish()]).inputTokens, null);
  assert.throws(() => unknown.report(receipt));
  assert.throws(() => summarizeUsage([sample, sample]));
  assert.throws(() => summarizeUsage([sample, { ...observations[1], inputTokens: Number.MAX_SAFE_INTEGER }]));
  assert.throws(() => meterContextPacket({ ...packet, goal: 'changed' }));
});

test('campaign preserves the declared denominator and requires interruption and staging evidence', () => {
  const { plan, summarize } = require('../benchmarks/editor-campaign/trials');
  const digest = () => crypto.randomBytes(32).toString('hex');
  const manifest = plan(digest());
  const empty = summarize(manifest, []);
  assert.equal(empty.counts['not-run'], 36);
  const attempt = { campaign: empty.campaign, id: 'agrimart-codex-3', log: digest(), repairs: 1,
    interventions: 0, elapsedMs: 10000, status: 'passed', ignored: 'private' };
  const keys = ['clientVersion', 'session', 'source', 'acceptance', 'security', 'build', 'interruption',
    'resume', 'staging', 'rollback', 'failures'];
  for (const key of keys) {
    assert.throws(() => summarize(manifest, [attempt]), /evidence/);
    attempt[key] = digest();
  }
  const other = (id, status) => ({ ...attempt, id, status, log: digest() });
  const report = summarize(manifest, [attempt, other('agrimart-codex-2', 'failed'),
    other('agrimart-codex-1', 'blocked'), { ...other('workshops-codex-1', 'passed'),
      interventions: 1, interventionLog: digest(), session: digest() }]);
  assert.deepEqual(report.counts, { 'first-pass': 0, repaired: 1, assisted: 1, failed: 1, blocked: 1, 'not-run': 32 });
  assert.equal(report.productionQualified, false);
  assert.ok(!JSON.stringify(report).includes('private'));
  assert.throws(() => summarize(manifest, [attempt, attempt]), /repeated/);
  assert.throws(() => summarize(manifest, [{ ...attempt, repairs: 4 }]), /budget/);
  assert.throws(() => summarize(manifest, [{ ...attempt, campaign: digest() }]), /unbound/);
  manifest.trials.pop();
  assert.throws(() => summarize(manifest, []), /declaration/);
});

test('campaign reserves a slot before dispatch and retains failed client exits without prompts', async t => {
  const { executeTrial } = require('../benchmarks/editor-campaign/trials');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'asef-trials-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const archive = path.join(directory, 'archive');
  fs.writeFileSync(archive, 'test input');
  const options = { archive, directory, id: 'reservations-codex-3', start() { throw new Error('private'); } };
  await assert.rejects(executeTrial(options), /Trial failed/);
  await assert.rejects(executeTrial(options), /EEXIST/);
  const files = fs.readdirSync(directory);
  assert.equal(files.filter(file => file.endsWith('.start.json')).length, 1);
  const raw = fs.readFileSync(path.join(directory, files.find(file => file.endsWith('.outcome.json'))), 'utf8');
  assert.doesNotMatch(raw, /private/);
  assert.equal(JSON.parse(raw).outcome, 'failed');
  const blocked = await executeTrial({ ...options, id: 'agrimart-codex-1', start({ problem }) {
    assert.match(problem, /PostgreSQL/);
    return { status: 'blocked', log: 'a'.repeat(64), interventions: 0, repairs: 0 };
  } });
  assert.equal(blocked.outcome, 'blocked');
});

test('campaign inventory recovers evidence across restarts and counts interrupted reservations', async t => {
  const { executeTrial, inventory, plan } = require('../benchmarks/editor-campaign/trials');
  const { meter } = require('../engine/editor/native-usage');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'asef-recovery-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const archive = path.join(directory, 'archive');
  fs.writeFileSync(archive, 'trial');
  const manifest = plan(crypto.createHash('sha256').update('trial').digest('hex'));
  const { campaign } = inventory(manifest, directory);
  const id = 'workshops-codex-1';
  const digest = () => crypto.randomBytes(32).toString('hex');
  const usage = meter({ input: 'private' });
  usage.report({ client: 'codex', invocationId: 'private', outputTokens: 17 });
  const sample = { ...usage.finish(), prompt: 'private' };
  const start = async () => {
    await new Promise(resolve => setTimeout(resolve, 5));
    return { status: 'passed', log: digest(), repairs: 0, interventions: 0, session: digest(),
      source: digest(), acceptance: digest(), clientVersion: digest(), build: digest(),
      security: digest(), usage: [sample], notes: 'private' };
  };
  await executeTrial({ directory, archive, id, start });
  const file = path.join(directory, campaign + '-' + id + '.outcome.json');
  const raw = fs.readFileSync(file, 'utf8');
  assert.doesNotMatch(raw, /private/);
  const result = JSON.parse(raw);
  assert.match(result.attempt.acceptance, /^[a-f0-9]{64}$/);
  assert.equal(inventory(manifest, directory).trials[0].usage.outputTokens, 17);
  await assert.rejects(executeTrial({ directory, archive, id: 'workshops-codex-3', start() { throw Error(); } }));
  fs.writeFileSync(path.join(directory, campaign + '-agrimart-codex-1.start.json'),
    JSON.stringify({ campaign, id: 'agrimart-codex-1', started: Date.now() }));
  const report = inventory(manifest, directory);
  const replay = require('node:child_process').execFileSync(process.execPath, [
    require.resolve('../benchmarks/editor-campaign/trials'), manifest.archiveDigest, '--records', directory
  ]);
  assert.deepEqual(JSON.parse(replay), { manifest, ...report });
  assert.equal(report.counts['first-pass'], 1);
  assert.equal(report.counts.failed, 2);
  assert.equal(report.counts['not-run'], 33);
  assert.equal(report.trials.find(x => x.id === 'agrimart-codex-1').reason, 'missing-outcome');
  assert.equal(report.productionQualified, false);
  const altered = change => {
    const copy = structuredClone(result);
    change(copy);
    fs.writeFileSync(file, JSON.stringify(copy));
    assert.throws(() => inventory(manifest, directory));
  };
  altered(v => { delete v.attempt.security; });
  altered(v => { v.started++; });
  altered(v => { v.id = 'workshops-codex-2'; });
  altered(v => { v.outcome = 'assisted'; });
  fs.writeFileSync(file, raw);
  await executeTrial({ directory, archive, id: 'workshops-codex-2', start });
  assert.throws(() => inventory(manifest, directory), /Repeated client invocation/);
});

test('campaign expires an unresponsive client and never replaces the failed reservation', async t => {
  const { executeTrial, inventory, plan } = require('../benchmarks/editor-campaign/trials');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'asef-timeout-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const archive = path.join(directory, 'archive');
  fs.writeFileSync(archive, 'input');
  const manifest = plan(crypto.createHash('sha256').update('input').digest('hex'));
  const id = 'agrimart-codex-1';
  const budget = manifest.maxMinutes * 60000;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let signal, finish;
  const options = { archive, directory, id, start(_, cancellation) {
    signal = cancellation;
    return new Promise(resolve => { finish = resolve; });
  } };
  const pending = executeTrial(options);
  t.mock.timers.tick(budget - 1);
  assert.equal(signal.aborted, false);
  t.mock.timers.tick(1);
  assert.equal(signal.aborted, true);
  await assert.rejects(pending, /Trial failed/);
  finish({ status: 'blocked', log: 'a'.repeat(64), interventions: 0, repairs: 0 });
  await assert.rejects(executeTrial(options), /EEXIST/);
  const report = inventory(manifest, directory);
  assert.equal(report.counts.failed, 1);
  assert.equal(report.counts['not-run'], 35);
  assert.equal(report.trials.find(x => x.id === id).reason, 'deadline');
});

test('campaign rejects a synchronous overrun even if the system clock moves back', async t => {
  const { executeTrial } = require('../benchmarks/editor-campaign/trials');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'asef-late-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const archive = path.join(directory, 'archive');
  fs.writeFileSync(archive, 'input');
  let now = 0;
  t.mock.method(require('node:perf_hooks').performance, 'now', () => now);
  let clock = Date.now();
  t.mock.method(Date, 'now', () => clock);
  await assert.rejects(executeTrial({ archive, directory, id: 'workshops-codex-1', start() {
    clock -= 100;
    now += 7200000;
    return { status: 'blocked', log: 'b'.repeat(64), interventions: 0, repairs: 0 };
  } }), /Trial failed/);
  const file = fs.readdirSync(directory).find(name => name.endsWith('.outcome.json'));
  const outcome = JSON.parse(fs.readFileSync(path.join(directory, file)));
  assert.equal(outcome.elapsedMs, now);
  assert.equal(outcome.reason, 'deadline');
});
