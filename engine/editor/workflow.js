const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const architecture = require('./architecture');
const installer = require('./installer');
const observations = require('./observations');
const deployment = require('./deployment-observation');
const staticAcceptance = require('./static-acceptance');
const DEPLOYMENT_OBSERVATION = '.asef/editor/deployment-observation.json';
const { FileLock, atomicWriteFileSync } = require('../persistence/persistence-adapter');
const { STAGES } = require('../../cli/stages-config');

const sha256 = value => crypto.createHash('sha256').update(value).digest('hex');
const CHECK_KINDS = ['build', 'test', 'browser', 'accessibility', 'security'];
const ARTIFACTS = [
  ['00_problem_statement.md'], ['01_requirements_spec.md'],
  ['02_tech_decision_record.md', '02_architecture_spec.md', '02_design_brief.md', 'architecture.json'],
  ['03_implementation_plan.md', 'tasks.json'], ['04_patch_contract.md'],
  ['05_verification_report.md', 'verification.json'], ['06_deployment_plan.md'], ['07_delivery_report.md']
];
const SKILLS = [
  ['evidence-based-stack-selection'], ['evidence-based-stack-selection'],
  ['evidence-based-stack-selection', 'frontend-design', 'web-design-guidelines'],
  ['token-budget-optimization'],
  ['surgical-implementation-tdd', 'full-output-enforcement', 'frontend-design', 'web-design-guidelines'],
  ['verification-before-completion', 'webapp-testing', 'skillspector-security-audit'],
  ['production-deployment-gate'], ['verification-before-completion', 'production-deployment-gate']
];
const PERSONAS = [
  ['orchestrator', 'requirements_analyst'], ['requirements_analyst'], ['system_architect', 'design_critic'],
  ['task_planner'], ['senior_builder'], ['test_lead', 'security_auditor'], ['devops_engineer'], ['orchestrator']
];
const EDITOR_STAGES = STAGES.map((stage, index) => ({ ...stage, artifacts: ARTIFACTS[index],
  skills: SKILLS[index], personas: PERSONAS[index],
  targetArtifact: ARTIFACTS[index][0],
  template: index === 7 ? null : stage.template,
  name: index === 6 ? 'Deployment preparation' : index === 7 ? 'Delivery record' : stage.name,
  description: index === 3 ? 'Plan dependency-ordered website tasks with requirement mappings, declared files, skills and executable checks.'
    : index === 5 ? 'Record fresh build, test, browser, accessibility and security observations mapped to every requirement.'
      : index === 6 ? 'Prepare the chosen deployment target, configuration and recovery instructions; record missing access explicitly.'
        : index === 7 ? 'Report observed development checks, deployment preparation and outstanding qualifications without granting production authority.'
          : stage.description }));

