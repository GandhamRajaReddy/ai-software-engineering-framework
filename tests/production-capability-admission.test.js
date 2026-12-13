const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  PROFILE, PROFILE_DEFINITION, PROFILE_DIGEST, CAPABILITY_SCHEMA_DIGEST, CAPABILITY_IDS,
  digestCapabilities, assessProductionCapabilities, assertProductionCapabilities
} = require('../engine/planning/production-capability-admission');
const { RequirementsPlanner } = require('../engine/planning/requirements-planner');
const { ArchitecturePlanner } = require('../engine/planning/architecture-planner');
const { ContextBuilder } = require('../engine/planning/context-builder');
const { fixtureCapabilityDeclaration } = require('./helpers/production-capabilities');
const GREETING_PROBLEM = 'Build a stateless Node.js HTTP greeting API without a database.';

const greetingCapabilities = {
  'http-request-response': 'required', 'static-assets': 'not-required', 'stateless-computation': 'not-required',
  database: 'not-required', 'durable-storage': 'not-required', 'cross-request-state': 'not-required',
  'background-work': 'not-required', 'runtime-secrets': 'not-required', 'credential-authentication': 'not-required',
  'outbound-network': 'not-required', 'distributed-coordination': 'not-required',
  'third-party-runtime-dependencies': 'not-required', 'non-node-runtime': 'not-required',
  'non-linux-platform': 'not-required', 'unclassified-capability': 'not-required'
};

function greetingContract(problemStatement = GREETING_PROBLEM) {
  const contract = {
    profile: PROFILE, files: ['server.js'],
    operators: { alice: { role: 'release-director', publicKey: 'not-prompt-data' } },
    requirements: [{ id: 'REQ-001', description: 'Respond to health and greeting HTTP requests.' }],
    cases: [{ id: 'AC-GREET', requirementId: 'REQ-001', method: 'GET', path: '/', status: 200, expectedBody: 'hello' }]
  };
  contract.capabilityDeclaration = fixtureCapabilityDeclaration({ contract, problemStatement, reviewedBy: 'alice',
    capabilities: greetingCapabilities, requirementCapabilities: { 'REQ-001': ['http-request-response'] } });
  return contract;
}

test('the packaged profile declares the narrow runtime without implied unsupported features', () => {
  assert.equal(PROFILE_DEFINITION.id, 'node-http-single-host-v1');
  assert.equal(PROFILE_DEFINITION.runtime.platform, 'linux');
  assert.equal(PROFILE_DEFINITION.runtime.dependencies, 'node-builtins-only');
  for (const capability of ['database', 'durable-storage', 'cross-request-state', 'runtime-secrets',
    'outbound-network', 'background-work', 'distributed-coordination', 'third-party-runtime-dependencies', 'non-node-runtime']) {
    assert.equal(PROFILE_DEFINITION.capabilities[capability].state, 'unsupported', capability);
  }
  assert.equal(PROFILE_DEFINITION.capabilities['unclassified-capability'].state, 'unknown');
  assert.ok(Object.isFrozen(PROFILE_DEFINITION.capabilities));
  const schema = require('../contracts/production_capability_declaration_schema.json');
  assert.deepEqual(schema.properties.capabilities.required.toSorted(), CAPABILITY_IDS.toSorted());
  assert.deepEqual(Object.keys(schema.properties.capabilities.properties).toSorted(), CAPABILITY_IDS.toSorted());
  assert.deepEqual(schema.properties.requirementCapabilities.additionalProperties.items.enum.toSorted(), CAPABILITY_IDS.toSorted());
});

test('a complete operator-reviewed greeting declaration admits exact approved requirements', () => {
  const contract = greetingContract();
  const admission = assertProductionCapabilities({ contract, problemStatement: GREETING_PROBLEM });
  assert.equal(admission.state, 'supported');
  assert.equal(admission.admitted, true);
  assert.equal(admission.declarationDigest, digestCapabilities(contract.capabilityDeclaration));
  assert.equal(admission.profileDigest, PROFILE_DIGEST);
  assert.equal(admission.schemaDigest, CAPABILITY_SCHEMA_DIGEST);
  assert.equal(admission.capabilities['database'].requested, 'not-required');
  assert.deepEqual(admission.reasons, []);
});

