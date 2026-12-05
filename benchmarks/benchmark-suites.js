/**
 * Clean-Room Benchmark Suites Specification
 * Defines isolated natural-language problem statements covering:
 * - Benchmark A: Standard Multi-Tenant SaaS (Task Management)
 * - Benchmark B: Distributed Backend (Multi-Tenant Webhook Dispatch SaaS)
 * - Benchmark C: AI-Enabled Inference & Job Service
 */

const BENCHMARK_SUITES = {
  'standard-saas': {
    id: 'standard-saas',
    title: 'Benchmark A — Multi-Tenant Task Management SaaS',
    problemStatement:
      'Build a multi-tenant team task management SaaS application with JWT authentication, ' +
      'RBAC workspace isolation, task CRUD APIs with optimistic concurrency, analytics dashboard UI, ' +
      'PostgreSQL persistence, automated unit and integration tests, Docker packaging, and /healthz /readyz monitoring.'
  },
  'webhook-dispatch': {
    id: 'webhook-dispatch',
    title: 'Benchmark B — Multi-Tenant Webhook Dispatch SaaS',
    problemStatement:
      'Build a multi-tenant webhook dispatch SaaS service supporting tenant registration and JWT authentication, ' +
      'webhook endpoint registration with rotating signing secrets, outbound payload signing with HMAC-SHA256, ' +
      'asynchronous delivery queue with exponential backoff retries, delivery attempt logs and analytics dashboard UI, ' +
      'PostgreSQL and Redis-backed queue persistence, and production Docker deployment with /healthz and /readyz checks.'
  },
  'ai-application': {
    id: 'ai-application',
    title: 'Benchmark C — AI-Enabled Document Analysis & Job Service',
    problemStatement:
      'Build an AI-enabled document classification and summarization SaaS service with model inference API, ' +
      'asynchronous background processing queue, provider circuit breaker fallback handling, PostgreSQL storage, ' +
      'web dashboard UI, automated test coverage, and Docker deployment with health probes.'
  }
};

module.exports = {
  BENCHMARK_SUITES
};
