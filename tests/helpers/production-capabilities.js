const crypto = require('node:crypto');
const {
  PROFILE, PROFILE_DIGEST, CAPABILITY_SCHEMA_DIGEST, CAPABILITY_IDS, digestCapabilities
} = require('../../engine/planning/production-capability-admission');

// Fixture data must declare its own intent. This helper only fills deterministic
// version/digest pins, never infers requirements or defaults a capability absent.
function fixtureCapabilityDeclaration({ contract, problemStatement, reviewedBy, capabilities, requirementCapabilities }) {
  if (typeof problemStatement !== 'string' || !problemStatement.trim() || typeof reviewedBy !== 'string' ||
      !capabilities || Object.keys(capabilities).length !== CAPABILITY_IDS.length ||
      CAPABILITY_IDS.some(id => !Object.hasOwn(capabilities, id) || !['required', 'not-required', 'unknown'].includes(capabilities[id])) ||
      !requirementCapabilities || !Array.isArray(contract?.requirements) ||
      Object.keys(requirementCapabilities).length !== contract.requirements.length ||
      contract.requirements.some(requirement => !Object.hasOwn(requirementCapabilities, requirement.id) ||
        !Array.isArray(requirementCapabilities[requirement.id]) || !requirementCapabilities[requirement.id].length)) {
    throw new Error('Capability fixtures require explicit complete capability and per-requirement intent; no inferred defaults are permitted.');
  }
  return {
    schemaVersion: 1, schemaDigest: CAPABILITY_SCHEMA_DIGEST, profile: PROFILE, profileDigest: PROFILE_DIGEST,
    problemStatement, problemStatementDigest: crypto.createHash('sha256').update(problemStatement).digest('hex'),
    requirementsDigest: digestCapabilities(contract.requirements), complete: true, reviewedBy,
    capabilities: structuredClone(capabilities), requirementCapabilities: structuredClone(requirementCapabilities)
  };
}

module.exports = { fixtureCapabilityDeclaration };