test('missing, unknown, unsupported and malformed declarations fail closed', () => {
  const cases = [
    ['missing declaration', c => { delete c.capabilityDeclaration; }, 'unknown'],
    ['incomplete review', c => { c.capabilityDeclaration.complete = false; }, 'unknown'],
    ['missing capability', c => { delete c.capabilityDeclaration.capabilities.database; }, 'unknown'],
    ['unknown capability need', c => { c.capabilityDeclaration.capabilities.database = 'unknown'; }, 'unknown'],
    ['required unsupported capability', c => { c.capabilityDeclaration.capabilities.database = 'required'; }, 'unsupported'],
    ['outside the catalog', c => { c.capabilityDeclaration.capabilities['unclassified-capability'] = 'required'; }, 'unknown'],
    ['new key without policy', c => { c.capabilityDeclaration.capabilities.telepathy = 'not-required'; }, 'unknown'],
    ['unreviewed requirement', c => { delete c.capabilityDeclaration.requirementCapabilities['REQ-001']; }, 'unknown'],
    ['empty requirement mapping', c => { c.capabilityDeclaration.requirementCapabilities['REQ-001'] = []; }, 'unknown'],
    ['undeclared requirement need', c => { c.capabilityDeclaration.requirementCapabilities['REQ-001'] = ['database']; }, 'unknown'],
    ['unused declared supported need', c => { c.capabilityDeclaration.capabilities['static-assets'] = 'required'; }, 'unknown'],
    ['malformed requirement mapping', c => { c.capabilityDeclaration.requirementCapabilities['REQ-001'] = 7; }, 'unknown'],
    ['unknown operator', c => { c.capabilityDeclaration.reviewedBy = 'mallory'; }, 'unknown'],
    ['unknown schema field', c => { c.capabilityDeclaration.allowUnknown = true; }, 'unknown'],
    ['unknown schema version', c => { c.capabilityDeclaration.schemaVersion = 0; }, 'unknown']
  ];
  for (const [label, mutate, expected] of cases) {
    const contract = greetingContract();
    mutate(contract);
    const result = assessProductionCapabilities({ contract, problemStatement: GREETING_PROBLEM });
    assert.equal(result.state, expected, label);
    assert.equal(result.admitted, false, label);
    assert.ok(result.reasons.length > 0, label);
    assert.throws(() => assertProductionCapabilities({ contract, problemStatement: GREETING_PROBLEM }), /capability admission/i, label);
  }
});

test('schema, profile, problem and requirement meaning pins reject stale or changed declarations', () => {
  const mutations = [
    c => { c.capabilityDeclaration.profile = 'another-profile'; },
    c => { c.capabilityDeclaration.profileDigest = 'a'.repeat(64); },
    c => { c.capabilityDeclaration.schemaDigest = 'b'.repeat(64); },
    c => { c.capabilityDeclaration.problemStatement = 'Different request'; },
    c => { c.capabilityDeclaration.requirementsDigest = 'c'.repeat(64); },
    c => { c.requirements[0].description = 'Return a different value'; },
    c => { c.requirements.push({ id: 'REQ-002', description: 'An additional requirement' }); }
  ];
  for (const mutate of mutations) {
    const contract = greetingContract();
    mutate(contract);
    assert.equal(assessProductionCapabilities({ contract, problemStatement: GREETING_PROBLEM }).admitted, false);
  }
  const contract = greetingContract();
  assert.equal(assessProductionCapabilities({ contract, problemStatement: GREETING_PROBLEM + ' A new feature.' }).admitted, false);
  assert.equal(assessProductionCapabilities({ contract, problemStatement: '' }).admitted, false);
  assert.equal(assessProductionCapabilities({ contract }).admitted, true, 'direct deploy uses the pinned operator statement');
});

test('planner extraction preserves unknown and cannot turn absent evidence into not-required', () => {
  const extracted = RequirementsPlanner.extractProductionCapabilities('Build a useful product.');
  for (const id of CAPABILITY_IDS) assert.equal(extracted.capabilities[id].requested, 'unknown', id);
  const admitted = assessProductionCapabilities({ contract: { profile: PROFILE, requirements: [] }, plannerFindings: extracted });
  assert.equal(admitted.admitted, false);
  assert.equal(admitted.state, 'unknown');
});

test('indirect state and integration requests contradict a stateless declaration', () => {
  const examples = [
    ['Keep visitor preferences after the service restarts.', 'durable-storage'],
    ['Remember each visitor\'s choices between visits.', 'cross-request-state'],
    ['Retain uploaded documents across deployments.', 'durable-storage'],
    ['Users can save notes and read them tomorrow.', 'durable-storage'],
    ['Synchronize the counter across multiple instances.', 'distributed-coordination'],
    ['Fetch current exchange rates from another service.', 'outbound-network'],
    ['Send an email when the work completes.', 'outbound-network'],
    ['Run a cleanup every hour.', 'background-work'],
    ['Use Express to serve the endpoints.', 'third-party-runtime-dependencies'],
    ['Must run on Windows.', 'non-linux-platform']
  ];
  for (const [extra, capability] of examples) {
    const problemStatement = GREETING_PROBLEM + ' ' + extra;
    const contract = greetingContract(problemStatement);
    const findings = RequirementsPlanner.extractProductionCapabilities(problemStatement, contract.requirements);
    assert.equal(findings.capabilities[capability].requested, 'required', extra);
    const result = assessProductionCapabilities({ contract, problemStatement, plannerFindings: findings });
    assert.equal(result.admitted, false, extra);
    assert.equal(result.state, 'unsupported', extra);
    assert.throws(() => RequirementsPlanner.admitProductionCapabilities(problemStatement, contract), /capability admission/i);
  }
});

