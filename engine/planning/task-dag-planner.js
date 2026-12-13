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
      if (prereqMatch && !/^none[.* ]*$/i.test(prereqMatch[1].trim())) {
        dependencies = prereqMatch[1]
          .split(',')
          .map(s => s.replace(/[\[\]`*\s]/g, '').trim());
        if (dependencies.some(id => !/^[A-Z0-9_-]+$/.test(id))) {
          throw new Error(`Invalid dependency list for task ${taskId}`);
        }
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
      let verificationCommand = null;
      if (verifyMatch) {
        const rawVerify = verifyMatch[1].trim();
        const backtickMatch = rawVerify.match(/`([^`]+)`/);
        verificationCommand = backtickMatch
          ? backtickMatch[1].trim()
          : rawVerify.replace(/[*]/g, '').trim();
      }

      const agentMatch = body.match(/Assigned Agent:\*{0,2}\s*([^\r\n]+)/i);
      const explicitAgent = agentMatch ? agentMatch[1].replace(/[`*\s]/g, '').trim().toLowerCase() : null;
      const assignedAgent = (explicitAgent && (!this.agentRegistry || this.agentRegistry.verifyDualControl(explicitAgent, 'test_lead')) && /^(senior_builder|design_critic|devops_engineer|requirements_analyst|system_architect|task_planner)$/.test(explicitAgent))
        ? explicitAgent
        : this._routeSpecialist(title, targetFiles, context);

      const parseList = value => value ? value.split(',').map(item => item.replace(/[`*]/g, '').trim()).filter(Boolean) : [];
      const requiredSkills = parseList(body.match(/Required Skills:\*{0,2}[^\S\r\n]*([^\r\n]+)/i)?.[1]);
      const acceptanceIds = parseList(body.match(/Acceptance Cases:\*{0,2}[^\S\r\n]*([^\r\n]+)/i)?.[1]);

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
        verification_command: verificationCommand || undefined,
        required_skills: requiredSkills,
        acceptance_ids: acceptanceIds
      };

      const validation = this.schemaValidator.validate(candidate, 'task_definition_schema.json');
      if (!validation.valid) {
        throw new Error(`Invalid task ${taskId}: ${validation.errors.join('; ')}`);
      }
      tasks.push({
        ...candidate,
        id: candidate.task_id,
        name: candidate.title,
        assignedAgent: candidate.assigned_agent,
        dependsOn: candidate.dependencies,
        targetFiles: candidate.target_files
      });
    }

    return tasks;
  }

  /**
   * Builds an executable multi-specialist DAG from either markdown plan or architecture profile
   */
  buildExecutableDag({ planMarkdown = '', profile = {}, architecture = {}, deploymentTarget = 'staging', productionContract = null } = {}) {
    let tasks = this.parsePlanMarkdown(planMarkdown, { profile, architecture });

    if (tasks.length === 0) {
      tasks = productionContract
        ? this.synthesizeProductionDag(productionContract)
        : this.synthesizeDefaultDag({ profile, architecture, deploymentTarget });
    }

    if (productionContract) this.validateProductionDag(tasks, productionContract);
    return tasks;
  }

  synthesizeProductionDag(contract) {
    const acceptanceIds = contract.cases.map(item => item.id);
    return [
      {
        task_id: 'TASK-001', title: 'Scaffold the qualified Node HTTP service', dependencies: [],
        target_files: ['package.json', 'README.md', 'LICENSE'],
        skills: ['nodejs-backend-engineering'], acceptance_ids: []
      },
      {
        task_id: 'TASK-002', title: 'Implement the operator-approved HTTP contract', dependencies: ['TASK-001'],
        target_files: [...contract.files], skills: ['nodejs-backend-engineering', 'api-design-principles'], acceptance_ids: acceptanceIds
      },
      {
        task_id: 'TASK-003', title: 'Verify the declared HTTP behavior and failure cases', dependencies: ['TASK-002'],
        target_files: ['tests/app.test.js'], skills: ['backend-testing'], acceptance_ids: acceptanceIds
      }
    ].map(task => {
      const candidate = {
        ...task, stage: '04', assigned_agent: 'senior_builder',
        description: task.title,
        required_inputs: ['01_requirements_spec.md', '02_tech_decision_record.md', '03_implementation_plan.md'],
        expected_artifacts: [...task.target_files]
      };
      const validation = this.schemaValidator.validate(candidate, 'task_definition_schema.json');
      if (!validation.valid) throw new Error(`Invalid production task ${task.task_id}: ${validation.errors.join('; ')}`);
      return {
        ...candidate, id: candidate.task_id, name: candidate.title, assignedAgent: candidate.assigned_agent,
        dependsOn: candidate.dependencies, targetFiles: candidate.target_files
      };
    });
  }

  validateProductionDag(tasks, contract) {
    const approvedFiles = new Set(contract.files);
    const approvedCases = new Set(contract.cases.map(item => item.id));
    const coveredCases = new Set();
    for (const task of tasks) {
      for (const file of task.targetFiles || task.target_files || []) {
        const normalized = String(file).replace(/\\/g, '/');
        if (normalized.split('/').some(part => part === '.' || part === '..')) {
          throw new Error(`Production task ${task.id} contains a noncanonical file path: ${file}`);
        }
        const developmentArtifact = /^(?:README(?:\.[\w-]+)?|LICENSE|package\.json|[\w-]+\.md)$/.test(normalized)
          || /^tests\/[\w./-]+$/.test(normalized);
        if (!approvedFiles.has(normalized) && !developmentArtifact) {
          throw new Error(`Production task ${task.id} targets unapproved runtime file: ${file}`);
        }
      }
      for (const id of task.acceptance_ids || []) {
        if (!approvedCases.has(id)) throw new Error(`Production task ${task.id} references unknown acceptance case: ${id}`);
        coveredCases.add(id);
      }
    }
    const missing = [...approvedCases].filter(id => !coveredCases.has(id));
    if (missing.length) throw new Error(`Production plan omits mandatory acceptance cases: ${missing.join(', ')}`);
  }

  /**
   * Dynamically synthesizes a tailored DAG matching exact project needs (skipping UI on API-only apps!)
   */
  synthesizeDefaultDag({ profile = {}, architecture = {}, deploymentTarget = 'staging' } = {}) {
    const stack = (architecture.selectedStack || '').toLowerCase();
    const isGo = /^(?:go|golang)(?:-|$)/.test(stack);
    const isJava = stack.includes('spring') || stack.includes('java');
    const isPython = stack.includes('fastapi') || stack.includes('django');
    const isNode = !isPython && !isGo && !isJava;
    const needsDatabase = !profile.explicitNoDatabase && profile.needsAcid !== false;
    const tasks = [];

    const manifestFiles = isGo
      ? ['go.mod', 'README.md', '.env.example', 'LICENSE']
      : (isJava
        ? ['pom.xml', 'README.md', '.env.example', 'LICENSE']
        : (isPython
          ? ['requirements.txt', 'README.md', '.env.example', 'LICENSE']
          : ['package.json', 'README.md', '.env.example', 'LICENSE']));

    tasks.push({
      task_id: 'TASK-001',
      stage: '04',
      title: 'Scaffold Package Manifest & Configuration',
      description: 'Initialize project manifest, environment schema, and README without placeholder stubs.',
      assigned_agent: 'senior_builder',
      dependencies: [],
      target_files: manifestFiles,
      required_inputs: ['01_requirements_spec.md', '02_tech_decision_record.md'],
      expected_artifacts: [manifestFiles[0], 'README.md'],
      skills: architecture.recommendedSkills || ['database-engineering']
    });

    let lastBackendDep = 'TASK-001';
    if (needsDatabase || profile.needsAsyncQueue || profile.needsWebhookSignatures || profile.aiIntegration) {
      const dbFiles = isGo
        ? [...(needsDatabase ? ['internal/db/store.go', 'migrations/001_init.sql'] : []),
            ...(profile.needsAsyncQueue || profile.needsWebhookSignatures ? ['internal/queue/worker.go'] : []),
            ...(profile.aiIntegration ? ['internal/inference/client.go'] : [])]
        : (isJava
          ? [...(needsDatabase ? ['src/main/java/com/app/db/Store.java', 'src/main/resources/schema.sql'] : []),
              ...(profile.needsAsyncQueue || profile.needsWebhookSignatures ? ['src/main/java/com/app/queue/Worker.java'] : []),
              ...(profile.aiIntegration ? ['src/main/java/com/app/inference/Client.java'] : [])]
          : (isNode
            ? [
                ...(needsDatabase ? ['src/db/store.js', 'src/db/schema.sql'] : []),
                ...(profile.needsAsyncQueue || profile.needsWebhookSignatures ? ['src/queue.js'] : []),
                ...(profile.aiIntegration ? ['src/inference.js'] : [])
              ]
            : [
                ...(needsDatabase ? ['app/core/database.py', 'app/models/entities.py'] : []),
                ...(profile.needsAsyncQueue || profile.needsWebhookSignatures ? ['app/core/queue.py'] : []),
                ...(profile.aiIntegration ? ['app/core/inference.py'] : [])
              ]));
      tasks.push({
        task_id: 'TASK-002',
        stage: '04',
        title: needsDatabase ? 'Database Schema, Migrations & Tenant Context' : 'Required Stateless Supporting Services',
        description: needsDatabase ? 'Implement relational schema, tenant isolation boundaries, and persistence store.' : 'Implement only requested supporting capabilities without adding persistent storage.',
        assigned_agent: 'senior_builder',
        dependencies: ['TASK-001'],
        target_files: dbFiles,
        required_inputs: ['02_tech_decision_record.md'],
        expected_artifacts: [dbFiles[0]],
        skills: needsDatabase ? ['database-engineering', 'database-migrations', 'multi-tenant-saas-engineering'] : ['api-design-principles']
      });
      lastBackendDep = 'TASK-002';
    }

    const coreTaskId = needsDatabase || profile.needsAsyncQueue || profile.needsWebhookSignatures || profile.aiIntegration ? 'TASK-003' : 'TASK-002';
    const coreFiles = isGo
      ? ['internal/auth/auth.go', 'cmd/server/main.go']
      : (isJava
        ? ['src/main/java/com/app/security/SecurityConfig.java', 'src/main/java/com/app/Application.java']
        : (isNode ? ['src/auth.js', 'server.js'] : ['app/core/security.py', 'app/main.py']));
    tasks.push({
      task_id: coreTaskId,
      stage: '04',
      title: 'Domain Logic, Auth Security & API Routes',
      description: 'Implement authenticated domain endpoints, health/readiness probes (/healthz, /readyz), and security guards.',
      assigned_agent: 'senior_builder',
      dependencies: [lastBackendDep],
      target_files: coreFiles,
      required_inputs: ['01_requirements_spec.md', '02_tech_decision_record.md'],
      expected_artifacts: coreFiles,
      skills: ['backend-security', 'api-design-principles', 'surgical-implementation-tdd']
    });

    const integrationDeps = [coreTaskId];

    // Only activate Frontend / UI task if requirements actually call for a UI/dashboard!
    if (profile.needsFrontend || profile.needsDashboard || profile.needsSeo) {
      const uiTaskId = `TASK-00${tasks.length + 1}`;
      tasks.push({
        task_id: uiTaskId,
        stage: '04',
        title: 'User Interface & Analytics Dashboard',
        description: 'Build responsive web dashboard interacting with the authenticated backend APIs.',
        assigned_agent: 'design_critic',
        dependencies: [coreTaskId],
        target_files: ['public/index.html'],
        required_inputs: ['01_requirements_spec.md', coreFiles[coreFiles.length - 1]],
        expected_artifacts: ['public/index.html'],
        skills: ['frontend-design', 'web-design-guidelines', 'minimalist-ui']
      });
      integrationDeps.push(uiTaskId);
    }

    const testTaskId = `TASK-00${tasks.length + 1}`;
    tasks.push({
      task_id: testTaskId,
      stage: '04',
      title: 'Automated Unit & Integration Test Suite',
      description: 'Implement comprehensive automated tests verifying business logic, tenant isolation, security, and error paths.',
      assigned_agent: 'senior_builder',
      dependencies: integrationDeps,
      target_files: isGo ? ['internal/app/app_test.go'] : (isJava ? ['src/test/java/com/app/ApplicationTest.java'] : (isNode ? ['tests/app.test.js'] : ['tests/test_api.py'])),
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
