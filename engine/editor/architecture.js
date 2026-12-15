const { evaluateStack, PRESET_STACKS } = require('../../cli/stack-evaluator');
const { TaskDagScheduler } = require('../../cli/task-dag-scheduler');

// Development profiles. No entry here confers deployment authority.
const profiles = {
  'static-site-v1': { stack: 'static', capabilities: ['browser'], evidence: [] },
  'python-react-postgres-single-host-v1': {
    stack: 'django-drf', capabilities: ['browser', 'api', 'authentication', 'postgres'],
    evidence: ['pytest-json', 'bandit-json', 'postgres-journey-json', 'playwright-json', 'npm-audit-json']
  }
};
const stackSkills = {
  'django-drf': 'django-drf-engineering', 'fastapi-postgres': 'fastapi-engineering',
  mern: 'nodejs-backend-engineering', 'modern-ts-fullstack': 'nodejs-backend-engineering',
  'go-microservice': 'golang-backend-engineering', 'springboot-enterprise': 'springboot-engineering'
};
function skillsFor(decision, stage) {
  if (!decision || decision.stack === 'static') return [];
  if (stage === 3) return ['backend-architecture', 'api-design-principles'];
  if (stage === 4) return [stackSkills[decision.stack], 'database-engineering'];
  if (stage === 5) return ['backend-testing', 'api-contract-testing', 'backend-security'];
  return [];
}
function requireCondition(condition, message) {
  if (!condition) throw new Error('Architecture: ' + message);
}
function rationale(value) {
  return typeof value === 'string' && value.trim().length >= 20 && value.length <= 2000;
}
function admit(decision, scope, ids, reviewedStatic) {
  const { stack, constraints, requiredStack, existingStack, profile, capabilities } = decision;
  requireCondition(decision.schemaVersion === 1 && rationale(decision.rationale) && rationale(decision.operations),
    'record the selection rationale and operating trade-offs.');
  requireCondition(requiredStack === null || requiredStack === stack, 'required stack conflict needs user review.');
  requireCondition(existingStack === null || existingStack === stack, 'existing stack conflict needs an approved migration.');
  requireCondition(Array.isArray(capabilities) && capabilities.includes('browser') &&
    new Set(capabilities).size === capabilities.length && capabilities.every(c => typeof c === 'string' && /^[a-z][a-z0-9-]{0,47}$/.test(c)),
    'declare distinct application capabilities.');
  requireCondition(typeof profile === 'string' && typeof stack === 'string', 'invalid profile or stack.');
  const adapter = Object.hasOwn(profiles, profile) && profiles[profile];
  requireCondition(!reviewedStatic || profile === 'static-site-v1', 'reviewed static contract requires static profile.');
  if (adapter) {
    requireCondition(adapter.stack === stack && capabilities.length === adapter.capabilities.length &&
      adapter.capabilities.every(c => capabilities.includes(c)), 'unsupported stack or capability for profile.');
  } else {
    requireCondition(profile === 'development-only', 'unknown profile.');
  }
  if (stack === 'static') {
    requireCondition(adapter && !/\b(?:postgres(?:ql)?|django|mongodb|spring boot|mern|add to (?:the )?cart|database[- ]backed|backend persistence|persist(?:ent)? (?:cart|orders))\b/i.test(scope),
      'dynamic requirements need a backend decision.');
    return { stack, profile, capabilities, evidence: [] };
  }
  requireCondition(Object.hasOwn(PRESET_STACKS, stack) && Object.hasOwn(PRESET_STACKS, decision.alternative) &&
    decision.alternative !== stack && rationale(decision.tradeoff), 'compare a different supported candidate.');
  requireCondition(['needsAcid', 'needsSeo', 'needsStrictTypes', 'hasComplexRelations', 'aiIntegration']
    .every(key => typeof constraints?.[key] === 'boolean') && Number.isSafeInteger(constraints.expectedRps) &&
    constraints.expectedRps > 0 && Array.isArray(constraints.teamSkills) &&
    constraints.teamSkills.every(skill => typeof skill === 'string' && skill.trim()), 'supply explicit workload and team constraints.');
  const { rankedStacks } = evaluateStack(constraints, stack);
  const ranking = rankedStacks.map(([key, value]) => ({ key, score: value.score, notes: value.notes }));
  if (adapter) {
    validateJourneys(decision, ids);
  }
  return { stack, profile, capabilities, ranking, evidence: adapter?.evidence ?? null };
}

