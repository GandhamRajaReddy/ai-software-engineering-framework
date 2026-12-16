// Pinned editor support policy. Profiles compose known report adapters only.
// Never load executable modules, adapter names or evidence rules from a product.
const { validateReportFormat } = require('../editor/reports');
const { PRESET_STACKS } = require('../../cli/stack-evaluator');

function freeze(value) {
  if (value && typeof value === 'object') {
    Object.values(value).forEach(freeze);
    Object.freeze(value);
  }
  return value;
}

const adapters = {
  'web-build-v1': {
    runtime: ['node', 'chromium'], capabilities: ['browser'], services: [],
    checks: { build: ['build-files'], browser: ['playwright-json'], accessibility: ['axe-json'] }
  },
  'static-checks-v1': {
    runtime: ['node'], capabilities: [], services: [],
    checks: { test: ['node-test-tap', 'playwright-json', 'pytest-json', 'junit-xml'], security: ['npm-audit-json', 'bandit-json'] }
  },
  'react-django-v1': {
    runtime: ['python', 'django-drf', 'react'], capabilities: ['api'], services: ['django'],
    checks: { test: ['pytest-json'], security: ['bandit-json'] }
  },
  'npm-security-v1': {
    runtime: ['npm'], capabilities: [], services: [],
    checks: { security: ['npm-audit-json'] }
  },
  'django-runtime-v1': {
    runtime: ['python', 'playwright', 'psycopg'], capabilities: [], services: ['django', 'postgres'],
    checks: { test: ['django-runtime-json'] }
  },
  'postgres-session-v1': {
    runtime: ['psycopg', 'playwright'], capabilities: ['authentication', 'postgres'], services: ['postgres'],
    checks: { browser: ['postgres-journey-json'] }
  }
};

function profile(stack, adapterIds, environment, exclusions, deploymentObservation = null) {
  const selected = adapterIds.map(id => adapters[id]);
  const checks = selected.flatMap(adapter => Object.entries(adapter.checks).map(([kind, formats]) => {
    for (const format of formats) validateReportFormat(format, kind);
    return { kind, formats };
  }));
  const union = key => [...new Set(selected.flatMap(adapter => adapter[key]))];
  return { stack, adapters: adapterIds, capabilities: union('capabilities'), services: union('services'),
    environment, checks, exclusions, deploymentObservation, productionQualified: false };
}

const profiles = {
  'static-site-v1': profile('static', ['web-build-v1', 'static-checks-v1'], 'static-files',
    ['server-rendering', 'api', 'database'], 'static-staging'),
  'python-react-postgres-single-host-v1': profile('django-drf',
    ['react-django-v1', 'postgres-session-v1', 'django-runtime-v1', 'web-build-v1', 'npm-security-v1'], 'disposable-loopback',
    ['multi-row-transactions', 'external-services', 'hosted-deployment'])
};

const registry = freeze({
  schemaVersion: 1, authority: 'editor-development', productionQualified: false,
  adapters, profiles, developmentStacks: Object.keys(PRESET_STACKS),
  // Reference probes are discoverable but cannot satisfy application evidence.
  referenceProbes: {
    'spring-reservation-v1': { runtime: ['java21', 'spring-boot', 'postgres'],
      entry: 'engine/qualification/surefire.py', environment: 'disposable-loopback',
      exclusions: ['hosted-deployment', 'product-admission'], productionQualified: false },
    'mern-cart-v1': { runtime: ['react', 'express', 'node', 'mongodb'],
      entry: 'engine/qualification/cart-runtime.js', environment: 'disposable-loopback',
      exclusions: ['hosted-deployment', 'product-admission'], productionQualified: false },
    'typescript-cart-v1': { runtime: ['typescript', 'react', 'express', 'node', 'postgres'],
      entry: 'engine/qualification/cart-runtime.js', environment: 'disposable-loopback',
      exclusions: ['nextjs', 'hosted-deployment', 'product-admission'], productionQualified: false },
    'async-services-v1': { runtime: ['python', 'redis', 'celery', 'websocket'],
      entry: 'engine/qualification/async_services.py', environment: 'disposable-loopback',
      exclusions: ['live-provider', 'hosted-recovery', 'product-admission'], productionQualified: false }
  },
  unsupported: ['redis', 'worker', 'celery', 'websocket', 'external-integration', 'mongodb', 'payments']
});

function lookup(id) {
  return typeof id === 'string' && Object.hasOwn(profiles, id) ? profiles[id] : null;
}

function identifiers(values, label) {
  if (!Array.isArray(values) || values.length > 64 || new Set(values).size !== values.length ||
      !values.every(v => typeof v === 'string' && /^[a-z][a-z0-9-]{0,47}$/.test(v))) {
    throw new Error('Architecture: invalid or duplicate ' + label + '.');
  }
  return values;
}

