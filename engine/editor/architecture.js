const { evaluateStack, PRESET_STACKS } = require('../../cli/stack-evaluator');
const { TaskDagScheduler } = require('../../cli/task-dag-scheduler');

const registry = require('../registries/editor-capabilities');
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
  requireCondition(typeof profile === 'string' && typeof stack === 'string', 'invalid profile or stack.');
  requireCondition(!reviewedStatic || profile === 'static-site-v1', 'reviewed static contract requires static profile.');
  const support = registry.resolveProfile(decision, scope);
  if (stack === 'static') {
    requireCondition(support.evidence && !/\b(?:postgres(?:ql)?|django|mongodb|spring boot|mern|add to (?:the )?cart|database[- ]backed|backend persistence|persist(?:ent)? (?:cart|orders))\b/i.test(scope),
      'dynamic requirements need a backend decision.');
    return { stack, profile, capabilities, ...support };
  }
  requireCondition(Object.hasOwn(PRESET_STACKS, stack) && Object.hasOwn(PRESET_STACKS, decision.alternative) &&
    decision.alternative !== stack && rationale(decision.tradeoff), 'compare a different supported candidate.');
  requireCondition(['needsAcid', 'needsSeo', 'needsStrictTypes', 'hasComplexRelations', 'aiIntegration']
    .every(key => typeof constraints?.[key] === 'boolean') && Number.isSafeInteger(constraints.expectedRps) &&
    constraints.expectedRps > 0 && Array.isArray(constraints.teamSkills) &&
    constraints.teamSkills.every(skill => typeof skill === 'string' && skill.trim()), 'supply explicit workload and team constraints.');
  const { rankedStacks } = evaluateStack(constraints, stack);
  const ranking = rankedStacks.map(([key, value]) => ({ key, score: value.score, notes: value.notes }));
  if (support.evidence) {
    validateJourneys(decision, ids);
  }
  return { stack, profile, capabilities, ranking, ...support };
}

const identifier = value => typeof value === 'string' && /^[a-z_][a-z0-9_]{0,62}$/.test(value);
const route = value => typeof value === 'string' && /^\/[a-zA-Z0-9_/-]{0,255}$/.test(value) && !value.includes('//');
const scalar = value => Number.isSafeInteger(value) || typeof value === 'boolean' ||
  (typeof value === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(value));
function exact(value, keys) {
  return value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

function validateTransition(j) {
  const keys = ['id','page','table','owner','column','display','steps'];
  if (Object.hasOwn(j, 'relatedTables')) keys.push('relatedTables');
  requireCondition(exact(j, keys) &&
    route(j.page) && [j.table,j.owner,j.column,j.display].every(identifier) && j.column !== j.owner &&
    Array.isArray(j.steps) && j.steps.length >= 4 && j.steps.length <= 32, 'invalid transition journey.');
  const seen = new Set();
  const denials = new Set();
  let changed = false;
  let previous;
  for (const step of j.steps) {
    requireCondition(exact(step, ['id','actor','method','api','body','status','field','equals','before','after']) &&
      typeof step.id === 'string' && /^[a-z][a-z0-9-]{0,47}$/.test(step.id) && !seen.has(step.id) &&
      ['owner','other','anonymous'].includes(step.actor) && ['GET','POST','PATCH','PUT','DELETE'].includes(step.method) &&
      route(step.api) && identifier(step.field) && [step.equals,step.before,step.after].every(scalar) &&
      step.body && typeof step.body === 'object' && !Array.isArray(step.body) &&
      Object.keys(step.body).length <= (step.method === 'GET' ? 0 : 16) &&
      Object.entries(step.body).every(([key,value]) => identifier(key) && scalar(value)) &&
      Number.isInteger(step.status) && (step.status >= 200 && step.status < 300 || step.status >= 400 && step.status < 500) &&
      (previous === undefined || step.before === previous), 'invalid step or discontinuous state.');
    seen.add(step.id);
    previous = step.after;
    if (step.actor !== 'owner') {
      requireCondition([401,403].includes(step.status), 'non-owner operation must be denied.');
      denials.add(step.actor);
    }
    if (step.before !== step.after) {
      requireCondition(step.method !== 'GET' && step.status < 300, 'reads and rejected requests must preserve state.');
      changed = true;
    }
  }
  if (Object.hasOwn(j, 'relatedTables')) validateRelatedTables(j);
  const last = j.steps.at(-1);
  requireCondition(denials.size === 2 && changed && last.method === 'GET' && last.status === 200 &&
    last.equals === last.after, 'require anonymous and other-user denials, a transition and fresh owner read.');
}

function validateRelatedTables({ table, relatedTables, steps }) {
  requireCondition(Array.isArray(relatedTables) && relatedTables.length > 0 && relatedTables.length <= 8,
    'expected one to eight related tables.');
  const seen = new Set([table]);
  const name = value => identifier(value) && value.length <= 63;
  for (const item of relatedTables) {
    requireCondition(exact(item, ['table','columns','states']) && name(item.table) && !seen.has(item.table) &&
      Array.isArray(item.columns) && item.columns.length > 0 && item.columns.length <= 8 &&
      item.columns.every(name) && new Set(item.columns).size === item.columns.length &&
      Array.isArray(item.states) && item.states.length === steps.length + 1,
    'invalid related table or incomplete snapshot sequence.');
    seen.add(item.table);
    for (const [index, rows] of item.states.entries()) {
      requireCondition(Array.isArray(rows) && rows.length <= 32 &&
        rows.every(row => Array.isArray(row) && row.length === item.columns.length && row.every(scalar)),
      'invalid related table rows.');
      const step = steps[index - 1];
      if (step && (step.method === 'GET' || step.status >= 400)) {
        requireCondition(require('node:util').isDeepStrictEqual(rows, item.states[index - 1]),
          'reads and rejected requests must preserve related rows.');
      }
    }
  }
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
    if (Object.hasOwn(j, 'steps')) {
      requireCondition(ids.includes(j.id), 'unknown transition requirement.');
      validateTransition(j);
      continue;
    }
    requireCondition(Object.keys(j).length === 8 && ids.includes(j.id) && [j.page, j.api].every(route => typeof route === 'string' &&
      /^\/[a-zA-Z0-9_/-]*$/.test(route) && !route.includes('//')) &&
      ['table','owner','quantity','button','display'].every(key => typeof j[key] === 'string' && /^[a-z_][a-z0-9_]{0,62}$/.test(j[key])),
    'invalid authenticated increment contract.');
  }
}

