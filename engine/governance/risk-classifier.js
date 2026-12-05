/**
 * Risk Classifier
 * Classifies lifecycle actions, tool calls, and commands into risk levels.
 */

const RISK_LEVELS = {
  LOW: 'LOW',
  MEDIUM: 'MEDIUM',
  HIGH: 'HIGH',
  CRITICAL: 'CRITICAL'
};

const OPERATIONS = {
  READ_FILES: 'READ_FILES',
  GENERATE_CODE: 'GENERATE_CODE',
  RUN_TESTS: 'RUN_TESTS',
  DB_MIGRATION: 'DB_MIGRATION',
  INSTALL_DEPS: 'INSTALL_DEPS',
  DESTRUCTIVE_DB: 'DESTRUCTIVE_DB',
  ACCESS_SECRETS: 'ACCESS_SECRETS',
  DEPLOY_STAGING: 'DEPLOY_STAGING',
  DEPLOY_PRODUCTION: 'DEPLOY_PRODUCTION',
  SIGN_RELEASE: 'SIGN_RELEASE',
  STAGE_ADVANCE: 'STAGE_ADVANCE'
};

class RiskClassifier {
  static classifyToolCall(toolName, context = {}) {
    if (toolName === 'read_file' || toolName === 'list_files' || toolName === 'verify_grounding') {
      return { operation: OPERATIONS.READ_FILES, risk: RISK_LEVELS.LOW };
    }
    if (toolName === 'write_artifact') {
      const rel = (context.relPath || '').toLowerCase();
      if (rel.includes('migration') || rel.includes('alembic') || rel.endsWith('.sql')) {
        return { operation: OPERATIONS.DB_MIGRATION, risk: RISK_LEVELS.MEDIUM };
      }
      return { operation: OPERATIONS.GENERATE_CODE, risk: RISK_LEVELS.LOW };
    }
    if (toolName === 'run_tests' || toolName === 'scan_security' || toolName === 'http_probe') {
      const cmd = (context.command || '').toLowerCase();
      if (/\b(drop\s+table|truncate|drop\s+database|delete\s+from)\b/i.test(cmd)) {
        return { operation: OPERATIONS.DESTRUCTIVE_DB, risk: RISK_LEVELS.CRITICAL };
      }
      if (/^(npm|pip|pip3|pnpm|yarn)\s+(install|ci|add)\b/i.test(cmd)) {
        return { operation: OPERATIONS.INSTALL_DEPS, risk: RISK_LEVELS.MEDIUM };
      }
      return { operation: OPERATIONS.RUN_TESTS, risk: RISK_LEVELS.LOW };
    }
    if (toolName === 'docker_build' || toolName === 'docker_run') {
      const target = (context.target || 'staging').toLowerCase();
      if (target === 'production') {
        return { operation: OPERATIONS.DEPLOY_PRODUCTION, risk: RISK_LEVELS.CRITICAL };
      }
      return { operation: OPERATIONS.DEPLOY_STAGING, risk: RISK_LEVELS.MEDIUM };
    }
    if (toolName === 'sign_manifest') {
      return { operation: OPERATIONS.SIGN_RELEASE, risk: RISK_LEVELS.HIGH };
    }
    return { operation: OPERATIONS.GENERATE_CODE, risk: RISK_LEVELS.MEDIUM };
  }

  static classifyDeploymentTarget(target = 'staging') {
    if (target === 'production') {
      return { operation: OPERATIONS.DEPLOY_PRODUCTION, risk: RISK_LEVELS.CRITICAL };
    }
    if (target === 'staging' || target === 'docker' || target === 'local') {
      return { operation: OPERATIONS.DEPLOY_STAGING, risk: RISK_LEVELS.MEDIUM };
    }
    return { operation: OPERATIONS.READ_FILES, risk: RISK_LEVELS.LOW };
  }
}

module.exports = {
  RISK_LEVELS,
  OPERATIONS,
  RiskClassifier
};
