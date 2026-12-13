const crypto = require('node:crypto');
const fs = require('node:fs');
const { canonicalJson } = require('../../cli/evidence-registry');

const PROFILE_PATH = require.resolve('../../contracts/production_profiles/node-http-single-host-v1.json');
const CAPABILITY_SCHEMA_PATH = require.resolve('../../contracts/production_capability_declaration_schema.json');
const digestText = value => crypto.createHash('sha256').update(value).digest('hex');
const digestCapabilities = value => digestText(canonicalJson(value));
function freeze(value) {
  if (value && typeof value === 'object') {
    Object.values(value).forEach(freeze);
    Object.freeze(value);
  }
  return value;
}
const PROFILE_DEFINITION = freeze(JSON.parse(fs.readFileSync(PROFILE_PATH, 'utf8')));
const CAPABILITY_SCHEMA = freeze(JSON.parse(fs.readFileSync(CAPABILITY_SCHEMA_PATH, 'utf8')));
const PROFILE = PROFILE_DEFINITION.id;
const PROFILE_DIGEST = digestCapabilities(PROFILE_DEFINITION);
const CAPABILITY_SCHEMA_DIGEST = digestCapabilities(CAPABILITY_SCHEMA);
const CAPABILITY_IDS = Object.freeze(Object.keys(PROFILE_DEFINITION.capabilities));
const REQUESTED_STATES = new Set(['required', 'not-required', 'unknown']);
const isObject = value => Boolean(value) && !Array.isArray(value) && typeof value === 'object';

// This remains a veto, never an admission authority. Removing a known negated
// phrase is not a claim that every capability in arbitrary prose was classified.
function affirmativeText(text) {
  const capability = '(?:databases?|postgres(?:ql)?|sqlite|mysql|mongodb|redis|queues?|workers?|secrets?|credentials?|api keys?|authentication|authorization|passwords?|accounts?|oauth|oidc|jwt|outbound requests?|external apis?|external services?|outbound network(?:ing)?|outbound network access|outbound calls?|distributed (?:coordination|systems?|state)|persistence|persistent storage|durable storage|cross-request state|background (?:work|jobs?)|scheduled jobs?|third-party (?:runtime )?(?:dependencies|packages))';
  const negation = new RegExp('\\b(?:no|without|avoid|prohibit|forbid|disallow|do not use|must not use)\\s+(?:(?:a|an|any|using|runtime|external)\\s+)*' + capability + '(?:\\s*(?:,|or|and)\\s*' + capability + ')*\\b', 'gi');
  return String(text || '').replace(negation, '');
}

function productionProfileBlockers(problemStatement = '', requirements = []) {
  const text = [problemStatement, ...requirements.map(item => item?.description || '')].join('\n');
  const affirmative = affirmativeText(text);
  const blockers = [];
  if (/\b(databases?|postgres(?:ql)?|sqlite|mysql|mongodb|redis|persistent storage|durable storage|persist(?:ed|ence|ing)?|stateful)\b/i.test(affirmative)) blockers.push('database or durable application state');
  if (/\b(queues?|workers?|background jobs?|scheduled jobs?|cron|webhook dispatch|retry queues?)\b/i.test(affirmative)) blockers.push('background or queued work');
  if (/\b(secrets?|credentials?|api keys?|oauth|oidc|jwt|passwords?|secret injection)\b/i.test(affirmative)) blockers.push('runtime secrets or credential-backed authentication');
  if (/\b(openai|anthropic|gemini|outbound requests?|external apis?|external services?|inference|llm integration)\b/i.test(affirmative)) blockers.push('outbound service integration');
  return blockers;
}

