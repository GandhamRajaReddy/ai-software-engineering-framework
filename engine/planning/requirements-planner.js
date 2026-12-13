/**
 * Requirements Planner & Domain Feature Analyzer
 * Infers structured functional profiles and non-functional requirements bounds
 * directly from natural-language problem statements (replacing hardcoded defaults).
 * Production authority comes only from the complete operator capability contract;
 * natural-language observations can veto it, never approve unknown requirements.
 */

const {
  productionProfileBlockers, extractRequestedCapabilities, assertProductionCapabilities
} = require('./production-capability-admission');

class RequirementsPlanner {
  /**
   * Reject capabilities outside the currently qualified service profile before
   * generation. Negated capability lists are removed, not interpreted as needs.
   * This is a conservative admission check, not a replacement for acceptance.
   */
  static productionProfileBlockers(problemStatement = '', requirements = []) {
    return productionProfileBlockers(problemStatement, requirements);
  }

  static extractProductionCapabilities(problemStatement = '', requirements = []) {
    return extractRequestedCapabilities(problemStatement, requirements);
  }

  static admitProductionCapabilities(problemStatement, contract) {
    return assertProductionCapabilities({ contract, problemStatement,
      plannerFindings: RequirementsPlanner.extractProductionCapabilities(problemStatement, contract?.requirements || []) });
  }

  /**
   * Extracts non-negotiable hard constraints across the entire problem statement (even late lines)
   */
  static extractHardConstraints(problemStatement = '', proposedStack = null, capabilityAdmission = null) {
    const raw = String(problemStatement || '');
    const text = raw.toLowerCase();
    const explicitNoDatabase = /\b(no database|without (?:a |any )?database|static site|static website|static html|no persistence|in-memory only)\b/i.test(text);

    const matchedLanguage = text.match(/\b(?:must use|built in|written in|using|build (?:an? )?)\s*(golang|go|java|spring(?:boot)?|rust|actix|axum|python|fastapi|django|node(?:\.js|js)?|typescript|express|next\.js)\b(?!-)/i)?.[1];
    const languages = {
      golang: 'go', go: 'go', java: 'java', spring: 'java', springboot: 'java',
      rust: 'rust', actix: 'rust', axum: 'rust', python: 'python', fastapi: 'python',
      django: 'python', node: 'node', 'node.js': 'node', nodejs: 'node',
      typescript: 'node', express: 'node', 'next.js': 'node'
    };
    const proposalLanguage = /^(go|springboot|rust|fastapi|django|mern|modern-ts)(?:-|$)/.exec(proposedStack || '')?.[1];
    const languageConstraint = languages[matchedLanguage] ||
      ({ mern: 'node', 'modern-ts': 'node', ...languages })[proposalLanguage] || null;

    const explicitNoRedis = /\b(?:no|without|avoid|prohibit|forbid|disallow|do not use|must not use)\s+(?:using\s+)?redis\b/i.test(text);
    const regionMatches = raw.match(/\b(?:data[\s_-]?region|region|residency|eu-central-1|eu-west-1|us-east-1|us-west-2|ap-south-1)\s*[:=]?\s*[A-Za-z0-9_-]+/gi) || [];
    const dataRegion = regionMatches.length > 0 ? regionMatches.map(s => s.trim()) : [];

    const mandatoryLines = raw
      .split(/[\r\n]+|(?<=[.!?])\s+/)
      .map(l => l.trim())
      .filter(l => l && /\b(must|required|mandatory|strict|prohibit|never|forbid|avoid|disallow|no database|without database|no redis|data region|residency|compliance|gdpr|hipaa|pci)\b/i.test(l));

    const constraints = {
      languageConstraint,
      explicitNoDatabase,
      explicitNoRedis,
      dataRegion,
      mandatoryLines
    };
    if (capabilityAdmission) {
      constraints.capabilityAdmissionState = capabilityAdmission.state;
      constraints.capabilityDeclarationDigest = capabilityAdmission.declarationDigest;
      constraints.productionProfileDigest = capabilityAdmission.profileDigest;
      constraints.capabilitySchemaDigest = capabilityAdmission.schemaDigest;
      constraints.requiredCapabilities = Object.entries(capabilityAdmission.capabilities)
        .filter(([, capability]) => capability.requested === 'required').map(([id]) => id);
      constraints.prohibitedCapabilities = Object.entries(capabilityAdmission.capabilities)
        .filter(([, capability]) => capability.requested === 'not-required').map(([id]) => id);
      if (capabilityAdmission.admitted) {
        if (constraints.languageConstraint && constraints.languageConstraint !== 'node') {
          throw new Error(`Production capability admission unsupported: required runtime ${constraints.languageConstraint} conflicts with node-http-single-host-v1.`);
        }
        constraints.explicitNoDatabase = capabilityAdmission.capabilities.database.requested === 'not-required';
        constraints.explicitNoRedis = constraints.explicitNoDatabase;
        constraints.languageConstraint = 'node';
      }
    }
    return constraints;
  }

