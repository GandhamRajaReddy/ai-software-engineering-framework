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