test('negative constraints remain accepted and affirmative clauses still veto', () => {
  const statement = GREETING_PROBLEM + ' No runtime secrets, queues or workers. Avoid Redis. No outbound requests or distributed coordination. No authentication, accounts or passwords. No background jobs or third-party runtime dependencies.';
  const contract = greetingContract(statement);
  assert.equal(RequirementsPlanner.admitProductionCapabilities(statement, contract).admitted, true);
  const contradictory = statement + ' But use PostgreSQL for the records.';
  const changed = greetingContract(contradictory);
  assert.equal(assessProductionCapabilities({ contract: changed, problemStatement: contradictory }).admitted, false);
  assert.ok(RequirementsPlanner.productionProfileBlockers(contradictory).length > 0);
});

test('requirements planning binds the admitted capability authority into hard constraints', () => {
  const contract = greetingContract();
  const profile = RequirementsPlanner.analyzeProblemProfile(GREETING_PROBLEM, null, { productionContract: contract });
  assert.equal(profile.productionCapabilityAdmission.state, 'supported');
  assert.equal(profile.hardConstraints.capabilityDeclarationDigest, digestCapabilities(contract.capabilityDeclaration));
  assert.ok(profile.hardConstraints.prohibitedCapabilities.includes('durable-storage'));
  const architecture = new ArchitecturePlanner().planArchitecture({
    problemStatement: GREETING_PROBLEM, deploymentTarget: 'production', productionContract: contract
  });
  assert.equal(architecture.productionCapabilityAdmission.declarationDigest, profile.productionCapabilityAdmission.declarationDigest);
  assert.equal(architecture.hardConstraints.capabilityDeclarationDigest, profile.hardConstraints.capabilityDeclarationDigest);
  const unreviewed = new ArchitecturePlanner().planArchitecture({ problemStatement: GREETING_PROBLEM, deploymentTarget: 'production' });
  assert.equal(unreviewed.productionCapabilityAdmission.state, 'unknown');
  assert.equal(unreviewed.productionCapabilityAdmission.admitted, false);
  const noLanguage = 'Build an HTTP greeting endpoint without a database.';
  const withProposedRuntime = greetingContract(noLanguage);
  assert.throws(() => new ArchitecturePlanner().planArchitecture({ problemStatement: noLanguage,
    deploymentTarget: 'production', productionContract: withProposedRuntime, proposedStack: 'go-microservice'
  }), /required runtime go conflicts/);
});

test('reviewed production exclusions override heuristic feature additions from negative prose', () => {
  const problemStatement = GREETING_PROBLEM + ' No queues or workers. No authentication, accounts or passwords. No external APIs.';
  const contract = greetingContract(problemStatement);
  const profile = RequirementsPlanner.analyzeProblemProfile(problemStatement, null, { productionContract: contract });
  assert.equal(profile.needsAsyncQueue, false);
  assert.equal(profile.needsWebhookSignatures, false);
  assert.equal(profile.needsAuth, false);
  assert.equal(profile.needsAcid, false);
  assert.equal(profile.needsMultiTenant, false);
  assert.equal(profile.aiIntegration, false);
  const baseline = RequirementsPlanner.synthesizeBaselineSpec('greeting', problemStatement, profile);
  assert.doesNotMatch(baseline, /### \[REQ-\d+\] (?:Authentication|Asynchronous)/);
  assert.doesNotMatch(baseline, /persists state reliably|DB-verified/);
});

test('prompt provenance binds exact capability authority and refuses a changed or incomplete contract', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'asef-capability-prompt-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const contract = greetingContract();
  const builder = new ContextBuilder(dir, { productionContract: contract });
  const initial = builder.buildPromptContext({ problemStatement: GREETING_PROBLEM });
  assert.equal(initial.provenance.capabilityDeclarationDigest, digestCapabilities(contract.capabilityDeclaration));
  assert.equal(initial.provenance.productionProfileDigest, PROFILE_DIGEST);
  assert.match(initial.prompt, /capabilityDeclaration/);
  assert.ok(initial.prompt.includes(initial.provenance.capabilityDeclarationDigest));
  assert.doesNotMatch(initial.prompt, /not-prompt-data/);
  contract.capabilityDeclaration.capabilities.database = 'unknown';
  assert.throws(() => builder.buildPromptContext({ problemStatement: GREETING_PROBLEM }), /capability admission/i);
});

test('fixture declarations refuse inferred defaults or missing per-requirement intent', () => {
  assert.throws(() => fixtureCapabilityDeclaration({
    contract: { requirements: [{ id: 'REQ-001', description: 'Remember visitor settings after restart.' }] },
    reviewedBy: 'alice', problemStatement: 'A stateful settings service'
  }), /fixtures require explicit complete/i);
  const contract = greetingContract();
  assert.throws(() => fixtureCapabilityDeclaration({ contract, problemStatement: GREETING_PROBLEM, reviewedBy: 'alice',
    capabilities: { 'http-request-response': 'required' }, requirementCapabilities: { 'REQ-001': ['http-request-response'] }
  }), /fixtures require explicit complete/i);
  assert.throws(() => fixtureCapabilityDeclaration({ contract, problemStatement: GREETING_PROBLEM, reviewedBy: 'alice',
    capabilities: greetingCapabilities, requirementCapabilities: {}
  }), /fixtures require explicit complete/i);
});