function validateJourneys(decision, ids) {
  const { journeys } = decision;
  requireCondition(Array.isArray(journeys) && journeys.length > 0 && journeys.length <= 32 &&
    journeys.every(j => j && typeof j === 'object') && new Set(journeys.map(j => j.id)).size === journeys.length, 'declare distinct persistent journeys.');
  const ui = decision.browserOnly ?? [];
  requireCondition(Array.isArray(ui) && new Set(ui).size === ui.length &&
    ui.length + journeys.length === ids.length && ui.every(id => ids.includes(id) && !journeys.some(j => j.id === id)),
    'classify every requirement as a persistent journey or browserOnly.');
  for (const j of journeys) {
    requireCondition(Object.keys(j).length === 8 && ids.includes(j.id) && [j.page, j.api].every(route => typeof route === 'string' &&
      /^\/[a-zA-Z0-9_/-]*$/.test(route) && !route.includes('//')) &&
      ['table','owner','quantity','button','display'].every(key => typeof j[key] === 'string' && /^[a-z_][a-z0-9_]{0,62}$/.test(j[key])),
    'invalid authenticated increment contract.');
  }
}

function validateDynamicContract(contract) {
  requireCondition(contract && typeof contract === 'object', 'invalid dynamic reviewer contract.');
  const { requirementIds } = contract;
  requireCondition(contract.schemaVersion === 1 && contract.profile === 'python-react-postgres-single-host-v1' &&
    Object.keys(contract).every(key => ['schemaVersion','profile','requirementIds','journeys','browserOnly'].includes(key)) &&
    Array.isArray(requirementIds) && requirementIds.length > 0 && requirementIds.length <= 256 &&
    requirementIds.every(id => typeof id === 'string' && /^REQ-\d{3,}$/.test(id)) &&
    new Set(requirementIds).size === requirementIds.length, 'invalid dynamic reviewer contract.');
  validateJourneys(contract, requirementIds);
}

function enforceReview(input, contract) {
  const { isDeepStrictEqual } = require('node:util');
  requireCondition(input.profile === contract.profile && isDeepStrictEqual(input.journeys, contract.journeys) &&
    isDeepStrictEqual(input.browserOnly ?? [], contract.browserOnly ?? []),
    'architecture conflicts with the predeclared reviewer journeys.');
}

function verifyArchitecture(decision, verification, records, build) {
  requireCondition(decision.evidence, 'development-only stack has no integrated verification adapter.');
  if (!decision.evidence.length) return;
  const selected = verification.checks.flatMap(check => check.observationIds).map(id => records.find(r => r.id === id));
  for (const format of decision.evidence) requireCondition(selected.some(r => r.report.format === format), 'missing ' + format);
  for (const r of selected) {
    if (r.report.format !== 'postgres-journey-json') continue;
    requireCondition(r.report.summary.contractDigest === decision.contractDigest, 'journey contract changed since observation.');
    const scripts = new Set(build.files.filter(file => /\.m?js$/i.test(file.path)).map(file => file.sha256));
    for (const item of r.report.summary.cases) {
      requireCondition(item.scripts.length && item.scripts.every(hash => scripts.has(hash)), 'served scripts differ from the latest build.');
    }
  }
  for (const id of decision.browserOnly || []) {
    const mapping = verification.requirements.find(req => req.id === id);
    requireCondition(mapping?.cases.some(ref => selected.some(r => r.id === ref.observationId &&
      r.kind === 'browser' && r.report.format === 'playwright-json')), id + ' needs browser coverage.');
  }
  for (const journey of decision.journeys) {
    const mapping = verification.requirements.find(req => req.id === journey.id);
    for (const format of ['postgres-journey-json', 'pytest-json', 'playwright-json']) {
      requireCondition(mapping?.cases.some(ref => selected.some(r => r.id === ref.observationId && r.report.format === format &&
        (format !== 'playwright-json' || r.kind === 'browser') &&
        (format !== 'postgres-journey-json' || ref.caseId === 'postgres:' + journey.id))), journey.id + ' needs ' + format);
    }
  }
}

function eligibleBatch(tasks) {
  const pending = tasks.filter(t => t.status === 'pending');
  const ids = new Set(pending.map(t => t.id));
  const scheduler = new TaskDagScheduler();
  for (const task of pending) {
    const files = task.files.map(file => file.normalize('NFC').toLowerCase());
    if (files.some(file => /(^|\/)migrations\//.test(file))) files.push(':migration-lock');
    scheduler.addTask({ id: task.id, targetFiles: files, dependsOn: task.dependsOn.filter(id => ids.has(id)) });
  }
  return (scheduler.getExecutionBatches()[0] || []).slice(0, 4).map(item => pending.find(t => t.id === item.id));
}

module.exports = { validateDynamicContract, enforceReview, admit, skillsFor, eligibleBatch, verifyArchitecture };
