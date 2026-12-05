/**
 * Agent Registry
 * Discovers specialist personas from agents/*.md, binds formal capabilities,
 * allowed tools, skills, and schema-validated contracts, and performs
 * dynamic specialist selection tailored to project architecture profiles.
 */

const fs = require('fs');
const path = require('path');
const { SchemaValidator } = require('../../cli/schema-validator');

const DEFAULT_AGENT_SPECS = {
  orchestrator: {
    agent_id: 'orchestrator',
    name: 'Orchestrator',
    role: 'Master SDLC Lifecycle Director & Release Manager',
    authority_level: 'orchestrator',
    capabilities: ['lifecycle_coordination', 'release_governance', 'signing'],
    skills: ['production-deployment-gate', 'drift-detection-audit'],
    allowed_tools: ['read_file', 'list_files', 'sign_manifest'],
    stages: [0, 7],
    input_contract: 'contracts/project_context_schema.json',
    output_contract: 'contracts/release_decision_schema.json'
  },
  requirements_analyst: {
    agent_id: 'requirements_analyst',
    name: 'Requirements Analyst',
    role: 'Requirements Engineer & Ambiguity Resolver',
    authority_level: 'architect',
    capabilities: ['requirements_analysis', 'acceptance_criteria', 'gherkin'],
    skills: ['evidence-based-stack-selection', 'token-budget-optimization'],
    allowed_tools: ['read_file', 'list_files', 'write_artifact'],
    stages: [0, 1],
    input_contract: 'contracts/project_context_schema.json',
    output_contract: '01_requirements_spec.md'
  },
  system_architect: {
    agent_id: 'system_architect',
    name: 'System Architect',
    role: 'Evidence-Based Technology Selector & System Designer',
    authority_level: 'architect',
    capabilities: ['architecture', 'database_design', 'api_contracts', 'stack_selection'],
    skills: ['evidence-based-stack-selection', 'backend-architecture', 'database-engineering', 'api-design-principles'],
    allowed_tools: ['read_file', 'list_files', 'write_artifact'],
    stages: [2],
    input_contract: '01_requirements_spec.md',
    output_contract: '02_tech_decision_record.md'
  },
  task_planner: {
    agent_id: 'task_planner',
    name: 'Task Planner',
    role: 'Work Breakdown & Dependency DAG Planner',
    authority_level: 'architect',
    capabilities: ['dag_planning', 'task_decomposition', 'file_ownership'],
    skills: ['token-budget-optimization', 'backend-architecture'],
    allowed_tools: ['read_file', 'list_files', 'write_artifact'],
    stages: [3],
    input_contract: '02_tech_decision_record.md',
    output_contract: 'contracts/task_definition_schema.json'
  },
  design_critic: {
    agent_id: 'design_critic',
    name: 'Frontend & Design Specialist',
    role: 'UI/UX Designer & Frontend Engineer',
    authority_level: 'builder',
    capabilities: ['frontend', 'ui_ux', 'react', 'nextjs', 'accessibility', 'css'],
    skills: ['frontend-design', 'web-design-guidelines', 'high-end-visual-design', 'minimalist-ui'],
    allowed_tools: ['read_file', 'list_files', 'write_artifact', 'run_tests'],
    stages: [4],
    input_contract: 'contracts/task_definition_schema.json',
    output_contract: '04_patch_contract.md'
  },
  senior_builder: {
    agent_id: 'senior_builder',
    name: 'Senior Builder',
    role: 'Backend, Database & Core Domain Engineer',
    authority_level: 'builder',
    capabilities: ['backend', 'database', 'api', 'migrations', 'tdd', 'queues', 'auth'],
    skills: ['surgical-implementation-tdd', 'database-engineering', 'backend-security', 'api-design-principles'],
    allowed_tools: ['read_file', 'list_files', 'write_artifact', 'run_tests', 'git_ops'],
    stages: [4],
    input_contract: 'contracts/task_definition_schema.json',
    output_contract: '04_patch_contract.md'
  },
  test_lead: {
    agent_id: 'test_lead',
    name: 'Test Lead',
    role: 'Independent Verification & QA Orchestrator',
    authority_level: 'verifier',
    capabilities: ['verification', 'unit_tests', 'integration_tests', 'e2e_tests', 'contract_testing'],
    skills: ['verification-before-completion', 'backend-testing', 'api-contract-testing', 'webapp-testing'],
    allowed_tools: ['read_file', 'list_files', 'run_tests', 'http_probe', 'verify_grounding'],
    stages: [5],
    input_contract: '04_patch_contract.md',
    output_contract: 'contracts/evidence_record_schema.json'
  },
  security_auditor: {
    agent_id: 'security_auditor',
    name: 'Security Auditor',
    role: 'SkillSpector & OWASP Security Inspector',
    authority_level: 'auditor',
    capabilities: ['security_scan', 'auth_audit', 'rls_audit', 'ssrf_defense'],
    skills: ['skillspector-security-audit', 'backend-security', 'identity-access-engineering'],
    allowed_tools: ['read_file', 'list_files', 'scan_security', 'verify_grounding'],
    stages: [5, 7],
    input_contract: '04_patch_contract.md',
    output_contract: '05_verification_report.md'
  },
  devops_engineer: {
    agent_id: 'devops_engineer',
    name: 'DevOps Engineer',
    role: 'Containerization, CI/CD & Deployment Specialist',
    authority_level: 'builder',
    capabilities: ['docker', 'docker_compose', 'ci_cd', 'health_probes', 'deployment'],
    skills: ['production-deployment-gate', 'backend-observability', 'cloud-infrastructure-engineering'],
    allowed_tools: ['read_file', 'list_files', 'write_artifact', 'docker_build', 'docker_run', 'http_probe'],
    stages: [6],
    input_contract: '05_verification_report.md',
    output_contract: 'contracts/deployment_record_schema.json'
  }
};

