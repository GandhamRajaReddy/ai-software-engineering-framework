/**
 * Permission Policy Engine (Deny-By-Default)
 * Evaluates risk-based authorization across autonomy modes (assisted, supervised,
 * autonomous/full) and approval policies (strict, risk-based, auto-staging).
 * Pre-approved grants can be scoped by operation, projectId, scopeKey, and expiry.
 */

const { OPERATIONS, RISK_LEVELS, RiskClassifier } = require('./risk-classifier');

class PermissionPolicy {
  constructor(options = {}) {
    this.autonomyMode = options.autonomyMode || 'autonomous'; // assisted | supervised | autonomous | full
    this.approvalPolicy = options.approvalPolicy || 'risk-based'; // strict | risk-based | auto-staging
    this.projectId = options.projectId || null;
    this.preApprovedGrants = (options.preApprovedOperations || []).map(entry => {
      if (typeof entry === 'string') {
        return { operation: entry, projectId: null, scopeKey: null, expiresAt: null };
      }
      return entry;
    });
  }

  isAutonomousMode() {
    return this.autonomyMode === 'autonomous' || this.autonomyMode === 'full';
  }

  _matchPreApprovedGrant(operation, context = {}) {
    const now = Date.now();
    for (const grant of this.preApprovedGrants) {
      if (!grant || grant.operation !== operation) continue;
      if (grant.projectId && (context.projectId || this.projectId) && grant.projectId !== (context.projectId || this.projectId)) {
        continue;
      }
      if (grant.scopeKey && context.scopeKey && grant.scopeKey !== context.scopeKey) {
        continue;
      }
      if (grant.expiresAt && Date.parse(grant.expiresAt) <= now) {
        continue;
      }
      if (grant.expiresAtMs && grant.expiresAtMs <= now) {
        continue;
      }
      return grant;
    }
    return null;
  }

  /**
   * Evaluates whether an operation is allowed autonomously, requires verification,
   * requires human approval, or is denied.
   */
  evaluate(operation, context = {}) {
    // Unknown tools / operations & secret access are ALWAYS denied
    if (!operation || operation === OPERATIONS.UNKNOWN) {
      return {
        allowed: false,
        decision: 'DENIED',
        requiresApproval: false,
        reason: 'Unknown or unregistered tool/operation is denied by default policy.'
      };
    }

    if (operation === OPERATIONS.ACCESS_SECRETS || operation === OPERATIONS.UNRESTRICTED_PROCESS) {
      return {
        allowed: false,
        decision: 'DENIED',
        requiresApproval: false,
        reason: operation === OPERATIONS.UNRESTRICTED_PROCESS
          ? 'Unrestricted subprocess spawning or shell alias bypass is forbidden by sandbox policy.'
          : 'Direct access to production secrets or protected paths is restricted by security policy.'
      };
    }

    const validGrant = this._matchPreApprovedGrant(operation, context);
    if (validGrant) {
      return { allowed: true, decision: 'PRE_APPROVED', requiresApproval: false };
    }

    if (operation === OPERATIONS.DESTRUCTIVE_DB) {
      return {
        allowed: false,
        decision: 'REQUIRE_APPROVAL',
        requiresApproval: true,
        reason: 'Destructive database operations require explicit human approval.'
      };
    }

    if (operation === OPERATIONS.DEPLOY_PRODUCTION) {
      return {
        allowed: false,
        decision: 'REQUIRE_APPROVAL',
        requiresApproval: true,
        reason: 'Production deployment requires explicit human release approval by default.'
      };
    }

    if (this.approvalPolicy === 'strict' && (operation === OPERATIONS.DB_MIGRATION || operation === OPERATIONS.DEPLOY_STAGING || operation === OPERATIONS.INSTALL_DEPS)) {
      return {
        allowed: false,
        decision: 'REQUIRE_APPROVAL',
        requiresApproval: true,
        reason: `Strict approval policy requires explicit approval for ${operation}.`
      };
    }

    if (this.autonomyMode === 'assisted' && (operation === OPERATIONS.STAGE_ADVANCE || operation === OPERATIONS.DEPLOY_STAGING || operation === OPERATIONS.SIGN_RELEASE)) {
      return {
        allowed: false,
        decision: 'REQUIRE_APPROVAL',
        requiresApproval: true,
        reason: `Assisted autonomy mode requires human confirmation for ${operation}.`
      };
    }

    if (this.autonomyMode === 'supervised' && this.approvalPolicy !== 'auto-staging' && operation === OPERATIONS.DEPLOY_STAGING) {
      return {
        allowed: false,
        decision: 'REQUIRE_APPROVAL',
        requiresApproval: true,
        reason: `Supervised mode requires confirmation before staging deployment.`
      };
    }

    if ([OPERATIONS.READ_FILES, OPERATIONS.GENERATE_CODE, OPERATIONS.RUN_TESTS, OPERATIONS.DB_MIGRATION, OPERATIONS.DEPLOY_STAGING, OPERATIONS.SIGN_RELEASE, OPERATIONS.STAGE_ADVANCE, OPERATIONS.INSTALL_DEPS].includes(operation)) {
      return {
        allowed: true,
        decision: 'ALLOWED',
        requiresApproval: false,
        requiresVerification: operation === OPERATIONS.DB_MIGRATION || operation === OPERATIONS.DEPLOY_STAGING
      };
    }

    return {
      allowed: false,
      decision: 'DENIED',
      requiresApproval: false,
      reason: `Unrecognized operation "${operation}" rejected by deny-by-default policy.`
    };
  }

  evaluateToolPermission(toolName, agentId, context = {}) {
    const classified = RiskClassifier.classifyToolCall(toolName, context);
    return this.evaluate(classified.operation, { ...context, agentId });
  }
}

module.exports = {
  PermissionPolicy
};