// Conservative, deliberately incomplete extraction. Unmatched capabilities stay
// unknown. Only the complete operator declaration can supply not-required.
const SIGNALS = {
  'http-request-response': /\b(http|https|endpoints?|greeting|healthz|readyz)\b/i,
  'static-assets': /\b(static (?:assets?|files?|html|pages?|sites?|websites?)|read-only assets?)\b/i,
  'stateless-computation': /\b(stateless computation|calculat(?:e|ion)|convert(?:er|ing)?|transform(?:ation)?)\b/i,
  database: /\b(databases?|postgres(?:ql)?|sqlite|mysql|mongodb|redis)\b/i,
  'durable-storage': /\b(persist(?:ed|ence|ent|ing)?|durable|stateful)\b|\b(?:keep|retain|remember|sav(?:e|ed|ing)|stor(?:e|ed|ing)|surviv(?:e|es))\b[^.!?\n]{0,160}\b(?:restarts?|reboots?|deployments?|tomorrow|next (?:day|week|visit)|later|across sessions?)\b|\b(?:after|across|between)\s+(?:the\s+)?(?:service\s+|process\s+|container\s+|host\s+)?(?:restarts?|reboots?|deployments?)\b/i,
  'cross-request-state': /\b(?:remember|retain|sav(?:e|ing)|stor(?:e|ing)|keep)\b[^.!?\n]{0,120}\b(?:preferences?|settings?|choices?|sessions?|history|records?|notes?|uploads?)\b|\b(?:between|across)\s+(?:requests?|visits?|sessions?)\b|\b(?:shopping cart|session store|shared counter)\b/i,
  'background-work': /\b(queues?|workers?|background (?:jobs?|work)|scheduled jobs?|cron|webhook dispatch|retry queues?)\b|\b(?:every|each)\s+(?:\d+\s+)?(?:minutes?|hours?|days?|night)\b/i,
  'runtime-secrets': /\b(secrets?|credentials?|api keys?|secret injection)\b/i,
  'credential-authentication': /\b(oauth|oidc|jwt|passwords?|authentication|authorization|log[ -]?in|sign[ -]?in|accounts?|rbac)\b/i,
  'outbound-network': /\b(openai|anthropic|gemini|outbound requests?|outbound calls?|outbound network|external apis?|external services?|inference|llm integration|smtp)\b|\b(?:fetch|query|request|retrieve|download|sync)\b[^.!?\n]{0,100}\b(?:another|remote|third.party|external|https?:)\b|\b(?:send|deliver)\b[^.!?\n]{0,60}\b(?:emails?|sms|notifications?|webhooks?)\b/i,
  'distributed-coordination': /\b(distributed|replicas?|cluster|multi.host|multiple (?:hosts|instances)|load.balanc(?:e|er|ing)|consensus|leader election)\b/i,
  'third-party-runtime-dependencies': /\b(express|fastify|koa|nestjs|next\.js|npm (?:packages?|dependencies)|third.party (?:runtime )?(?:packages?|dependencies))\b/i,
  'non-node-runtime': /\b(?:must use|built in|written in|using|build (?:an? )?|use)\s*(?:golang|go|java|spring(?:boot)?|rust|python|fastapi|django)\b/i,
  'non-linux-platform': /\b(?:must (?:run on|use)|requires?|deploy (?:on|to)|run on)\s+(?:windows|macos|darwin|freebsd)\b/i
};

function extractRequestedCapabilities(problemStatement = '', requirements = []) {
  const sources = [{ id: 'problemStatement', text: problemStatement }, ...requirements.map(item => ({ id: item?.id, text: item?.description }))];
  const capabilities = Object.fromEntries(CAPABILITY_IDS.map(id => [id, { requested: 'unknown', evidence: [] }]));
  for (const source of sources) {
    const text = affirmativeText(source.text);
    for (const [id, pattern] of Object.entries(SIGNALS)) {
      const match = text.match(pattern);
      if (match) {
        capabilities[id].requested = 'required';
        capabilities[id].evidence.push({ source: source.id, excerpt: match[0] });
      }
    }
  }
  return { version: 1, authority: 'veto-only', capabilities };
}

