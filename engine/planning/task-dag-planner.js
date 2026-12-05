/**
 * Executable Task DAG Planner
 * Parses markdown implementation plans (03_implementation_plan.md) into structured,
 * schema-validated Task DAGs, OR synthesizes dynamic domain-aware task graphs
 * assigning specialist agents, file ownership, skills, and verification commands.
 */

const { SchemaValidator } = require('../../cli/schema-validator');

class TaskDagPlanner {
  constructor(options = {}) {
    this.schemaValidator = options.schemaValidator || new SchemaValidator();
    this.agentRegistry = options.agentRegistry || null;
  }

  /**
   * Parses `- [ ] **[TASK-001] Title**` blocks from 03_implementation_plan.md
   */
  parsePlanMarkdown(planContent = '', context = {}) {
    if (!planContent || typeof planContent !== 'string') return [];

    const tasks = [];
    const taskRegex = /-\s+\[[ xX]?\]\s+\*\*\[([A-Z0-9_-]+)\]\s+([^*]+)\*\*([\s\S]*?)(?=(?:\r?\n-\s+\[[ xX]?\]\s+\*\*\[|\r?\n## |\r?\n---|$))/g;

    for (const match of planContent.matchAll(taskRegex)) {
      const taskId = match[1].trim();
      const title = match[2].trim();
      const body = match[3] || '';

      const prereqMatch = body.match(/Prerequisites:\*{0,2}\s*([^\r\n]+)/i);
      let dependencies = [];
      if (prereqMatch && !/none/i.test(prereqMatch[1])) {
        dependencies = prereqMatch[1]
          .split(',')
          .map(s => s.replace(/[\[\]`*\s]/g, '').trim())
          .filter(s => /^[A-Z0-9_-]+$/.test(s));
      }

      const filesMatch = body.match(/Files:\*{0,2}\s*([^\r\n]+)/i);
      let targetFiles = [];
      if (filesMatch) {
        targetFiles = filesMatch[1]
          .split(',')
          .map(s => s.replace(/[`*]/g, '').trim())
          .filter(Boolean);
      }

      const verifyMatch = body.match(/Verification:\*{0,2}\s*([^\r\n]+)/i);
      const verificationCommand = verifyMatch
        ? verifyMatch[1].replace(/[`*]/g, '').replace(/\([^)]*\)/g, '').trim()
        : null;

      const agentMatch = body.match(/Assigned Agent:\*{0,2}\s*([^\r\n]+)/i);
      const explicitAgent = agentMatch ? agentMatch[1].replace(/[`*\s]/g, '').trim().toLowerCase() : null;
      const assignedAgent = (explicitAgent && (!this.agentRegistry || this.agentRegistry.verifyDualControl(explicitAgent, 'test_lead')) && /^(senior_builder|design_critic|devops_engineer|requirements_analyst|system_architect|task_planner)$/.test(explicitAgent))
        ? explicitAgent
        : this._routeSpecialist(title, targetFiles, context);

      const candidate = {
        task_id: taskId,
        stage: '04',
        title,
        description: `${title}${targetFiles.length ? ` (Files: ${targetFiles.join(', ')})` : ''}`,
        assigned_agent: assignedAgent,
        dependencies,
        target_files: targetFiles,
        required_inputs: ['01_requirements_spec.md', '02_tech_decision_record.md', '03_implementation_plan.md'],
        expected_artifacts: targetFiles.length > 0 ? targetFiles : ['04_patch_contract.md'],
        skills: this._selectSkillsForTask(assignedAgent, title, context),
        verification_command: verificationCommand || undefined
      };

      const validation = this.schemaValidator.validate(candidate, 'task_definition_schema.json');
      if (validation.valid) {
        tasks.push({
          ...candidate,
          id: candidate.task_id,
          name: candidate.title,
          assignedAgent: candidate.assigned_agent,
          dependsOn: candidate.dependencies,
          targetFiles: candidate.target_files
        });
      }
    }

    // Filter out any dependencies referencing non-existent tasks
    const validIds = new Set(tasks.map(t => t.id));
    for (const t of tasks) {
      t.dependsOn = t.dependsOn.filter(dep => validIds.has(dep) && dep !== t.id);
      t.dependencies = [...t.dependsOn];
    }

    return tasks;
  }

  /**
   * Builds an executable multi-specialist DAG from either markdown plan or architecture profile
   */
  buildExecutableDag({ planMarkdown = '', profile = {}, architecture = {}, deploymentTarget = 'staging' } = {}) {
    let tasks = this.parsePlanMarkdown(planMarkdown, { profile, architecture });

    if (tasks.length === 0) {
      tasks = this.synthesizeDefaultDag({ profile, architecture, deploymentTarget });
    }

    return tasks;
  }

  /**
   * Dynamically synthesizes a tailored DAG matching exact project needs (skipping UI on API-only apps!)
   */
  synthesizeDefaultDag({ profile = {}, architecture = {}, deploymentTarget = 'staging' } = {}) {
    const isPython = (architecture.selectedStack || '').includes('fastapi') || (architecture.selectedStack || '').includes('django');
    const isNode = !isPython && !(architecture.selectedStack || '').includes('go');
    const tasks = [];

    tasks.push({
      task_id: 'TASK-001',
      stage: '04',
      title: 'Scaffold Package Manifest & Configuration',
      description: 'Initialize project manifest, environment schema, and README without placeholder stubs.',
      assigned_agent: 'senior_builder',
      dependencies: [],
      target_files: isNode ? ['package.json', 'README.md', '.env.example', 'LICENSE'] : ['requirements.txt', 'README.md', '.env.example', 'LICENSE'],
      required_inputs: ['01_requirements_spec.md', '02_tech_decision_record.md'],
      expected_artifacts: isNode ? ['package.json', 'README.md'] : ['requirements.txt', 'README.md'],
      skills: architecture.recommendedSkills || ['database-engineering']
    });

    tasks.push({
      task_id: 'TASK-002',
      stage: '04',
      title: 'Database Schema, Migrations & Tenant Context',
      description: 'Implement relational schema, tenant isolation boundaries, and persistence store.',
      assigned_agent: 'senior_builder',
      dependencies: ['TASK-001'],
      target_files: isNode
        ? [
            'src/db/store.js',
            'src/db/schema.sql',
            ...(profile.needsAsyncQueue || profile.needsWebhookSignatures || profile.aiIntegration ? ['src/queue.js'] : []),
            ...(profile.aiIntegration ? ['src/inference.js'] : [])
          ]
        : [
            'app/core/database.py',
            'app/models/entities.py',
            ...(profile.aiIntegration ? ['app/core/inference.py'] : [])
          ],
      required_inputs: ['02_tech_decision_record.md'],
      expected_artifacts: isNode ? ['src/db/store.js'] : ['app/core/database.py'],
      skills: ['database-engineering', 'database-migrations', 'multi-tenant-saas-engineering']
    });

    tasks.push({
      task_id: 'TASK-003',
      stage: '04',
      title: 'Domain Logic, Auth Security & API Routes',
      description: 'Implement authenticated domain endpoints, health/readiness probes (/healthz, /readyz), and security guards.',
      assigned_agent: 'senior_builder',
      dependencies: ['TASK-002'],
      target_files: isNode ? ['src/auth.js', 'server.js'] : ['app/core/security.py', 'app/main.py'],
      required_inputs: ['01_requirements_spec.md', '02_tech_decision_record.md'],
      expected_artifacts: isNode ? ['src/auth.js', 'server.js'] : ['app/core/security.py', 'app/main.py'],
      skills: ['backend-security', 'api-design-principles', 'surgical-implementation-tdd']
    });

    const integrationDeps = ['TASK-003'];

    // Only activate Frontend / UI task if requirements actually call for a UI/dashboard!
    if (profile.needsFrontend || profile.needsDashboard || profile.needsSeo) {
      tasks.push({
        task_id: 'TASK-004',
        stage: '04',
        title: 'User Interface & Analytics Dashboard',
        description: 'Build responsive web dashboard interacting with the authenticated backend APIs.',
        assigned_agent: 'design_critic',
        dependencies: ['TASK-003'],
        target_files: ['public/index.html'],
        required_inputs: ['01_requirements_spec.md', 'server.js'],
        expected_artifacts: ['public/index.html'],
        skills: ['frontend-design', 'web-design-guidelines', 'minimalist-ui']
      });
      integrationDeps.push('TASK-004');
    }

    const testTaskId = `TASK-00${tasks.length + 1}`;
    tasks.push({
      task_id: testTaskId,
      stage: '04',
      title: 'Automated Unit & Integration Test Suite',
      description: 'Implement comprehensive automated tests verifying business logic, tenant isolation, security, and error paths.',
      assigned_agent: 'senior_builder',
      dependencies: integrationDeps,
      target_files: isNode ? ['tests/app.test.js'] : ['tests/test_api.py'],
      required_inputs: ['01_requirements_spec.md'],
      expected_artifacts: isNode ? ['tests/app.test.js'] : ['tests/test_api.py'],
      skills: ['backend-testing', 'surgical-implementation-tdd']
    });

    return tasks.map(t => {
      const validation = this.schemaValidator.validate(t, 'task_definition_schema.json');
      if (!validation.valid) {
        throw new Error(`[TaskDagPlanner] Invalid synthesized task ${t.task_id}: ${validation.errors.join('; ')}`);
      }
      return {
        ...t,
        id: t.task_id,
        name: t.title,
        assignedAgent: t.assigned_agent,
        dependsOn: t.dependencies,
        targetFiles: t.target_files
      };
    });
  }

  _routeSpecialist(title = '', targetFiles = [], context = {}) {
    const combined = `${title} ${targetFiles.join(' ')}`.toLowerCase();
    if (/\b(ui|frontend|html|css|tsx|jsx|react|dashboard|design)\b/.test(combined)) {
      return 'design_critic';
    }
    if (/\b(docker|compose|ci\.yml|workflow|deploy|kubernetes|k8s)\b/.test(combined)) {
      return 'devops_engineer';
    }
    if (context.stage === '05') {
      if (/\b(security|skillspector|threat|audit)\b/.test(combined)) {
        return 'security_auditor';
      }
      return 'test_lead';
    }
    return 'senior_builder';
  }

  _selectSkillsForTask(assignedAgent, title, context = {}) {
    const base = new Set(context.architecture && context.architecture.recommendedSkills ? context.architecture.recommendedSkills : []);
    if (assignedAgent === 'design_critic') {
      base.add('frontend-design');
      base.add('web-design-guidelines');
    } else if (assignedAgent === 'devops_engineer') {
      base.add('production-deployment-gate');
    } else if (assignedAgent === 'test_lead') {
      base.add('backend-testing');
      base.add('verification-before-completion');
    } else {
      base.add('surgical-implementation-tdd');
    }
    return Array.from(base);
  }
}

module.exports = {
  TaskDagPlanner
};