// Explicit declarations in the original goal and checkpointed requirements are
// additive. A later architecture cannot silently omit a mandated dependency.
function requirements(scope) {
  const result = { capabilities: new Set(), services: new Set() };
  for (const line of scope.split(/\r?\n/)) {
    const match = /^\s*(?:[-*]\s+)?required (capabilities|services)\s*:(.*)$/i.exec(line);
    if (!match) continue;
    const key = match[1].toLowerCase();
    for (const value of identifiers(match[2].split(',').map(s => s.trim()), key)) result[key].add(value);
  }
  // Conservative veto for direct requests. Prose never grants support.
  const signals = /\b(?:use|requires?|needs?|integrate(?: with)?|using)\s+(?:a |an )?(redis|celery|websockets?|mongodb|background workers?|external APIs?)\b/gi;
  for (const match of scope.matchAll(signals)) {
    if (/\b(?:not|never|without|avoid|no|don't|doesn't)\s+$/i.test(scope.slice(Math.max(0, match.index - 16), match.index))) continue;
    const name = match[1].toLowerCase();
    if (name.startsWith('background')) result.capabilities.add('worker');
    else if (name.startsWith('external')) result.capabilities.add('external-integration');
    else if (name.startsWith('websocket')) result.capabilities.add('websocket');
    else result.services.add(name);
  }
  return result;
}

function supports(entry, required) {
  return ['capabilities', 'services'].every(key => [...required[key]].every(id => entry[key].includes(id)));
}

function editorSupport(stack, scope) {
  const required = requirements(scope);
  const matches = Object.keys(profiles).filter(id => profiles[id].stack === stack && supports(profiles[id], required));
  return { registryVersion: registry.schemaVersion, profiles: matches, productionQualified: false };
}

function resolveProfile(decision, scope) {
  const { stack, profile: id, capabilities, requiredServices = [] } = decision;
  if (Object.hasOwn(decision, 'requiredRegistryVersion') && decision.requiredRegistryVersion !== registry.schemaVersion) {
    throw new Error('Architecture: incompatible editor registry version. Inspect editor capabilities before choosing a profile.');
  }
  for (const key of ['services', 'adapters', 'registryVersion', 'evidence', 'checks', 'productionQualified', 'deploymentObservation']) {
    if (Object.hasOwn(decision, key)) throw new Error('Architecture: reserved registry output ' + key + '. Declare capabilities and requiredServices.');
  }
  if (Object.hasOwn(decision, 'requiredCapabilities')) throw new Error('Architecture: use capabilities for the complete set of required capabilities.');
  identifiers(capabilities, 'application capabilities');
  identifiers(requiredServices, 'required services');
  const required = requirements(scope);
  required.capabilities.add('browser');
  for (const capability of required.capabilities) {
    if (!capabilities.includes(capability)) throw new Error('Architecture: missing required capability ' + capability + '.');
  }
  if (id === 'development-only') {
    return { registryVersion: registry.schemaVersion, evidence: null, adapters: [],
      services: [...new Set([...required.services, ...requiredServices])], productionQualified: false };
  }
  const entry = lookup(id);
  if (!entry) throw new Error('Architecture: unknown profile.');
  for (const service of requiredServices) required.services.add(service);
  for (const service of required.services) {
    if (!entry.services.includes(service)) throw new Error('Architecture: unsupported service ' + service + ' for ' + id + '.');
  }
  if (entry.stack !== stack || capabilities.length !== entry.capabilities.length ||
      !entry.capabilities.every(c => capabilities.includes(c)) ||
      (decision.environment !== undefined && decision.environment !== entry.environment)) {
    throw new Error('Architecture: unsupported stack, capability, service or environment for profile. Use development-only or review requirements.');
  }
  return { registryVersion: registry.schemaVersion, adapters: entry.adapters, environment: entry.environment,
    services: entry.services, checks: entry.checks, productionQualified: false, deploymentObservation: entry.deploymentObservation,
    evidence: entry.checks.filter(check => check.formats.length === 1).map(check => check.formats[0]) };
}

function verifyReports(id, records) {
  const entry = lookup(id);
  if (!entry) throw new Error('Architecture: development-only stack has no integrated verification adapter.');
  for (const { kind, formats } of entry.checks) {
    if (!records.some(r => r?.kind === kind && formats.includes(r.report?.format))) {
      throw new Error('Architecture: missing ' + formats.join(' or ') + ' for ' + kind + '.');
    }
  }
}

module.exports = { registry, lookup, editorSupport, resolveProfile, verifyReports };