function validateDynamicContract(contract) {
  requireCondition(contract && typeof contract === 'object', 'invalid dynamic reviewer contract.');
  const { requirementIds } = contract;
  requireCondition([1,2].includes(contract.schemaVersion) && registry.lookup(contract.profile)?.adapters.includes('postgres-session-v1') &&
    Object.keys(contract).every(key => ['schemaVersion','profile','requirementIds','journeys','browserOnly'].includes(key)) &&
    Array.isArray(requirementIds) && requirementIds.length > 0 && requirementIds.length <= 256 &&
    requirementIds.every(id => typeof id === 'string' && /^REQ-\d{3,}$/.test(id)) &&
    new Set(requirementIds).size === requirementIds.length, 'invalid dynamic reviewer contract.');
  validateJourneys(contract, requirementIds);
  requireCondition(contract.journeys.some(j => j.steps) === (contract.schemaVersion === 2), 'transition journeys require reviewer schema v2.');
}

function enforceReview(input, contract) {
  const { isDeepStrictEqual } = require('node:util');
  requireCondition(input.profile === contract.profile && isDeepStrictEqual(input.journeys, contract.journeys) &&
    isDeepStrictEqual(input.browserOnly ?? [], contract.browserOnly ?? []),
    'architecture conflicts with the predeclared reviewer journeys.');
}

function verifyArchitecture(decision, verification, records, build) {
  requireCondition(decision.evidence, 'development-only stack has no integrated verification adapter.');
  const selected = verification.checks.flatMap(check => check.observationIds).map(id => records.find(r => r.id === id));
  registry.verifyReports(decision.profile, selected);
  if (!registry.lookup(decision.profile).adapters.includes('postgres-session-v1')) return;
  for (const r of selected) {
    if (r.report.format === 'django-runtime-json') {
      requireCondition(selected.filter(item => item.report.format === 'postgres-journey-json').every(item =>
        item.sequence < r.sequence && Date.parse(item.finishedAt) < Date.parse(r.startedAt)),
      'runtime checks must follow completed journeys.');
      const summary = r.report.summary;
      requireCondition(summary.contractDigest === decision.contractDigest, 'runtime contract changed since observation.');
      requireCondition(summary.cases.length === decision.journeys.length && decision.journeys.every((j, i) =>
        summary.cases[i].id === 'api:' + j.id && summary.cases[i].status === 'passed'), 'missing reviewed runtime reads.');
    }
    if (r.report.format !== 'postgres-journey-json') continue;
    requireCondition(r.report.summary.contractDigest === decision.contractDigest, 'journey contract changed since observation.');
    const summary = r.report.summary;
    if (decision.reviewerDigest || summary.reviewerDigest) {
      requireCondition(decision.reviewerDigest && summary.reviewerDigest === decision.reviewerDigest &&
        summary.cases.length === decision.journeys.length, 'reviewer identity or journey count mismatch.');
      for (const [index, journey] of decision.journeys.entries()) {
        const item = summary.cases[index];
        requireCondition(item.id === 'postgres:' + journey.id && item.status === 'passed' &&
          require('node:util').isDeepStrictEqual(item.steps, journey.steps?.map(step => step.id)),
        'executed steps differ from reviewed cases.');
      }
    }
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
    for (const format of ['postgres-journey-json', 'django-runtime-json', 'pytest-json', 'playwright-json']) {
      requireCondition(mapping?.cases.some(ref => selected.some(r => r.id === ref.observationId && r.report.format === format &&
        (format !== 'playwright-json' || r.kind === 'browser') &&
        (format !== 'django-runtime-json' || ref.caseId === 'api:' + journey.id) &&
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
