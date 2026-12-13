/**
 * Requirements Planner & Domain Feature Analyzer
 * Infers structured functional profiles and non-functional requirements bounds
 * directly from natural-language problem statements (replacing hardcoded defaults).
 */

class RequirementsPlanner {
  /**
   * Reject capabilities outside the currently qualified service profile before
   * generation. Negated capability lists are removed, not interpreted as needs.
   * This is a conservative admission check, not a replacement for acceptance.
   */
  static productionProfileBlockers(problemStatement = '', requirements = []) {
    const text = [problemStatement, ...requirements.map(item => item.description || '')].join('\n');
    const capability = '(?:database(?:s)?|postgres(?:ql)?|sqlite|mysql|mongodb|redis|queues?|workers?|secrets?|credentials?|api keys?|outbound requests?|external apis?|persistence|persistent storage|durable storage)';
    const negation = new RegExp('\\b(?:no|without|avoid|prohibit|forbid|disallow|do not use|must not use)\\s+(?:(?:a|an|any|using|runtime|external)\\s+)*' + capability + '(?:\\s*(?:,|or|and)\\s*' + capability + ')*\\b', 'gi');
    const affirmative = text.replace(negation, '');
    const blockers = [];
    if (/\b(databases?|postgres(?:ql)?|sqlite|mysql|mongodb|redis|persistent storage|durable storage|persist(?:ed|ence|ing)?|stateful)\b/i.test(affirmative)) blockers.push('database or durable application state');
    if (/\b(queues?|workers?|background jobs?|scheduled jobs?|cron|webhook dispatch|retry queues?)\b/i.test(affirmative)) blockers.push('background or queued work');
    if (/\b(secrets?|credentials?|api keys?|oauth|oidc|jwt|passwords?|secret injection)\b/i.test(affirmative)) blockers.push('runtime secrets or credential-backed authentication');
    if (/\b(openai|anthropic|gemini|outbound requests?|external apis?|external services?|inference|llm integration)\b/i.test(affirmative)) blockers.push('outbound service integration');
    return blockers;
  }

  /**
   * Extracts non-negotiable hard constraints across the entire problem statement (even late lines)
   */
  static extractHardConstraints(problemStatement = '', proposedStack = null) {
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

    return {
      languageConstraint,
      explicitNoDatabase,
      explicitNoRedis,
      dataRegion,
      mandatoryLines
    };
  }

  /**
   * Analyzes a natural-language problem statement into architectural constraints
   */
  static analyzeProblemProfile(problemStatement = '', proposedStack = null) {
    const text = (problemStatement || '').toLowerCase();
    const hardConstraints = RequirementsPlanner.extractHardConstraints(problemStatement, proposedStack);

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

    return {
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
