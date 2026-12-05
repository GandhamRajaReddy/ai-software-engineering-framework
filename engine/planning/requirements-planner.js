/**
 * Requirements Planner & Domain Feature Analyzer
 * Infers structured functional profiles and non-functional requirements bounds
 * directly from natural-language problem statements (replacing hardcoded defaults).
 */

class RequirementsPlanner {
  /**
   * Analyzes a natural-language problem statement into architectural constraints
   */
  static analyzeProblemProfile(problemStatement = '') {
    const text = (problemStatement || '').toLowerCase();

    const needsAcid = /\b(postgres|postgresql|sql|acid|transaction|payment|billing|ledger|multi-tenant|tenant|webhook|delivery|shortener|saas|rbac|audit|inventory|order|user)\b/i.test(text) || text.length > 0;
    const needsFrontend = /\b(ui|frontend|dashboard|portal|web app|landing|admin|react|next\.js|nextjs|spa|ssr|console|analytics ui|page)\b/i.test(text);
    const needsDashboard = /\b(dashboard|analytics|admin|ui|console|portal)\b/i.test(text);
    const needsSeo = /\b(seo|ssr|marketing|landing|blog|ecommerce|e-commerce|public website|storefront)\b/i.test(text);
    const needsAsyncQueue = /\b(queue|async|asynchronous|webhook|worker|celery|bull|redis|retry|backoff|job|background|dispatch|stream)\b/i.test(text);
    const needsWebhookSignatures = /\b(webhook|hmac|signature|signed delivery)\b/i.test(text);
    const needsMultiTenant = /\b(multi-tenant|multitenant|tenant|saas|organization|workspace)\b/i.test(text);
    const needsAuth = /\b(auth|authentication|jwt|oauth|oidc|rbac|login|api key|tenant)\b/i.test(text);
    const aiIntegration = /\b(ai|llm|ml|inference|embedding|rag|vector|pgvector|openai|gemini|anthropic|model)\b/i.test(text);
    const isHighThroughput = /\b(high throughput|million|low latency|microservice|grpc|concurrency|realtime|real-time)\b/i.test(text);

    return {
      needsAcid,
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
      then: 'It persists state reliably and returns the expected JSON response with HTTP 2xx'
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
        id: 'REQ-003',
        title: 'Asynchronous Delivery Queue & Exponential Retry',
        desc: 'Dispatch asynchronous webhook deliveries signed with HMAC-SHA256 headers and exponential backoff retries.',
        given: 'An outbound webhook event is scheduled for a registered subscriber',
        when: 'The delivery worker transmits the payload',
        then: 'Payload is signed with HMAC-SHA256, failures schedule exponential backoff retries, and telemetry logs record attempt status'
      });
    }

    reqs.push({
      id: `REQ-00${reqs.length + 1}`,
      title: 'Production Health Probes & Container Readiness',
      desc: 'Expose live `/healthz` and DB-verified `/readyz` probes with non-root containerized packaging.',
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