  /**
   * Analyzes a natural-language problem statement into architectural constraints
   */
  static analyzeProblemProfile(problemStatement = '', proposedStack = null, options = {}) {
    const text = (problemStatement || '').toLowerCase();
    const productionCapabilityAdmission = options.productionContract
      ? RequirementsPlanner.admitProductionCapabilities(problemStatement, options.productionContract) : null;
    const hardConstraints = RequirementsPlanner.extractHardConstraints(problemStatement, proposedStack, productionCapabilityAdmission);

    const needsAcid = !hardConstraints.explicitNoDatabase && /\b(postgres|postgresql|sql|acid|transaction|payment|billing|ledger|multi-tenant|tenant|webhook|delivery|shortener|saas|rbac|audit|inventory|order|user|database|db|persist)\b/i.test(text);
    const needsFrontend = /\b(ui|frontend|dashboard|portal|web app|landing|admin|react|next\.js|nextjs|spa|ssr|console|analytics ui|page|static site|html)\b/i.test(text);
    const needsDashboard = /\b(dashboard|analytics|admin|ui|console|portal)\b/i.test(text);
    const needsSeo = /\b(seo|ssr|marketing|landing|blog|ecommerce|e-commerce|public website|storefront|static site|static website)\b/i.test(text);
    const needsAsyncQueue = /\b(queue|async|asynchronous|webhook|worker|celery|bull|retry|backoff|job|background|dispatch|stream)\b/i.test(text) ||
      (!hardConstraints.explicitNoRedis && /\bredis\b/i.test(text));
    const needsWebhookSignatures = /\b(webhook|hmac|signature|signed delivery)\b/i.test(text);
    const needsMultiTenant = /\b(multi-tenant|multitenant|tenant|saas|organization|workspace)\b/i.test(text);
    const needsAuth = /\b(auth|authentication|jwt|oauth|oidc|rbac|login|api key|tenant)\b/i.test(text);
    const aiIntegration = /\b(ai|llm|ml|inference|embedding|rag|vector|pgvector|openai|gemini|anthropic|model)\b/i.test(text);
    const isHighThroughput = /\b(high throughput|million|low latency|microservice|grpc|concurrency|realtime|real-time)\b/i.test(text);

    const profile = {
      ...(productionCapabilityAdmission ? { productionCapabilityAdmission } : {}),
      needsAcid,
      explicitNoDatabase: hardConstraints.explicitNoDatabase,
      hardConstraints,
      needsFrontend,
      needsDashboard,
      needsSeo,
      needsStrictTypes: true,
      needsAsyncQueue,
      needsWebhookSignatures,
      needsMultiTenant,
      needsAuth,
      aiIntegration,
      hasComplexRelations: needsAcid || needsMultiTenant,
      expectedRps: isHighThroughput ? 10000 : 1000
    };
    if (productionCapabilityAdmission) {
      // Admission validated every explicit state; these are operator exclusions,
      // not inferences that an unmentioned feature is absent. Generic keyword
      // heuristics must never add capabilities forbidden by the reviewed plan.
      const required = id => productionCapabilityAdmission.capabilities[id].requested === 'required';
      profile.needsAcid = required('database') || required('durable-storage');
      profile.needsFrontend = required('static-assets');
      profile.needsAsyncQueue = required('background-work');
      profile.needsAuth = required('credential-authentication');
      profile.needsWebhookSignatures = required('outbound-network') && required('runtime-secrets');
      profile.needsMultiTenant = needsMultiTenant && (profile.needsAuth || required('cross-request-state'));
      profile.aiIntegration = aiIntegration && required('outbound-network');
      profile.hasComplexRelations = profile.needsAcid || profile.needsMultiTenant;
    }
    return profile;
  }

