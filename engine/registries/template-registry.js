/**
 * Template & Architecture Blueprint Registry
 * Resolves contract templates cleanly from ASEF root regardless of projectDir,
 * and supplies structured project blueprints tailored to detected architecture profiles.
 */

const fs = require('fs');
const path = require('path');

const PROJECT_BLUEPRINTS = {
  'node-http-single-host-v1': {
    id: 'node-http-single-host-v1',
    name: 'Stateless Node HTTP Service on a Single Docker Host',
    stack: 'nodejs-builtins',
    directories: ['src', 'public', 'tests'],
    requiredFiles: ['server.js', 'package.json', 'README.md', 'tests'],
    healthEndpoints: ['/healthz', '/readyz'],
    suitableFor: ['stateless', 'http', 'single-host'],
    runtimePolicy: 'Built-in Node modules, operator-approved runtime files, no durable application state or runtime secrets.'
  },
  'rest-api-postgres': {
    id: 'rest-api-postgres',
    name: 'Production REST API + PostgreSQL Blueprint',
    stack: 'fastapi-postgres',
    directories: ['app', 'app/core', 'app/models', 'app/api', 'migrations', 'tests'],
    requiredFiles: ['README.md', 'LICENSE', 'Dockerfile', 'tests'],
    healthEndpoints: ['/healthz', '/readyz'],
    suitableFor: ['api', 'backend', 'microservice', 'multi-tenant']
  },
  'distributed-webhook-service': {
    id: 'distributed-webhook-service',
    name: 'Distributed Event / Webhook Dispatch Service Blueprint',
    stack: 'nodejs-postgres',
    directories: ['src', 'src/api', 'src/queue', 'src/workers', 'src/security', 'src/db', 'tests', 'public'],
    requiredFiles: ['package.json', 'README.md', 'LICENSE', 'Dockerfile', 'docker-compose.yml'],
    healthEndpoints: ['/healthz', '/readyz', '/metrics'],
    suitableFor: ['webhook', 'queue', 'async', 'hmac', 'retries', 'worker']
  },
  'saas-fullstack': {
    id: 'saas-fullstack',
    name: 'Multi-Tenant Full-Stack SaaS Blueprint',
    stack: 'modern-ts-fullstack',
    directories: ['src', 'src/server', 'src/auth', 'src/db', 'public', 'tests'],
    requiredFiles: ['package.json', 'README.md', 'LICENSE', 'Dockerfile'],
    healthEndpoints: ['/api/healthz', '/api/readyz'],
    suitableFor: ['saas', 'dashboard', 'web', 'frontend', 'crud']
  },
  'ai-application': {
    id: 'ai-application',
    name: 'AI-Enabled Inference & Job Service Blueprint',
    stack: 'fastapi-postgres',
    directories: ['app', 'app/inference', 'app/jobs', 'app/storage', 'frontend', 'tests'],
    requiredFiles: ['README.md', 'LICENSE', 'Dockerfile', 'requirements.txt'],
    healthEndpoints: ['/healthz', '/readyz'],
    suitableFor: ['ai', 'llm', 'ml', 'inference', 'rag']
  }
};

class TemplateRegistry {
  constructor(frameworkRoot = null) {
    this.frameworkRoot = path.resolve(frameworkRoot || path.join(__dirname, '..', '..'));
    this.contractsDir = path.join(this.frameworkRoot, 'contracts');
  }

  /**
   * Resolves a contract template from ASEF framework root safely
   */
  getContractTemplate(relativePath) {
    const cleanRel = relativePath.replace(/^contracts[/\\]/, '');
    const candidates = [
      path.join(this.frameworkRoot, relativePath),
      path.join(this.contractsDir, cleanRel)
    ];

    for (const candidate of candidates) {
      if (fs.existsSync(candidate)) {
        return {
          path: candidate,
          content: fs.readFileSync(candidate, 'utf8')
        };
      }
    }
    return null;
  }

  listContractTemplates() {
    if (!fs.existsSync(this.contractsDir)) return [];
    return fs.readdirSync(this.contractsDir)
      .filter(f => f.endsWith('_template.md'))
      .map(f => ({
        name: f,
        path: path.join(this.contractsDir, f)
      }));
  }

  getBlueprint(id) {
    return PROJECT_BLUEPRINTS[id] || null;
  }

  selectBlueprintForProfile(profile = {}, options = {}) {
    if (options.productionProfile === 'node-http-single-host-v1') {
      return PROJECT_BLUEPRINTS['node-http-single-host-v1'];
    }
    if (profile.needsAsyncQueue || profile.needsWebhookSignatures) {
      return PROJECT_BLUEPRINTS['distributed-webhook-service'];
    }
    if (profile.aiIntegration) {
      return PROJECT_BLUEPRINTS['ai-application'];
    }
    if (profile.needsFrontend || profile.needsDashboard) {
      return PROJECT_BLUEPRINTS['saas-fullstack'];
    }
    return PROJECT_BLUEPRINTS['rest-api-postgres'];
  }
}

module.exports = {
  TemplateRegistry,
  PROJECT_BLUEPRINTS
};