function assessProductionCapabilities({ contract, problemStatement, plannerFindings } = {}) {
  const reasons = [];
  const findings = [];
  let unsupported = false;
  const deny = (reason, state = 'unknown') => {
    reasons.push(reason);
    unsupported ||= state === 'unsupported';
  };
  const declaration = isObject(contract?.capabilityDeclaration) ? contract.capabilityDeclaration : null;
  const requirements = Array.isArray(contract?.requirements) ? contract.requirements : [];
  const requirementIds = requirements.map(item => item?.id);
  const declaredCapabilities = isObject(declaration?.capabilities) ? declaration.capabilities : {};
  const statement = problemStatement === undefined ? declaration?.problemStatement : problemStatement;
  const result = {
    version: 1, profile: PROFILE, state: 'unknown', admitted: false,
    declarationDigest: declaration ? digestCapabilities(declaration) : null,
    profileDigest: PROFILE_DIGEST, schemaDigest: CAPABILITY_SCHEMA_DIGEST,
    problemStatementDigest: typeof statement === 'string' ? digestText(statement) : null,
    requirementsDigest: digestCapabilities(requirements),
    capabilities: Object.fromEntries(CAPABILITY_IDS.map(id => [id, {
      profileState: PROFILE_DEFINITION.capabilities[id].state,
      requested: REQUESTED_STATES.has(declaredCapabilities[id]) ? declaredCapabilities[id] : 'unknown'
    }])), findings, reasons
  };
  if (contract?.profile !== PROFILE) deny('The production profile is missing or does not match the pinned profile.');
  if (!declaration) deny('A complete operator-reviewed capability declaration is required; unknown capabilities cannot be admitted.');
  if (declaration) {
    const keys = Object.keys(declaration);
    if (keys.length !== CAPABILITY_SCHEMA.required.length || CAPABILITY_SCHEMA.required.some(key => !Object.hasOwn(declaration, key)) ||
        keys.some(key => !Object.hasOwn(CAPABILITY_SCHEMA.properties, key))) deny('The capability declaration schema is incomplete or contains unknown fields.');
    if (declaration.schemaVersion !== 1 || declaration.schemaDigest !== CAPABILITY_SCHEMA_DIGEST) deny('The capability declaration schema version or digest changed; explicit operator review is required.');
    if (declaration.profile !== PROFILE || declaration.profileDigest !== PROFILE_DIGEST) deny('The capability declaration profile or profile digest does not match this controller.');
    if (declaration.complete !== true) deny('The operator must explicitly declare complete coverage; unreviewed requirements remain unknown.');
    if (typeof declaration.reviewedBy !== 'string' || !declaration.reviewedBy.trim() || declaration.reviewedBy.length > 128 ||
        !isObject(contract?.operators) || !Object.hasOwn(contract.operators, declaration.reviewedBy) ||
        !isObject(contract.operators[declaration.reviewedBy])) deny('The declaration reviewer must reference a pinned operator; reviewer metadata alone is not a signed approval.');
    if (typeof declaration.problemStatement !== 'string' || !declaration.problemStatement.trim() ||
        Buffer.byteLength(declaration.problemStatement) > 64000 ||
        declaration.problemStatementDigest !== digestText(declaration.problemStatement || '')) deny('The reviewed problem statement is missing or its digest is invalid.');
    if (typeof statement !== 'string' || !statement.trim() || statement !== declaration.problemStatement ||
        result.problemStatementDigest !== declaration.problemStatementDigest) deny('The original problem statement differs from the operator-reviewed capability contract.');
    if (declaration.requirementsDigest !== result.requirementsDigest) deny('The approved requirement meanings differ from the capability declaration digest.');
  }
  if (!requirements.length || requirements.some(item => !/^REQ-\d{3}$/.test(item?.id || '') ||
      typeof item.description !== 'string' || !item.description.trim()) ||
      new Set(requirementIds).size !== requirementIds.length) deny('Unique, described operator requirements are required for complete capability coverage.');
  if (Object.keys(declaredCapabilities).length !== CAPABILITY_IDS.length ||
      CAPABILITY_IDS.some(id => !Object.hasOwn(declaredCapabilities, id)) ||
      Object.keys(declaredCapabilities).some(id => !CAPABILITY_IDS.includes(id))) deny('Every catalog capability needs an explicit declaration; unknown or omitted keys are not defaults.');
  for (const id of CAPABILITY_IDS) {
    const requested = result.capabilities[id].requested;
    if (requested === 'unknown') deny(`The requested capability ${id} is unknown or missing.`);
    if (requested === 'required' && result.capabilities[id].profileState !== 'supported') {
      deny(`The profile ${PROFILE} does not support required capability ${id} (${result.capabilities[id].profileState}).`, result.capabilities[id].profileState);
    }
  }
  const mappings = isObject(declaration?.requirementCapabilities) ? declaration.requirementCapabilities : {};
  if (Object.keys(mappings).length !== requirementIds.length || requirementIds.some(id => !Object.hasOwn(mappings, id)) ||
      Object.keys(mappings).some(id => !requirementIds.includes(id))) deny('Every approved requirement must have an explicit capability mapping with no extra requirements.');
  for (const id of requirementIds) {
    const ids = mappings[id];
    if (!Array.isArray(ids) || !ids.length || new Set(ids).size !== ids.length ||
        ids.some(capability => !CAPABILITY_IDS.includes(capability) || declaredCapabilities[capability] !== 'required')) {
      deny(`Requirement ${id} has incomplete or contradictory capability coverage.`);
    }
  }
  for (const id of CAPABILITY_IDS) {
    if (declaredCapabilities[id] === 'required' && !Object.values(mappings).some(ids => Array.isArray(ids) && ids.includes(id))) {
      deny(`Required capability ${id} has no approved requirement mapping.`);
    }
  }

  // Always calculate local findings; supplied planner output can only add vetoes.
  const local = extractRequestedCapabilities(typeof statement === 'string' ? statement : '', requirements);
  for (const extracted of [local, plannerFindings].filter(Boolean)) {
    for (const [id, found] of Object.entries(extracted.capabilities || {})) {
      if (found?.requested !== 'required') continue;
      findings.push({ capability: id, requested: 'required', evidence: found.evidence || [] });
      const support = PROFILE_DEFINITION.capabilities[id]?.state || 'unknown';
      if (support !== 'supported') deny(`Planner findings require ${id}, which the profile classifies as ${support}.`, support);
      if (declaredCapabilities[id] !== 'required') deny(`Planner findings contradict the operator capability declaration for ${id}.`, support);
      for (const evidence of found.evidence || []) {
        if (requirementIds.includes(evidence.source) && (!Array.isArray(mappings[evidence.source]) || !mappings[evidence.source].includes(id))) {
          deny(`Requirement ${evidence.source} omits planner-observed capability ${id} from its declaration.`, support);
        }
      }
    }
  }
  for (const reason of productionProfileBlockers(typeof statement === 'string' ? statement : '', requirements)) {
    deny(`Natural-language defense-in-depth found unsupported ${reason}.`, 'unsupported');
  }
  result.reasons = [...new Set(reasons)];
  result.state = result.reasons.length ? (unsupported ? 'unsupported' : 'unknown') : 'supported';
  result.admitted = result.state === 'supported';
  return result;
}

function assertProductionCapabilities(options) {
  const admission = assessProductionCapabilities(options);
  if (!admission.admitted) {
    const error = new Error(`Production capability admission ${admission.state}: ${admission.reasons.join(' ')} No provider request is authorized.`);
    error.code = 'PRODUCTION_CAPABILITY_ADMISSION_DENIED';
    error.admission = admission;
    throw error;
  }
  return admission;
}

module.exports = {
  PROFILE, PROFILE_DEFINITION, PROFILE_PATH, CAPABILITY_SCHEMA_PATH,
  PROFILE_DIGEST, CAPABILITY_SCHEMA_DIGEST, CAPABILITY_IDS, digestCapabilities,
  extractRequestedCapabilities, productionProfileBlockers, assessProductionCapabilities, assertProductionCapabilities
};