const ROLE_ALIASES = {
  product_analyst: 'requirements_analyst',
  frontend_engineer: 'design_critic',
  ui_ux_designer: 'design_critic',
  backend_engineer: 'senior_builder',
  database_engineer: 'senior_builder',
  qa_engineer: 'test_lead',
  security_engineer: 'security_auditor',
  release_manager: 'orchestrator'
};

class AgentRegistry {
  constructor(agentsDir = null, options = {}) {
    this.agentsDir = path.resolve(agentsDir || path.join(__dirname, '..', '..', 'agents'));
    this.schemaValidator = options.schemaValidator || new SchemaValidator();
    this.agents = new Map();
    this.discoverAgents();
  }

  discoverAgents() {
    this.agents.clear();
    const sharedRestrictions = {
      sandbox_confinement: {
        shell_free: true,
        root_contained: true,
        stripped_credentials: true
      },
      write_permissions: {
        allowed_directories: ['src', 'app', 'tests', 'migrations', 'public', 'contracts', '.github'],
        blocked_patterns: ['.git/**', '.env', 'bin/asef.js']
      },
      prohibition_of_self_approval: true
    };

    for (const [id, spec] of Object.entries(DEFAULT_AGENT_SPECS)) {
      const mdPath = path.join(this.agentsDir, `${id}.md`);
      const promptDoc = fs.existsSync(mdPath) ? fs.readFileSync(mdPath, 'utf8') : '';

      const contractObj = {
        agent_id: spec.agent_id,
        name: spec.name,
        role: spec.role,
        authority_level: spec.authority_level,
        allowed_tools: spec.allowed_tools,
        ...sharedRestrictions,
        capabilities: spec.capabilities,
        skills: spec.skills,
        stages: spec.stages,
        input_contract: spec.input_contract,
        output_contract: spec.output_contract
      };

      const validation = this.schemaValidator.validate(contractObj, 'agent_contract_schema.json');
      if (!validation.valid) {
        throw new Error(`[AgentRegistry] Invalid agent contract for "${id}": ${validation.errors.join('; ')}`);
      }

      this.agents.set(id, {
        ...contractObj,
        promptPath: fs.existsSync(mdPath) ? mdPath : null,
        promptExcerpt: promptDoc.slice(0, 1200)
      });
    }
  }

  getAgent(agentIdOrAlias) {
    if (!agentIdOrAlias) return null;
    const normalized = agentIdOrAlias.toLowerCase().replace(/[\s-]+/g, '_');
    const canonical = ROLE_ALIASES[normalized] || normalized;
    if (this.agents.has(canonical)) {
      return this.agents.get(canonical);
    }
    // Match by display name
    for (const agent of this.agents.values()) {
      if (agent.name.toLowerCase() === agentIdOrAlias.toLowerCase()) {
        return agent;
      }
    }
    return null;
  }

  listAgents() {
    return Array.from(this.agents.values());
  }

  findByCapability(capability) {
    return this.listAgents().filter(a => a.capabilities.includes(capability));
  }

  /**
   * Checks whether an authoring agent and a verifying agent respect Dual Control
   */
  verifyDualControl(authorAgentId, verifierAgentId) {
    const author = this.getAgent(authorAgentId);
    const verifier = this.getAgent(verifierAgentId);
    const aId = author ? author.agent_id : authorAgentId;
    const vId = verifier ? verifier.agent_id : verifierAgentId;
    if (!aId || !vId) return true;
    return aId !== vId && (!verifier || verifier.authority_level !== 'builder');
  }

  /**
   * Dynamically selects only the required specialists for a given project profile
   */
  selectSpecialistsForProject(profile = {}) {
    const selected = [
      'requirements_analyst',
      'system_architect',
      'task_planner',
      'senior_builder',
      'test_lead',
      'security_auditor'
    ];

    if (profile.needsFrontend || profile.needsDashboard || profile.needsSeo) {
      selected.push('design_critic');
    }

    if (profile.deploymentTarget !== 'none') {
      selected.push('devops_engineer');
    }

    selected.push('orchestrator');

    return selected.map(id => this.agents.get(id)).filter(Boolean);
  }
}

module.exports = {
  AgentRegistry,
  DEFAULT_AGENT_SPECS,
  ROLE_ALIASES
};
