const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const DEFAULT_BUDGET = 24000;
const MAX_REFERENCE_BYTES = 2 * 1024 * 1024;
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const serializedBytes = value => Buffer.byteLength(JSON.stringify(value, null, 2) + '\n');

function reference(projectDir, filename, role, { expectedDigest, missing = false } = {}) {
  const full = path.resolve(filename);
  const relative = path.relative(projectDir, full);
  if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error('Context reference path is outside the product workspace.');
  }
  const parts = relative.split(path.sep);
  let current = projectDir;
  for (let i = 0; i < parts.length; i++) {
    current = path.join(current, parts[i]);
    let stat;
    try { stat = fs.lstatSync(current); }
    catch (error) {
      if (error.code === 'ENOENT' && missing) return { path: relative.split(path.sep).join('/'), roles: [role], exists: false };
      throw error;
    }
    if (stat.isSymbolicLink() || i < parts.length - 1 && !stat.isDirectory() ||
        i === parts.length - 1 && (!stat.isFile() || stat.nlink !== 1)) {
      throw new Error('Context references must be regular files without links.');
    }
    if (i === parts.length - 1 && stat.size > MAX_REFERENCE_BYTES) throw new Error('Context reference exceeds its bounded file size.');
  }
  const bytes = fs.readFileSync(full);
  const sha256 = hash(bytes);
  if (expectedDigest && expectedDigest !== sha256) throw new Error('Pinned context reference digest changed.');
  return { path: relative.split(path.sep).join('/'), roles: [role], exists: true, bytes: bytes.length,
    sha256, equivalentPaths: [relative.split(path.sep).join('/')] };
}

function sourceReference(projectDir, relative) {
  if (typeof relative !== 'string' || !relative || path.isAbsolute(relative) || relative.includes('\\') ||
      relative.includes(':') || relative.split('/').some(part => !part || part === '.' || part === '..')) {
    throw new Error('Invalid context source path.');
  }
  const name = path.posix.basename(relative);
  if (name === '.env' || name.startsWith('.env.') && name !== '.env.example' || /\.(pem|key|p12|pfx)$/i.test(name)) {
    return { path: relative, roles: ['task-source'], withheld: 'Private configuration: use documented variable names, not secret contents.' };
  }
  return reference(projectDir, path.join(projectDir, ...relative.split('/')), 'task-source', { missing: true });
}

function deduplicate(references) {
  const result = [];
  const byDigest = new Map();
  for (const item of references) {
    const key = item.sha256 || `missing:${item.path}`;
    const prior = byDigest.get(key);
    if (!prior) { result.push(item); byDigest.set(key, item); continue; }
    prior.roles = [...new Set([...prior.roles, ...item.roles])];
    if (item.exists) prior.equivalentPaths = [...new Set([...prior.equivalentPaths, ...item.equivalentPaths])];
  }
  return result;
}

function measure(packet) {
  // The byte-count field is part of the printed JSON; settle its own digit width.
  for (let i = 0; i < 8; i++) {
    const size = serializedBytes(packet);
    if (packet.usage.packetBytes === size) return size;
    packet.usage.packetBytes = size;
  }
  throw new Error('Context packet size did not stabilize.');
}

function buildContextPacket(context, { budgetBytes = DEFAULT_BUDGET } = {}) {
  if (!Number.isSafeInteger(budgetBytes) || budgetBytes < 2048 || budgetBytes > 262144) {
    throw new Error('Context packet budget must be 2048–262144 bytes.');
  }
  const root = fs.realpathSync(context.projectDir);
  const required = [];
  const add = (item, role) => required.push(reference(root, item.path, role, { expectedDigest: item.sha256 }));
  const requirements = path.join(context.artifactDir, '01_requirements_spec.md');
  if (context.currentStage >= 2) required.push(reference(root, requirements, 'requirements-and-acceptance'));
  if (context.currentStage >= 3) {
    for (const name of ['02_tech_decision_record.md', '02_architecture_spec.md', '02_design_brief.md', 'architecture.json']) {
      required.push(reference(root, path.join(context.artifactDir, name), 'approved-design'));
    }
  }
  if (context.currentStage >= 4) {
    for (const name of ['03_implementation_plan.md', 'tasks.json']) {
      required.push(reference(root, path.join(context.artifactDir, name), 'task-plan-and-dependencies'));
    }
  }
  add(context.guidance.lifecycle, 'editor-lifecycle');
  for (const item of context.guidance.skills) add(item, `skill:${item.id}`);
  for (const item of context.guidance.personas) add(item, 'persona');
  for (const item of context.guidance.templates) add(item, 'read-only-template');
  for (const item of context.artifacts) required.push(reference(root, item.path, 'current-stage-artifact', { missing: true }));

  const packet = {
    schemaVersion: 1, mode: 'native-editor-context-packet', projectDir: root,
    goal: context.goal, currentStage: context.currentStage, status: context.status,
    limits: context.limits, blockers: context.blockers, stale: context.stale,
    ...(context.acceptanceProfile ? { acceptanceProfile: context.acceptanceProfile } : {}),
    architecture: context.architecture, readyTaskIds: context.readyBatch?.map(task => task.id),
    nextTask: context.nextTask, nextAction: context.handoff.nextAction,
    requiredReferences: deduplicate(required),
    sourceReferences: (context.nextTask?.files || []).map(filename => sourceReference(root, filename)),
    optionalReferences: [], omittedOptionalReferences: context.guidance.optionalReferences.length,
    readingPolicy: 'Read the complete original objective and requirements. Read every mandatory reference needed for the current task; references are not summaries of their content. Reuse prior reads only when their SHA-256 is unchanged. Optional references may be omitted. User and native editor instructions remain authoritative.',
    authority: 'editor-progress', productionReady: false,
    evidenceBoundary: context.handoff.evidenceBoundary,
    usage: { budgetBytes, packetBytes: 0, modelContextBudgetEnforced: false, providerTokens: null,
      scope: 'This bounds the emitted JSON packet only. The editor controls subsequent file reads, model context, tokens and billing.' }
  };
  const minimum = measure(packet);
  if (minimum > budgetBytes) {
    throw new Error(`Context budget cannot contain mandatory inputs (${minimum} bytes required, ${budgetBytes} allowed). Increase --budget-bytes; the objective and mandatory references were not truncated.`);
  }
  const known = new Set(packet.requiredReferences.filter(x => x.sha256).map(x => x.sha256));
  for (const item of context.guidance.optionalReferences) {
    const candidate = reference(root, item.path, 'optional-background', { expectedDigest: item.sha256 });
    if (known.has(candidate.sha256)) { packet.omittedOptionalReferences--; continue; }
    packet.optionalReferences.push(candidate);
    packet.omittedOptionalReferences--;
    if (measure(packet) > budgetBytes) {
      packet.optionalReferences.pop();
      packet.omittedOptionalReferences++;
    } else known.add(candidate.sha256);
  }
  measure(packet);
  return packet;
}

function getEditorContextPacket(projectDir, { additionalSkills = [], budgetBytes = DEFAULT_BUDGET } = {}) {
  const context = require('./workflow').getEditorContext(projectDir, { additionalSkills });
  return buildContextPacket(context, { budgetBytes });
}

function meterContextPacket(packet) {
  if (packet?.mode !== 'native-editor-context-packet' || packet.usage?.packetBytes !== serializedBytes(packet)) {
    throw new Error('Expected a measured native editor packet.');
  }
  return require('./native-usage').meter(packet, true);
}

module.exports = { buildContextPacket, getEditorContextPacket, meterContextPacket };