function fail(message) { throw new Error(`Editor workflow: ${message}`); }
function plain(value, allowed, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).some(key => !allowed.includes(key))) fail(`Invalid ${label} fields.`);
}
function text(value, label, max = 4000) {
  if (typeof value !== 'string' || !value.trim() || value.length > max || value.includes('\0')) fail(`Invalid ${label}.`);
  return value;
}
function strings(value, label, { minimum = 0, maximum = 256, pattern = null } = {}) {
  if (!Array.isArray(value) || value.length < minimum || value.length > maximum ||
      value.some(item => typeof item !== 'string' || !item.trim() || item.length > 4000 || pattern && !pattern.test(item)) ||
      new Set(value).size !== value.length) fail(`Invalid ${label}.`);
  return value;
}
function contained(root, relative, { required = false, directory = false, source = false } = {}) {
  if (typeof relative !== 'string' || !relative || relative.includes('\\') || relative.includes(':') ||
      /[\x00-\x1f<>"|?*]/.test(relative) || path.isAbsolute(relative) ||
      relative.split('/').some(piece => !piece || piece === '.' || piece === '..' || /[. ]$/.test(piece) ||
        /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]|conin\$|conout\$)(?:\.|$)/i.test(piece)) ||
      source && ['.asef', '.git', 'node_modules'].includes(relative.split('/')[0].toLowerCase())) fail(`Unsafe contained path: ${relative}`);
  let current = root;
  const parts = relative.split('/');
  for (let i = 0; i < parts.length; i++) {
    current = path.join(current, parts[i]);
    let stat;
    try { stat = fs.lstatSync(current); } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      if (required) fail(`Required ${directory ? 'directory' : 'file'} does not exist: ${relative}`);
      return path.join(root, ...parts);
    }
    if (stat.isSymbolicLink()) fail(`Symlinked path is not permitted: ${relative}`);
    if (i < parts.length - 1 || directory) {
      if (!stat.isDirectory()) fail(`Expected directory path: ${relative}`);
    } else if (!stat.isFile() || stat.nlink > 1) fail(`Expected an unlinked regular file: ${relative}`);
  }
  return current;
}
function ensureDirectory(root, relative) {
  let prefix = '';
  for (const part of relative.split('/')) {
    prefix = prefix ? `${prefix}/${part}` : part;
    const filename = contained(root, prefix, { directory: true });
    try { fs.mkdirSync(filename, { mode: 0o700 }); } catch (error) { if (error.code !== 'EEXIST') throw error; }
    contained(root, prefix, { required: true, directory: true });
  }
}
function readJson(filename, limit = 2 * 1024 * 1024) {
  const stat = fs.lstatSync(filename);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink > 1 || stat.size > limit) fail('JSON authority must be a bounded regular file.');
  try { return JSON.parse(fs.readFileSync(filename, 'utf8')); } catch (error) { fail(`Malformed JSON: ${path.basename(filename)} (${error.message})`); }
}
function editorPaths(projectDir, { create = false } = {}) {
  const binding = installer.verifyEditorInstallation(projectDir);
  const root = fs.realpathSync(binding.projectDir);
  if (create) for (const relative of ['.asef/editor/artifacts', '.asef/editor/observations']) ensureDirectory(root, relative);
  const workflowDir = contained(root, '.asef/editor', { required: true, directory: true });
  return { ...binding, projectDir: root, workflowDir,
    artifactDir: contained(root, '.asef/editor/artifacts', { required: !create, directory: true }),
    stateFile: contained(root, '.asef/editor/workflow.json'),
    lockFile: contained(root, '.asef/editor/workflow.lock') };
}
function initialStage(index) { return { index, status: 'PENDING', summary: '', artifacts: {}, sourceHash: null, observationIds: [] }; }
function readState(p) {
  const state = readJson(contained(p.projectDir, '.asef/editor/workflow.json', { required: true }));
  if (state.schemaVersion !== 1 || state.authority !== 'editor-progress' || state.productionReady !== false ||
      state.frameworkDigest !== p.frameworkDigest || !Number.isInteger(state.currentStage) || state.currentStage < 0 || state.currentStage > 7 ||
      !Number.isInteger(state.reworkCycles) || state.reworkCycles < 0 || !Number.isInteger(state.limits?.maxReworkCycles) ||
      state.limits.maxReworkCycles < 0 || state.limits.maxReworkCycles > 20 ||
      state.reworkCycles > state.limits.maxReworkCycles || !Array.isArray(state.stages) || state.stages.length !== 8 ||
      !Array.isArray(state.history) || state.history.length > 2048 || !['ACTIVE', 'BLOCKED', 'DELIVERY_RECORDED'].includes(state.status)) fail('Invalid persisted workflow or changed framework binding.');
  text(state.goal, 'original goal', 20000);
  strings(state.blockers, 'blockers');
  for (const [index, stage] of state.stages.entries()) {
    if (stage.index !== index || !['PENDING', 'COMPLETED', 'BLOCKED'].includes(stage.status) ||
        !stage.artifacts || typeof stage.artifacts !== 'object' || Array.isArray(stage.artifacts) ||
        Object.entries(stage.artifacts).some(([name, digest]) => !ARTIFACTS[index].includes(name) || !/^[a-f0-9]{64}$/.test(digest)) ||
        stage.sourceHash !== null && !/^[a-f0-9]{64}$/.test(stage.sourceHash) ||
        index < state.currentStage && stage.status !== 'COMPLETED' || index > state.currentStage && stage.status !== 'PENDING') fail('Invalid persisted stage progression.');
  }
  return state;
}
function save(p, state, event) {
  if (state.history.length >= 2048) fail('Editor checkpoint history limit reached; preserve this record before starting a new reviewed run.');
  state.updatedAt = new Date().toISOString();
  state.history.push({ ...event, at: state.updatedAt });
  contained(p.projectDir, '.asef/editor/workflow.json');
  atomicWriteFileSync(p.stateFile, JSON.stringify(state, null, 2) + '\n');
}
function artifact(p, name) {
  const filename = contained(p.artifactDir, name, { required: true });
  const stat = fs.statSync(filename);
  if (stat.size === 0 || stat.size > 1024 * 1024) fail(`Stage artifact must be nonempty and bounded: ${name}`);
  return { path: filename, sha256: sha256(fs.readFileSync(filename)) };
}
function requirementIds(p) {
  const file = artifact(p, '01_requirements_spec.md').path;
  const ids = [...new Set(fs.readFileSync(file, 'utf8').match(/\bREQ-\d{3,}\b/g) || [])];
  if (!ids.length || ids.length > 256) fail('Requirements artifact must declare bounded REQ identifiers.');
  return ids.sort();
}
function sameIds(actual, expected, label) {
  if (JSON.stringify([...actual].sort()) !== JSON.stringify([...expected].sort())) fail(`${label} must exactly cover the declared requirements.`);
}
function dependencySets(plan) {
  const byId = new Map(plan.tasks.map(task => [task.id, task])); const memo = new Map();
  const ancestors = id => {
    if (memo.has(id)) return memo.get(id);
    const result = new Set();
    for (const parent of byId.get(id).dependsOn) { result.add(parent); ancestors(parent).forEach(value => result.add(value)); }
    memo.set(id, result); return result;
  };
  plan.tasks.forEach(task => ancestors(task.id)); return memo;
}
function readPlan(p, { initial = false, checkRequirements = true } = {}) {
  const plan = readJson(artifact(p, 'tasks.json').path);
  plain(plan, ['schemaVersion', 'requirements', 'tasks'], 'task plan');
  if (plan.schemaVersion !== 1) fail('Unsupported task plan schema.');
  strings(plan.requirements, 'plan requirements', { minimum: 1, pattern: /^REQ-\d{3,}$/ });
  if (checkRequirements) sameIds(plan.requirements, requirementIds(p), 'Task plan');
  if (!Array.isArray(plan.tasks) || !plan.tasks.length || plan.tasks.length > 256) fail('Task plan must contain bounded executable tasks.');
  const ids = new Set(); const covered = new Set();
  for (const task of plan.tasks) {
    plain(task, ['id', 'requirementIds', 'dependsOn', 'files', 'checks', 'skills', 'status', 'completion'], 'task');
    if (!/^TASK-\d{3,}$/.test(task.id) || ids.has(task.id)) fail('Duplicate or invalid task identifier.');
    ids.add(task.id);
    strings(task.requirementIds, 'task requirements', { minimum: 1, pattern: /^REQ-\d{3,}$/ });
    if (task.requirementIds.some(id => !plan.requirements.includes(id))) fail('Unknown task requirement.');
    task.requirementIds.forEach(id => covered.add(id));
    strings(task.dependsOn, 'task dependencies', { pattern: /^TASK-\d{3,}$/ });
    strings(task.files, 'task files', { minimum: 1 }); task.files.forEach(file => contained(p.projectDir, file, { source: true }));
    strings(task.checks, 'task checks', { minimum: 1, maximum: 32 });
    strings(task.skills, 'task skills', { maximum: 24, pattern: /^[a-z0-9][a-z0-9-]*$/ });
    if (!['pending', 'completed'].includes(task.status) || initial && task.status !== 'pending' || task.status === 'pending' && task.completion) fail('Planning tasks must initially be pending; completion is recorded through checkpoints.');
    if (task.status === 'completed') {
      if (!task.completion || typeof task.completion.files !== 'object' || Array.isArray(task.completion.files) ||
          JSON.stringify(Object.keys(task.completion.files).sort()) !== JSON.stringify([...task.files].sort()) ||
          Object.values(task.completion.files).some(digest => !/^[a-f0-9]{64}$/.test(digest))) fail('Completed task lacks its recorded file observations.');
    }
  }
  sameIds([...covered], plan.requirements, 'Task coverage');
  const visiting = new Set(); const done = new Set(); const byId = new Map(plan.tasks.map(task => [task.id, task]));
  function visit(id) {
    if (visiting.has(id)) fail('Task dependency cycle.');
    if (!byId.has(id)) fail(`Unknown task dependency: ${id}`);
    if (done.has(id)) return;
    visiting.add(id); byId.get(id).dependsOn.forEach(visit); visiting.delete(id); done.add(id);
  }
  plan.tasks.forEach(task => visit(task.id));
  const ancestors = dependencySets(plan); const fileOwners = new Map();
  for (const task of plan.tasks) {
    if (task.status === 'completed' && task.dependsOn.some(id => byId.get(id).status !== 'completed')) fail('Completed task has incomplete prerequisites.');
    for (const file of task.files) {
      const key = process.platform === 'win32' ? file.toLowerCase() : file;
      for (const prior of fileOwners.get(key) || []) {
        if (!ancestors.get(task.id).has(prior) && !ancestors.get(prior).has(task.id)) fail('Tasks sharing an output file require an explicit dependency order.');
      }
      fileOwners.set(key, [...(fileOwners.get(key) || []), task.id]);
    }
  }
  if (initial) resolveSkills(p, [...new Set(plan.tasks.flatMap(task => task.skills))]);
  return plan;
}
function loadContract(root, filename) {
  const loaded = require('./reviewer-contract').readReviewerFile(root, filename);
  if (loaded.contract?.profile === staticAcceptance.PROFILE) return staticAcceptance.validateStaticContract(loaded);
  architecture.validateDynamicContract(loaded.contract);
  return loaded;
}
function reviewerPolicy(p, state) {
  const policy = state.acceptancePolicy;
  if (!policy) return null;
  const { contract, sha256: digest } = loadContract(p.projectDir, policy.path);
  if (digest !== policy.sha256 || contract.profile !== policy.profile) fail('The predeclared reviewer contract changed. Restore the reviewed file.');
  return contract;
}
function staleInputs(p, state) {
  const stale = [];
  try { reviewerPolicy(p, state); } catch (error) { stale.push({ stage: 0, reason: error.message }); }
  for (const stage of state.stages) if (stage.status === 'COMPLETED') {
    for (const [name, digest] of Object.entries(stage.artifacts)) {
      try { if (artifact(p, name).sha256 !== digest) stale.push({ stage: stage.index, reason: `Changed artifact: ${name}` }); }
      catch (error) { stale.push({ stage: stage.index, reason: error.message }); }
    }
  }
  if (state.stages[3].status === 'COMPLETED' && !stale.some(item => item.stage <= 3)) {
    try {
      const plan = readPlan(p);
      const ancestors = dependencySets(plan);
      const ready = plan.tasks.filter(task => task.status === 'pending' && task.dependsOn.every(id => plan.tasks.find(item => item.id === id).status === 'completed'));
      for (const task of plan.tasks.filter(item => item.status === 'completed')) for (const [file, digest] of Object.entries(task.completion.files)) {
        const nextOwners = plan.tasks.filter(other => other.id !== task.id && ancestors.get(other.id).has(task.id) && other.files.includes(file));
        if (nextOwners.some(other => other.status === 'completed' || ready.includes(other))) continue;
        const filename = contained(p.projectDir, file, { required: true, source: true });
        if (sha256(fs.readFileSync(filename)) !== digest) stale.push({ stage: 4, reason: `Completed task output changed: ${task.id} / ${file}` });
      }
    } catch (error) { stale.push({ stage: 4, reason: error.message }); }
  }
  const currentHash = observations.computeEditorSourceHash(p.projectDir);
  for (const stage of state.stages) if (stage.status === 'COMPLETED' && stage.sourceHash && stage.sourceHash !== currentHash) {
    stale.push({ stage: Math.min(stage.index, 4), reason: 'Product source changed after recorded completion.' }); break;
  }
  if (state.stages[5].status === 'COMPLETED' && !stale.length) {
    try {
      const { acceptance } = verifyCoverage(p, state);
      if (acceptance && (acceptance.results.some(result => !result.passed) ||
          JSON.stringify(acceptance) !== JSON.stringify(state.stages[5].staticAcceptance))) fail('Reviewer artifact assertions are stale or changed.');
    } catch (error) { stale.push({ stage: 5, reason: error.message }); }
  }
  return stale.sort((a, b) => a.stage - b.stage);
}
function deploymentInputs(p, state) {
  if (architectureDecision(p, state).deploymentObservation !== 'static-staging') fail('Static deployment observation cannot qualify dynamic services.');
  const records = observations.readEditorObservations(p.projectDir);
  const build = records.filter(item => item.kind === 'build' && state.stages[5].observationIds.includes(item.id))
    .sort((a, b) => b.sequence - a.sequence)[0];
  if (!build?.passed || build.report?.format !== 'build-files') fail('Observe a deployment only against the verified static build manifest.');
  const manifest = readJson(contained(p.projectDir, build.report.path, { required: true }));
  const files = deployment.manifestRequests(manifest);
  const artifactDigest = sha256(JSON.stringify(files));
  const binding = sha256(JSON.stringify({
    frameworkDigest: state.frameworkDigest, reworkCycles: state.reworkCycles, goal: state.goal,
    sourceHash: state.stages[5].sourceHash, verification: state.stages[5].artifacts,
    preparation: state.stages[6].artifacts, buildId: build.id, artifactDigest,
    acceptanceContractDigest: state.acceptancePolicy?.sha256
  }));
  return { binding, artifactDigest, files };
}
function statusOf(p, state) {
  const stale = staleInputs(p, state);
  const prepared = !stale.length && state.stages[6].status === 'COMPLETED';
  let observed = null;
  if (prepared) {
    const filename = contained(p.projectDir, DEPLOYMENT_OBSERVATION);
    if (fs.existsSync(filename)) {
      try {
        const record = readJson(filename);
        if (deployment.deploymentRecordPassed(record, deploymentInputs(p, state).binding)) {
          observed = { id: record.id, origin: record.origin, target: record.target,
            artifactDigest: record.artifactDigest, finishedAt: record.finishedAt, checkCount: record.checks.length };
        }
      } catch { /* Invalid or stale evidence cannot qualify the observed status. */ }
    }
  }
  return { ...state, status: stale.length ? 'REWORK_REQUIRED' : state.status, stale,
    verificationStatus: !stale.length && state.stages[5].status === 'COMPLETED' ? 'EDITOR_CHECKS_PASSED' : 'NOT_CURRENT',
    deploymentStatus: observed ? 'DEPLOYED_OBSERVED' : prepared ? 'DEPLOYMENT_PREPARED' : 'NOT_PREPARED',
    deploymentObservationStatus: observed ? 'DEPLOYED_OBSERVED' : 'NOT_DEPLOYED',
    deploymentObservation: observed, productionReady: false };
}
async function observeEditorDeployment(projectDir, { contractFile, signal } = {}) {
  const p = editorPaths(projectDir);
  const lock = new FileLock(p.lockFile);
  function readInputs() {
    const state = readState(p);
    if (state.stages[6].status !== 'COMPLETED' || staleInputs(p, state).length) {
      fail('Deployment observation requires current editor verification and deployment preparation.');
    }
    return deploymentInputs(p, state);
  }
  const { contract, files, record } = lock.withLock(() => {
    const { files, binding, artifactDigest } = readInputs();
    const contract = deployment.loadDeploymentContract(p.projectDir, contractFile, requirementIds(p));
    const record = {
      schemaVersion: 1, id: `DEP-OBS-${crypto.randomUUID()}`, authority: 'editor-deployment-observation',
      productionQualified: false, status: 'RUNNING', binding, artifactDigest, target: contract.target,
      origin: contract.origin, contractDigest: sha256(JSON.stringify(contract)), expectedChecks: files.length + contract.cases.length,
      startedAt: new Date().toISOString()
    };
    atomicWriteFileSync(contained(p.projectDir, DEPLOYMENT_OBSERVATION), JSON.stringify(record, null, 2) + '\n');
    return { contract, files, record };
  });
  const checks = await deployment.runDeploymentChecks(contract, files, signal);
  return lock.withLock(() => {
    const filename = contained(p.projectDir, DEPLOYMENT_OBSERVATION, { required: true });
    if (JSON.stringify(readJson(filename)) !== JSON.stringify(record)) fail('A newer deployment observation superseded this attempt.');
    let current = false;
    try { current = readInputs().binding === record.binding; } catch { /* Finalize as stale. */ }
    Object.assign(record, { checks, status: current ? 'COMPLETED' : 'STALE', finishedAt: new Date().toISOString() });
    record.passed = deployment.deploymentRecordPassed(record, record.binding) && !signal?.aborted;
    if (signal?.aborted) record.status = 'CANCELLED';
    atomicWriteFileSync(filename, JSON.stringify(record, null, 2) + '\n');
    return record;
  });
}
function startEditorWorkflow(projectDir, { problemStatement, maxReworkCycles = 3, acceptanceContractFile } = {}) {
  text(problemStatement, 'problem statement', 20000);
  if (!Number.isInteger(maxReworkCycles) || maxReworkCycles < 0 || maxReworkCycles > 20) fail('Rework limit must be an integer between 0 and 20.');
  const p = editorPaths(projectDir, { create: true });
  return new FileLock(p.lockFile).withLock(() => {
    if (fs.existsSync(p.stateFile)) {
      const prior = readState(p);
      if (prior.goal !== problemStatement || prior.limits.maxReworkCycles !== maxReworkCycles) fail('An existing workflow retains its original goal and limits. Use context to resume it.');
      if (acceptanceContractFile !== undefined) {
        const candidate = loadContract(p.projectDir, acceptanceContractFile);
        if (candidate.path !== prior.acceptancePolicy?.path || candidate.sha256 !== prior.acceptancePolicy.sha256) {
          fail('An existing workflow retains its original reviewer contract and profile.');
        }
      }
      return statusOf(p, prior);
    }
    let acceptancePolicy;
    if (acceptanceContractFile !== undefined) {
      const { path, sha256, contract } = loadContract(p.projectDir, acceptanceContractFile);
      if (contract.profile === staticAcceptance.PROFILE) staticAcceptance.preflightStaticRunner(contract.runnerImage);
      acceptancePolicy = { path, sha256, profile: contract.profile, buildDirectory: contract.buildDirectory,
        requirementIds: contract.requirementIds, runnerImage: contract.runnerImage };
    }
    const state = { schemaVersion: 1, authority: 'editor-progress', productionReady: false,
      ...(acceptancePolicy ? { acceptancePolicy } : {}),
      frameworkDigest: p.frameworkDigest, goal: problemStatement, limits: { maxReworkCycles }, reworkCycles: 0,
      currentStage: 0, status: 'ACTIVE', blockers: [], createdAt: new Date().toISOString(),
      stages: EDITOR_STAGES.map(stage => initialStage(stage.index)), history: [] };
    save(p, state, { type: 'STARTED', stage: 0 });
    return statusOf(p, state);
  });
}
function getEditorStatus(projectDir) {
  const p = editorPaths(projectDir);
  return new FileLock(p.lockFile).withLock(() => statusOf(p, readState(p)));
}
function currentObservations(p, ids, { kind = null, records = null, sourceHash = null } = {}) {
  strings(ids, 'observation references', { minimum: 1, maximum: 256, pattern: /^OBS-[a-zA-Z0-9-]+$/ });
  sourceHash ||= observations.computeEditorSourceHash(p.projectDir);
  records ||= observations.readEditorObservations(p.projectDir);
  return ids.map(id => {
    const record = records.find(item => item.id === id);
    if (!record || !record.passed || record.stale || record.exitCode !== 0 || record.sourceHash !== sourceHash ||
        ![observations.HOST_OBSERVATION, observations.ISOLATED_OBSERVATION].includes(record.authority) ||
        record.productionQualified !== false || kind && record.kind !== kind) fail(`Missing, failed or stale observation: ${id}`);
    return record;
  });
}
function architectureDecision(p, state) {
  const input = readJson(artifact(p, 'architecture.json').path);
  const scope = state.goal + '\n' + fs.readFileSync(artifact(p, '01_requirements_spec.md').path, 'utf8');
  const contract = reviewerPolicy(p, state);
  if (contract && contract.profile !== staticAcceptance.PROFILE) architecture.enforceReview(input, contract);
  if (Array.isArray(input.journeys) && input.journeys.some(j => j?.steps) && contract?.schemaVersion !== 2) {
    fail('Transition journeys require a protected v2 reviewer contract.');
  }
  return { ...(contract?.schemaVersion === 2 ? { reviewerDigest: state.acceptancePolicy.sha256 } : {}),
    ...architecture.admit(input, scope, requirementIds(p), contract?.profile === staticAcceptance.PROFILE),
    contractDigest: artifact(p, 'architecture.json').sha256, journeys: input.journeys, browserOnly: input.browserOnly };
}
function verifyCoverage(p, state) {
  const contract = reviewerPolicy(p, state);
  const profile = contract?.profile === staticAcceptance.PROFILE ? contract : null;
  function requireMatchingRunner(record) {
    if (profile && record.kind === 'test' && (record.authority !== observations.ISOLATED_OBSERVATION ||
        record.runnerImage !== profile.runnerImage)) fail('The reviewed static profile requires tests observed with the pinned isolated runner.');
  }
  const verification = readJson(artifact(p, 'verification.json').path);
  plain(verification, ['schemaVersion', 'requirements', 'checks'], 'verification mapping');
  if (verification.schemaVersion !== 2 || !Array.isArray(verification.requirements) || !Array.isArray(verification.checks)) fail('Verification mapping requires schemaVersion 2 and executed report case references; exit-only observations cannot qualify delivery.');
  const expected = requirementIds(p); const ids = []; const observationIds = new Set();
  const sourceHash = observations.computeEditorSourceHash(p.projectDir);
  const records = observations.readEditorObservations(p.projectDir);
  if (records.some(record => CHECK_KINDS.includes(record.kind) && record.sourceHash === sourceHash &&
      !record.superseded && !record.passed)) fail('Current source has a nonpassing or unfinished website check; resolve its latest observation.');
  if (verification.requirements.length > 256 || verification.checks.length !== CHECK_KINDS.length) fail('Verification requires all five website checks.');
  for (const requirement of verification.requirements) {
    plain(requirement, ['id', 'cases'], 'verification requirement');
    if (ids.includes(requirement.id)) fail('Duplicate verification requirement.');
    ids.push(requirement.id);
    if (!Array.isArray(requirement.cases) || requirement.cases.length < 1 || requirement.cases.length > 256) fail('Every requirement needs actual executed case references.');
    const caseKeys = new Set();
    for (const reference of requirement.cases) {
      plain(reference, ['observationId', 'caseId'], 'requirement case reference');
      text(reference.caseId, 'case ID');
      const key = `${reference.observationId}:${reference.caseId}`;
      if (caseKeys.has(key)) fail('Duplicate requirement case reference.');
      caseKeys.add(key);
      const [item] = currentObservations(p, [reference.observationId], { records, sourceHash });
      requireMatchingRunner(item);
      if (!['test', 'browser'].includes(item.kind) || item.report?.summary.passed !== true ||
          !item.report.summary.cases.some(testCase => testCase.id === reference.caseId && testCase.status === 'passed')) {
        fail('Requirement case must identify an actually executed passing functional or browser test.');
      }
      observationIds.add(item.id);
    }
  }
  sameIds(ids, expected, 'Verification mapping');
  const kinds = [];
  for (const check of verification.checks) {
    plain(check, ['kind', 'observationIds'], 'verification check');
    if (!CHECK_KINDS.includes(check.kind) || kinds.includes(check.kind)) fail('Unknown or duplicate website check kind.');
    kinds.push(check.kind);
    currentObservations(p, check.observationIds, { kind: check.kind, records, sourceHash }).forEach(item => {
      requireMatchingRunner(item);
      if (item.report?.summary.passed !== true || !item.report.summary.cases?.length || item.report.summary.kind !== check.kind) fail(`Mandatory ${check.kind} check needs a passing parsed tool report, not an exit code alone.`);
      observationIds.add(item.id);
    });
  }
  for (const kind of CHECK_KINDS) if (!kinds.includes(kind)) fail(`Missing mandatory ${kind} check.`);
  // Source identity excludes generated output. Rebuilding it therefore starts a
  // new acceptance interval even when application source did not change. Include
  // every build attempt, including ordinary exit-only observations, so a later
  // unreported or overlapping build cannot reuse earlier acceptance results.
  const builds = records.filter(item => item.kind === 'build');
  const latestBuild = builds.reduce((latest, item) => !latest || item.sequence > latest.sequence ? item : latest, null);
  const selectedBuildIds = verification.checks.find(item => item.kind === 'build').observationIds;
  if (!latestBuild || !Number.isSafeInteger(latestBuild.sequence) || !selectedBuildIds.includes(latestBuild.id) || !latestBuild.passed) {
    fail('Verification must select the latest build attempt with a passing parsed output manifest.');
  }
  const buildFinishedAt = Math.max(...builds.map(item => Date.parse(item.finishedAt)).filter(Number.isFinite));
  for (const id of observationIds) {
    const item = records.find(record => record.id === id);
    if (item.kind !== 'build' && (!Number.isSafeInteger(item.sequence) || item.sequence <= latestBuild.sequence ||
        !Number.isFinite(Date.parse(item.startedAt)) || Date.parse(item.startedAt) <= buildFinishedAt)) {
      fail('Acceptance checks must begin after the latest build has completed; rerun checks after a rebuild or overlapping execution.');
    }
  }
  const decision = architectureDecision(p, state);
  const build = decision.stack === 'static' ? null : readJson(contained(p.projectDir, latestBuild.report.path, { required: true }));
  architecture.verifyArchitecture(decision, verification, records, build);
  let acceptance;
  if (profile) {
    sameIds(expected, profile.requirementIds, 'Reviewed static contract');
    if (latestBuild.report?.format !== 'build-files') fail('Reviewer assertions require a verified static build manifest.');
    const manifest = readJson(contained(p.projectDir, latestBuild.report.path, { required: true }));
    acceptance = staticAcceptance.evaluateStaticAcceptance(p.projectDir, state.acceptancePolicy, latestBuild, manifest);
  }
  return { observationIds: [...observationIds], acceptance };
}
function checkpointEditorWorkflow(projectDir, record) {
  plain(record, ['schemaVersion', 'stage', 'summary', 'blockers', 'artifacts', 'tasks'], 'checkpoint');
  if (record.schemaVersion !== 1 || !Number.isInteger(record.stage) || record.stage < 0 || record.stage > 7) fail('Invalid checkpoint stage/schema.');
  text(record.summary, 'checkpoint summary'); strings(record.blockers, 'checkpoint blockers');
  if (record.artifacts !== undefined) {
    strings(record.artifacts, 'artifact names');
    if (record.artifacts.some(name => !ARTIFACTS[record.stage].includes(name))) fail('Unknown stage artifact path.');
  }
  if (record.tasks !== undefined && (record.stage !== 4 || !Array.isArray(record.tasks) || record.tasks.length > 256)) fail('Task completion updates belong to implementation stage 4.');
  const p = editorPaths(projectDir);
  return new FileLock(p.lockFile).withLock(() => {
    const state = readState(p);
    if (state.status === 'DELIVERY_RECORDED' || state.currentStage !== record.stage) fail('Checkpoint must address the current stage.');
    const stale = staleInputs(p, state);
    if (stale.length) fail(`Completed inputs changed; reopen stage ${stale[0].stage} before continuing: ${stale[0].reason}`);
    const stage = state.stages[record.stage];
    if (record.blockers.length) {
      stage.status = 'BLOCKED'; stage.summary = record.summary; state.status = 'BLOCKED'; state.blockers = record.blockers;
      save(p, state, { type: 'BLOCKED', stage: record.stage, summary: record.summary, blockers: record.blockers });
      return statusOf(p, state);
    }
    const artifacts = Object.fromEntries(ARTIFACTS[record.stage].map(name => [name, artifact(p, name).sha256]));
    if (record.stage === 1) {
      const ids = requirementIds(p);
      const profile = reviewerPolicy(p, state);
      if (profile) sameIds(ids, profile.requirementIds, 'Approved requirements');
    }
    if (record.stage === 2) stage.architecture = architectureDecision(p, state);
    if (record.stage === 3) readPlan(p, { initial: true });
    let complete = true;
    if (record.stage === 4) {
      const plan = readPlan(p); const updates = record.tasks || [];
      const seen = new Set();
      for (const update of updates) {
        plain(update, ['id', 'status', 'summary', 'observationIds'], 'task completion');
        if (seen.has(update.id) || update.status !== 'completed') fail('Duplicate or invalid task completion.');
        seen.add(update.id); text(update.summary, 'task completion summary');
        const task = plan.tasks.find(item => item.id === update.id);
        if (!task || task.status !== 'pending') fail('Unknown or already completed task.');
        if (task.dependsOn.some(id => plan.tasks.find(item => item.id === id).status !== 'completed')) fail(`Task prerequisites are incomplete: ${task.id}`);
        const fileDigests = Object.fromEntries(task.files.map(file => [file, sha256(fs.readFileSync(contained(p.projectDir, file, { required: true, source: true })))]));
        if (update.observationIds !== undefined) currentObservations(p, update.observationIds);
        task.status = 'completed'; task.completion = { summary: update.summary, files: fileDigests,
          observationIds: update.observationIds || [], recordedAt: new Date().toISOString() };
      }
      complete = plan.tasks.every(task => task.status === 'completed');
      atomicWriteFileSync(contained(p.artifactDir, 'tasks.json', { required: true }), JSON.stringify(plan, null, 2) + '\n');
      // The canonical task file changes only through this checkpoint. A crash
      // before state publication leaves a digest mismatch and requires recovery.
      state.stages[3].artifacts['tasks.json'] = artifact(p, 'tasks.json').sha256;
    }
    if (record.stage === 5) {
      const { observationIds, acceptance } = verifyCoverage(p, state);
      stage.observationIds = observationIds;
      if (acceptance) {
        stage.staticAcceptance = acceptance;
        const failed = acceptance.results.filter(result => !result.passed).map(result => result.id);
        if (failed.length) {
          save(p, state, { type: 'STATIC_ACCEPTANCE_FAILED', stage: 5, cases: failed, buildDigest: acceptance.buildDigest });
          fail(`Reviewer artifact assertions failed: ${failed.join(', ')}`);
        }
      }
    }
    stage.artifacts = artifacts; stage.summary = record.summary; stage.status = complete ? 'COMPLETED' : 'PENDING';
    stage.sourceHash = complete && record.stage >= 4 ? observations.computeEditorSourceHash(p.projectDir) : null;
    state.status = record.stage === 7 && complete ? 'DELIVERY_RECORDED' : 'ACTIVE'; state.blockers = [];
    if (complete && record.stage < 7) state.currentStage++;
    save(p, state, { type: complete ? 'STAGE_RECORDED' : 'TASK_PROGRESS', stage: record.stage, summary: record.summary, tasks: (record.tasks || []).map(task => task.id) });
    return statusOf(p, state);
  });
}
function reopenEditorWorkflow(projectDir, { stage, reason } = {}) {
  if (!Number.isInteger(stage) || stage < 0 || stage > 7) fail('Invalid reopen stage.');
  text(reason, 'reopen reason');
  const p = editorPaths(projectDir);
  return new FileLock(p.lockFile).withLock(() => {
    const state = readState(p);
    if (stage > state.currentStage) fail('Cannot reopen a future stage.');
    const stale = staleInputs(p, state);
    if (stale.length && stage > stale[0].stage) fail(`Reopen must include changed upstream stage ${stale[0].stage}.`);
    if (state.reworkCycles >= state.limits.maxReworkCycles) fail('Original rework limit is exhausted; no allowance is recreated.');
    if (stage <= 4 && fs.existsSync(path.join(p.artifactDir, 'tasks.json'))) {
      let plan;
      try { plan = readPlan(p, { checkRequirements: false }); } catch (error) {
        if (stage === 4) throw error;
        // Earlier-stage recovery can regenerate a damaged downstream plan.
        // Keep its bytes for inspection; do not manufacture a valid plan.
      }
      if (plan) {
        for (const task of plan.tasks) { task.status = 'pending'; delete task.completion; }
        atomicWriteFileSync(contained(p.artifactDir, 'tasks.json', { required: true }), JSON.stringify(plan, null, 2) + '\n');
        if (stage === 4) state.stages[3].artifacts['tasks.json'] = artifact(p, 'tasks.json').sha256;
      }
    }
    for (let index = stage; index < 8; index++) state.stages[index] = initialStage(index);
    state.currentStage = stage; state.status = 'ACTIVE'; state.blockers = []; state.reworkCycles++;
    save(p, state, { type: 'REOPENED', stage, reason, reworkCycle: state.reworkCycles });
    return statusOf(p, state);
  });
}
function resolveSkills(p, names) {
  const { EngineSkillRegistry } = require(contained(p.frameworkRoot, 'engine/registries/skill-registry.js', { required: true }));
  const registry = new EngineSkillRegistry(contained(p.frameworkRoot, 'skills', { required: true, directory: true }));
  return registry.resolveRequiredSkillBundle(names);
}
function getEditorContext(projectDir, { additionalSkills = [] } = {}) {
  strings(additionalSkills, 'additional skills', { maximum: 24, pattern: /^[a-z0-9][a-z0-9-]*$/ });
  const p = editorPaths(projectDir);
  return new FileLock(p.lockFile).withLock(() => {
    const state = readState(p); const status = statusOf(p, state); const stage = EDITOR_STAGES[state.currentStage];
    const plan = state.stages[3].status === 'COMPLETED' && !status.stale.some(item => item.stage <= 3) ? readPlan(p) : null;
    const readyBatch = state.currentStage === 4 && plan && !status.stale.length ? architecture.eligibleBatch(plan.tasks) : [];
    const nextTask = readyBatch[0] || null;
    const bundle = resolveSkills(p, [...new Set([...stage.skills, ...architecture.skillsFor(state.stages[2].architecture, state.currentStage), ...(nextTask?.skills || []), ...additionalSkills])]);
    const guidanceFile = relative => { const filename = contained(p.frameworkRoot, relative, { required: true }); return { path: filename, sha256: sha256(fs.readFileSync(filename)) }; };
    const guidance = { mode: 'native-editor', lifecycle: guidanceFile('lifecycle/EDITOR_WORKFLOW.md'),
      precedence: 'User and native project/editor instructions remain authoritative. Within ASEF guidance, this editor lifecycle and returned stage contract override standalone execution, artifact-location and completion instructions in personas, skills, templates and optional references.',
      executionPolicy: 'Use editor context, editor check, editor checkpoint and editor reopen through the pinned .asef/framework/bin/asef.js CLI from the product root. The native agent performs the work with its permitted tools; do not drive this workflow with standalone create or pipeline commands.',
      artifactDirectory: p.artifactDir, frameworkReadOnly: true,
      templatePolicy: 'Templates are read-only examples. Adapt their relevant content into the required artifact paths returned by this context; do not write into the pinned framework or copy standalone authority/approval claims.',
      completionPolicy: 'Complete meaningful website tasks and the chosen deployment target preparation using the recorded editor checks. These records are not production release authority. Select deployment artifacts for the actual target; Docker is required only when that target needs it. Standalone controller gate scores and signed release mandates do not govern editor delivery. Arbitrary line-count limits do not determine editor task quality.',
      changePolicy: 'Create application, test and deployment configuration files during implementation. Source or configuration changes after implementation require editor reopen stage 4 and fresh checks before delivery; stage 6 records preparation against the verified source.',
      optionalReferences: [{ ...guidanceFile(`lifecycle/${STAGES[stage.index].id}.md`), required: false,
        purpose: 'Standalone lifecycle background only; apply editor-mode precedence before using any instruction.' }],
      personas: stage.personas.map(name => guidanceFile(`agents/${name}.md`)),
      templates: stage.template ? [{ ...guidanceFile(stage.template), readOnly: true }] : [],
      skills: bundle.skills.map(skill => ({ id: skill.dirName, ...guidanceFile(`skills/${skill.dirName}/SKILL.md`), dependencies: skill.dependencies })),
      skillBundleDigest: bundle.skillBundleDigest };
    const nextAction = status.stale.length ? `Reopen stage ${status.stale[0].stage} with a reason; upstream work is no longer current.`
      : state.status === 'DELIVERY_RECORDED' ? 'Delivery is recorded. Report observed checks, deployment preparation and remaining qualifications.'
        : state.status === 'BLOCKED' ? 'Resolve the recorded blockers, then continue the same stage within the original scope.'
          : nextTask ? `Implement ${nextTask.id}, run its checks, record observations and checkpoint its completion.`
            : `Read the selected guidance, produce the required stage ${stage.index} artifacts, then checkpoint and continue.`;
    return { projectDir: p.projectDir, frameworkRoot: p.frameworkRoot, workflowDir: p.workflowDir, artifactDir: p.artifactDir,
      status: status.status, currentStage: state.currentStage, stage, goal: state.goal, limits: state.limits,
      ...(state.acceptancePolicy ? { acceptanceProfile: {
        profile: state.acceptancePolicy.profile, contractDigest: state.acceptancePolicy.sha256,
        buildDirectory: state.acceptancePolicy.buildDirectory, requirementIds: state.acceptancePolicy.requirementIds,
        runnerImage: state.acceptancePolicy.runnerImage
      } } : {}),
      blockers: state.blockers, stale: status.stale, deploymentObservationStatus: status.deploymentObservationStatus, productionReady: false,
      artifacts: stage.artifacts.map(name => ({ name, path: contained(p.artifactDir, name), exists: fs.existsSync(path.join(p.artifactDir, name)) })),
      guidance, nextTask, readyBatch, architecture: state.stages[2].architecture,
      handoff: { goal: state.goal, stage: stage.index, status: status.status, nextAction, blockers: state.blockers,
        authority: 'editor-progress', productionReady: false,
        evidenceBoundary: 'Native editor work and host observations are ordinary development evidence; they do not grant isolated execution, provider budget accounting, independent review or production release authority.' } };
  });
}