  /**
   * Generates deterministic baseline requirements specification content when needed
   */
  static synthesizeBaselineSpec(projectName, problemStatement, profile) {
    const reqs = [];
    reqs.push({
      id: 'REQ-001',
      title: 'Core Domain Workflow Execution',
      desc: `Implement the primary functional capabilities described in: "${problemStatement.slice(0, 180)}".`,
      given: 'An authorized caller sends a valid domain request',
      when: 'The core API endpoint processes the payload',
      then: profile.explicitNoDatabase || !profile.needsAcid
        ? 'It returns the required response without introducing persistent storage'
        : 'It persists state reliably and returns the expected JSON response with HTTP 2xx'
    });

    if (profile.needsAuth || profile.needsMultiTenant) {
      reqs.push({
        id: 'REQ-002',
        title: 'Authentication & Multi-Tenant Isolation',
        desc: 'Enforce cryptographic bearer authentication and strict server-side tenant boundary isolation.',
        given: 'Tenant A creates a scoped resource',
        when: 'Tenant B requests or attempts to spoof Tenant A resources via headers',
        then: 'Access is denied with HTTP 401/403/404 and zero cross-tenant data leakage occurs'
      });
    }

    if (profile.needsAsyncQueue || profile.needsWebhookSignatures) {
      reqs.push({
        id: `REQ-${String(reqs.length + 1).padStart(3, '0')}`,
        title: 'Asynchronous Delivery Queue & Exponential Retry',
        desc: 'Dispatch asynchronous webhook deliveries signed with HMAC-SHA256 headers and exponential backoff retries.',
        given: 'An outbound webhook event is scheduled for a registered subscriber',
        when: 'The delivery worker transmits the payload',
        then: 'Payload is signed with HMAC-SHA256, failures schedule exponential backoff retries, and telemetry logs record attempt status'
      });
    }

    reqs.push({
      id: `REQ-${String(reqs.length + 1).padStart(3, '0')}`,
      title: 'Production Health Probes & Container Readiness',
      desc: profile.explicitNoDatabase || !profile.needsAcid
        ? 'Expose live `/healthz` and service-readiness `/readyz` probes with non-root containerized packaging.'
        : 'Expose live `/healthz` and DB-verified `/readyz` probes with non-root containerized packaging.',
      given: 'The service container starts in staging',
      when: 'An orchestrator polls `/healthz` and `/readyz`',
      then: 'Health checks respond HTTP 200 when ready and HTTP 503 if dependencies fail'
    });

    let md = `# Requirements Specification: ${projectName}\n\n`;
    md += `> **Status:** APPROVED\n> **Generated From:** \`00_problem_statement.md\`\n\n`;
    md += `## 1. Functional Requirements & Gherkin Acceptance Criteria\n\n`;

    for (const r of reqs) {
      md += `### [${r.id}] ${r.title}\n`;
      md += `- **Description:** ${r.desc}\n`;
      md += `- **Acceptance Criteria (AC-${r.id.split('-')[1]}):**\n`;
      md += `  - **Given** ${r.given}\n`;
      md += `  - **When** ${r.when}\n`;
      md += `  - **Then** ${r.then}\n\n`;
    }

    return md;
  }
}

module.exports = {
  RequirementsPlanner
};
