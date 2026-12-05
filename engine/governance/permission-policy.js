/**
 * Permission Policy Engine
 * Evaluates risk-based authorization across autonomy modes (assisted, supervised,
 * autonomous/full) and approval policies (strict, risk-based, auto-staging).
 */

const { OPERATIONS, RISK_LEVELS, RiskClassifier } = require('./risk-classifier');

class PermissionPolicy {
  constructor(options = {}) {
    this.autonomyMode = options.autonomyMode || 'autonomous'; // assisted | supervised | autonomous | full
    this.approvalPolicy = options.approvalPolicy || 'risk-based'; // strict | risk-based | auto-staging
    this.preApprovedOperations = new Set(options.preApprovedOperations || []);
  }

  isAutonomousMode() {
    return this.autonomyMode === 'autonomous' || this.autonomyMode === 'full';
  }

  /**
   * Evaluates whether an operation is allowed autonomously, requires verification,
   * requires human approval, or is denied.
   */
  evaluate(operation, context = {}) {
    if (this.preApprovedOperations.has(operation)) {
      return { allowed: true, decision: 'PRE_APPROVED', requiresApproval: false };
    }

    // Secrets & destructive DB operations are ALWAYS restricted / human-gated
    if (operation === OPERATIONS.ACCESS_SECRETS) {
      return {
        allowed: false,
        decision: 'DENIED',
        requiresApproval: true,
        reason: 'Direct access to production secrets is restricted by security policy.'
      };
    }

    if (operation === OPERATIONS.DESTRUCTIVE_DB) {
      return {
        allowed: false,
        decision: 'REQUIRE_APPROVAL',
        requiresApproval: true,
        reason: 'Destructive database operations require explicit human approval.'
      };
    }

    // Production deployment requires explicit human approval by default unless explicitly pre-approved
    if (operation === OPERATIONS.DEPLOY_PRODUCTION) {
      return {
        allowed: false,
        decision: 'REQUIRE_APPROVAL',
        requiresApproval: true,
        reason: 'Production deployment requires explicit human release approval by default.'
      };
    }

    // Strict approval policy gates medium+ risk operations
    if (this.approvalPolicy === 'strict' && (operation === OPERATIONS.DB_MIGRATION || operation === OPERATIONS.DEPLOY_STAGING || operation === OPERATIONS.INSTALL_DEPS)) {
      return {
        allowed: false,
        decision: 'REQUIRE_APPROVAL',
        requiresApproval: true,
        reason: `Strict approval policy requires explicit approval for ${operation}.`
      };
    }

    // Assisted mode confirms major stages & deployments
    if (this.autonomyMode === 'assisted' && (operation === OPERATIONS.STAGE_ADVANCE || operation === OPERATIONS.DEPLOY_STAGING || operation === OPERATIONS.SIGN_RELEASE)) {
      return {
        allowed: false,
        decision: 'REQUIRE_APPROVAL',
        requiresApproval: true,
        reason: `Assisted autonomy mode requires human confirmation for ${operation}.`
      };
    }

    // Supervised mode pauses before staging deployment if not auto-staging, allows code & tests
    if (this.autonomyMode === 'supervised' && this.approvalPolicy !== 'auto-staging' && operation === OPERATIONS.DEPLOY_STAGING) {
      return {
        allowed: false,
        decision: 'REQUIRE_APPROVAL',
        requiresApproval: true,
        reason: `Supervised mode requires confirmation before staging deployment.`
      };
    }

    // Read, generate code, run tests, DB migrations (with verification), and autonomous staging deploy proceed
    return {
      allowed: true,
      decision: 'ALLOWED',
      requiresApproval: false,
      requiresVerification: operation === OPERATIONS.DB_MIGRATION || operation === OPERATIONS.DEPLOY_STAGING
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
