const { fixtureCapabilityDeclaration } = require('./production-capabilities');

// A deliberately narrow fixture intent, not a planner/defaulting API. Every test
// caller still supplies the exact reviewed statement and REQ capability mapping.
const HTTP_ONLY = Object.freeze({
  'http-request-response': 'required',
  'static-assets': 'not-required',
  'stateless-computation': 'not-required',
  database: 'not-required',
  'durable-storage': 'not-required',
  'cross-request-state': 'not-required',
  'background-work': 'not-required',
  'runtime-secrets': 'not-required',
  'credential-authentication': 'not-required',
  'outbound-network': 'not-required',
  'distributed-coordination': 'not-required',
  'third-party-runtime-dependencies': 'not-required',
  'non-node-runtime': 'not-required',
  'non-linux-platform': 'not-required',
  'unclassified-capability': 'not-required'
});

module.exports = { HTTP_ONLY, fixtureCapabilityDeclaration };