function dispatchEditorBatch(projectDir, options) {
  const { dispatch, text } = require('./dispatch');
  const p = editorPaths(projectDir);
  p.dispatchLock = contained(p.workflowDir, 'dispatch.lock');
  const snapshot = () => new FileLock(p.lockFile).withLock(() => {
    const context = getEditorContext(p.projectDir);
    if (context.currentStage !== 4 || context.blockers.length || !context.readyBatch.length) {
      fail('Dispatch requires current unblocked stage 4 tasks.');
    }
    const approved = new Map();
    const tasks = context.readyBatch.map(task => {
      const skills = [...new Set([...context.stage.skills, ...architecture.skillsFor(context.architecture, 4), ...task.skills])];
      const bundle = resolveSkills(p, skills);
      // Keep the exact screened snapshot in the coordinator, never reopen client paths.
      approved.set(task.id, new Map(bundle.skills.map(skill => [skill.dirName, skill.rawContent])));
      const skillManifest = bundle.skills.map(skill => ({ dir: skill.dirName, sha256: skill.sha256 }));
      return { ...task, skills, skillBundle: bundle.skillBundleDigest, skillManifest };
    });
    const contract = text(fs.readFileSync(artifact(p, '02_architecture_spec.md').path, 'utf8'));
    const binding = sha256(JSON.stringify([p.frameworkDigest, observations.computeEditorSourceHash(p.projectDir),
      sha256(fs.readFileSync(p.stateFile)), tasks, contract]));
    let bytes = 0;
    const read = name => {
      const filename = contained(p.projectDir, name, { source: true });
      if (!fs.existsSync(filename)) return null;
      bytes += fs.statSync(filename).size;
      if (bytes > 8 * 1024 * 1024) fail('Dispatch input exceeds batch limit.');
      return text(new TextDecoder('utf-8', { fatal: true }).decode(fs.readFileSync(filename)));
    };
    return { tasks, contract, binding, read, approved };
  });
  return dispatch(p, options, snapshot, binding => {
    if (snapshot().binding !== binding) fail('Stale task dispatch.');
  });
}

module.exports = { dispatchEditorBatch, EDITOR_STAGES, editorPaths, startEditorWorkflow, getEditorContext, getEditorStatus,
  checkpointEditorWorkflow, reopenEditorWorkflow, observeEditorDeployment };
