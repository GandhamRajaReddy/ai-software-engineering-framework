# Stage 06: Deployment & Infrastructure

> **Stage Index:** 06  
> **Input:** `05_verification_report.md` & Validated Source Code  
> **Responsible Agent:** `DevOps Engineer`  
> **Output Contract:** `06_deployment_manifest.md`, `Dockerfile`, `docker-compose.yml`, `.github/workflows/ci.yml`  
> **Gate Criteria:** Container build succeeds; health check endpoint verified; environment schema validated; automated CI pipeline in place.

---

## Single-host production release

The `node-http-single-host-v1` profile runs stateless applications that use Node built-in modules. It requires Linux, a local Docker daemon, `flock`, and a trusted Node image installed by digest. The product listens on port 3000 with `NODE_ENV=production` and serves `/healthz` and `/readyz`. Docker runs the product without outbound network access, with a non-root identity and a read-only filesystem. Put any external ingress and TLS in front of the loopback gateway. Database-backed products and runtime secret injection require a separate release profile.

Set `ASEF_RELEASE_DIR` to a controller-owned directory outside the product workspace with permissions `0700`. Create distinct `approval.key` and `evidence.key` files containing at least 32 random bytes encoded as hex, and set both files to `0600`. These keys authenticate internal controller records; they do not establish an operator's identity. Use a distinct directory for each project and production environment. The operator owns this directory and approves the requirement meanings, cases, source-file allowlist, operator public keys and complete capability declaration in `contract.json`. Use [structured capability admission](PRODUCTION_CAPABILITY_ADMISSION.md) to compute the declaration/schema/profile pins and review every capability. Unknown or unsupported scope blocks generation.

Each approver needs a distinct Ed25519 key pair. Keep the private key on the operator's signing machine or under an operating-system identity that the controller and generated product cannot access. Pin only the public key and the permitted role in the contract. Claiming Alice's identity while signing with Bob's key is rejected. Access to the controller's `approval.key` cannot create an operator signature. Protect each operator's private key as their approval credential.

For example, generate a key pair on the operator's machine (the exclusive writes refuse to overwrite existing credentials):

```bash
node <<'NODE'
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const directory = path.join(os.homedir(), '.asef-operator-keys');
fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
const pair = crypto.generateKeyPairSync('ed25519', {
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
});
fs.writeFileSync(path.join(directory, 'release-operator-private.pem'), pair.privateKey, { mode: 0o600, flag: 'wx' });
fs.writeFileSync(path.join(directory, 'release-operator-public.pem'), pair.publicKey, { mode: 0o644, flag: 'wx' });
NODE
```

Replace the public-key placeholder below with that operator's complete SPKI public PEM, using escaped newlines in JSON. A legacy string-only operator mapping is rejected. Private keys inside the product workspace or controller directory are rejected by the signing command. On POSIX, private keys must be owner-controlled regular files with no group/other permissions; on Windows, configure the corresponding private file ACL before offline signing.

```json
{
  "profile": "node-http-single-host-v1",
  "workspace": "/srv/products/hello-api",
  "projectId": "hello-api",
  "environment": "production",
  "port": 3100,
  "baseImage": "node@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070",
  "files": ["server.js"],
  "operators": {
    "release-operator": {
      "role": "release-director",
      "publicKey": "-----BEGIN PUBLIC KEY-----\n<operator-public-key>\n-----END PUBLIC KEY-----\n"
    }
  },
  "requirements": [
    { "id": "REQ-001", "description": "Report liveness and readiness." },
    { "id": "REQ-002", "description": "Return a greeting at the API root." }
  ],
  "capabilityDeclaration": {
    "schemaVersion": 1,
    "schemaDigest": "<installed-capability-schema-sha256>",
    "profile": "node-http-single-host-v1",
    "profileDigest": "<installed-profile-sha256>",
    "problemStatement": "Build a stateless Node HTTP greeting API without a database",
    "problemStatementDigest": "<exact-problem-sha256>",
    "requirementsDigest": "<canonical-requirements-array-sha256>",
    "complete": true,
    "reviewedBy": "release-operator",
    "capabilities": {
      "http-request-response": "required",
      "static-assets": "not-required",
      "stateless-computation": "not-required",
      "database": "not-required",
      "durable-storage": "not-required",
      "cross-request-state": "not-required",
      "background-work": "not-required",
      "runtime-secrets": "not-required",
      "credential-authentication": "not-required",
      "outbound-network": "not-required",
      "distributed-coordination": "not-required",
      "third-party-runtime-dependencies": "not-required",
      "non-node-runtime": "not-required",
      "non-linux-platform": "not-required",
      "unclassified-capability": "not-required"
    },
    "requirementCapabilities": {
      "REQ-001": ["http-request-response"],
      "REQ-002": ["http-request-response"]
    }
  },
  "cases": [
    { "id": "AC-HEALTH", "requirementId": "REQ-001", "method": "GET", "path": "/healthz", "status": 200, "expectedBody": "{\"status\":\"ok\"}" },
    { "id": "AC-READY", "requirementId": "REQ-001", "method": "GET", "path": "/readyz", "status": 200, "expectedBody": "{\"ready\":true}" },
    { "id": "AC-GREET", "requirementId": "REQ-002", "method": "GET", "path": "/", "status": 200, "expectedBody": "hello" }
  ]
}
```

For model-backed production generation, first provision an independent HTTPS budget witness and set `ASEF_BUDGET_CHECKPOINT_CONFIG` to its private client configuration outside the product and release directory. Follow [checkpoint setup and recovery](EXTERNAL_BUDGET_CHECKPOINT.md). This is required for the normal `create`/`resume` production path; it cannot be disabled for an enrolled authority. Direct deployment of existing source does not spend a model budget.

For model-backed generation, set `ASEF_LLM_PROVIDER` to `openai`, `anthropic`, `groq`, `gemini`, or `openrouter`. Set `ASEF_LLM_MODEL` to an exact model identifier and supply the matching credential from the controller environment. The provider selection is fixed for the run. Configure `ASEF_LLM_PRICING` with the estimated rates you use for budgeting, for example:

```json
{
  "version": "operator-rate-card-v1",
  "provider": "openai",
  "model": "<exact-model-id>",
  "inputUsdPerMillion": 0,
  "outputUsdPerMillion": 0
}
```

Replace the example rates with your verified rates and use the same model ID in both settings. ASEF records reported token usage and estimated USD cost. Use provider records for confirmed billing. `asef create` accepts `--token-budget` and `--cost-budget-usd`, which default to 500,000 tokens and USD 10 in estimated cost. `--task-retries` defaults to one retry, `--max-rework-cycles` defaults to one cycle per verification/deployment category, and `--timeout-ms` bounds each provider request. `--wall-clock-ms` defaults to 1,800,000 milliseconds and includes controller downtime and approval waits. These limits and consumed attempts are durable; resume cannot reset them. Interrupted dispatched requests retain their usage reservations until reconciled. See [execution budget recovery](EXECUTION_BUDGET_QUALIFICATION.md) before upgrading an existing workspace. Admission checks the pinned runner and runtime images, Docker and `flock` access, contract identity, provider credentials, and budget settings before dispatch. For a retained, exact-package live trial and a later approved-release observation, use [the live qualification runbook](LIVE_MODEL_QUALIFICATION.md).

```bash
asef create --dir /srv/products/hello-api --backend direct-llm --target production \
  --problem "Build a stateless Node HTTP greeting API without a database"
```

For an existing source workspace with the same requirement IDs, run `asef deploy promote --dir /srv/products/hello-api`. Qualification packages the declared files and runs every mandatory case against the image on a private Docker network. A case with a string body sends its UTF-8 bytes. Other JSON values are serialized as JSON, and an omitted or null body sends no payload. Staged and routed probes use the same serialization and a deadline that includes the complete response. The qualification result includes the candidate image ID and an approval ID.

Export the public request on the controller, setting `APPROVAL_ID` to the returned ID:

```bash
export ASEF_APPROVAL_TRANSFER_DIR=/secure/approval-transfer
mkdir -p -m 700 "$ASEF_APPROVAL_TRANSFER_DIR"
asef deploy approval-request --dir /srv/products/hello-api --approval-id "$APPROVAL_ID" \
  > "$ASEF_APPROVAL_TRANSFER_DIR/approval-request.json"
```

Transfer that request to the operator. Review its image digest, environment, requirement/acceptance-contract digest, public-key fingerprint, and expiry before signing. The signing command works without `ASEF_RELEASE_DIR`, controller keys, a product checkout, or Docker:

```bash
umask 077
asef deploy sign-approval --request "$ASEF_APPROVAL_TRANSFER_DIR/approval-request.json" \
  --private-key "$HOME/.asef-operator-keys/release-operator-private.pem" \
  --approver release-operator > "$ASEF_APPROVAL_TRANSFER_DIR/approval-token.txt"
```

Return the token to the controller and submit it before expiry (at most five minutes, shortened when the request expires sooner):

```bash
asef deploy approve --dir /srv/products/hello-api --approval-id "$APPROVAL_ID" \
  --approver release-operator --token-file "$ASEF_APPROVAL_TRANSFER_DIR/approval-token.txt"
```

Keep the private transfer directory outside both the product workspace and controller directory, and use explicit paths on each machine. A new request/token file inside the product changes its qualified source hash and requires fresh qualification. Transfer only public requests and signed tokens; the operator private key remains on the signing machine.

The controller verifies the operator's Ed25519 signature against its pinned public key, exact request, image, environment and acceptance contract. Resolution consumes the token ID under the approval-store lock. Approval for another request, a modified contract, an expired signature or a reused token is rejected. `ASEF_APPROVAL_TOKEN` is also supported for secure CI secret injection; it must contain the operator-signed token, not a controller-generated HMAC token. Changing the operator map, including adding an operator or rotating/revoking a key, requires the migration sequence below and fresh qualification and approval.

Resume the pipeline or run `asef deploy promote` again after approval. ASEF starts and checks the same image before switching the loopback gateway and checks each acceptance case again through that gateway. A failed cutover restores a retained approved release only after fresh staged and routed acceptance succeeds. If every retained destination is unhealthy, the gateway returns HTTP 503 and authenticated state records the failed restoration; the controller does not report a successful rollback. An independently qualified and approved repair can replace an unhealthy active release. Use `deploy recover` after an interrupted controller operation, then `deploy status` to inspect the result. `deploy rollback` verifies the requested prior approved destination without requiring the outgoing release to be healthy, and `deploy stop` confirms shutdown. Use the same release directory and workspace for these operations. Retain the operator-signed approval requests and tokens with the release state, authenticated event journal, public-key trust configuration, and evidence key for audit; the operator's private key stays separate.

### Controller migration and recovery operations

This version requires authenticated release state with `stateVersion: 1`, object-form operator entries containing pinned public keys, structured capability declarations and acceptance receipts bound to the installed profile/schema. Legacy unsigned state and string-only operator mappings are deliberately rejected. They are not silently upgraded or reauthenticated.

Before upgrading an active legacy controller, use its **original installed ASEF version and unchanged original contract** to stop and decommission the release. Preserve the original controller directory, evidence, public trust configuration and qualified artifacts as a restricted backup. Configure a fresh controller directory using the new public-key contract, qualify the product again, and obtain a fresh independent operator approval. Do not manually edit, copy-convert, or re-HMAC legacy release state to bypass migration.

The same decommission/requalification boundary applies when changing the operator map, capability catalog/schema or upgrading a release from an older acceptance protocol. Stop the active profile using the currently installed version and unchanged current contract before editing trust. Saved approval requests bind the full operator map, so even adding an operator invalidates those requests. This avoids treating a revoked key as trusted merely because it once approved a release. Preserve the old records for audit and plan any service interruption before changing trust.

`asef deploy recover` is an explicit reconciliation command. It verifies and restores a healthy retained approved destination after an interrupted transition and reconciles recorded container recreation; inspect its result with `deploy status`. A restored container must match its approved image, expected container/network and controller ownership before health checks can qualify it. Pending recovery and unavailable state cannot qualify as a running release. Docker restart policies help retain service processes, but ASEF does not install an automatic controller recovery daemon or distributed worker scheduler. An operator or separately configured supervisor must invoke recovery after a controller/host interruption. The package now includes an explicit `asef supervise` command and opt-in systemd templates; follow [operational supervision and backup restoration](OPERATIONS_SUPERVISION.md). No host service is installed automatically. A recovery failure remains a failure requiring investigation; do not change authenticated state by hand to force an active status. See [release recovery qualification](RELEASE_RECOVERY_QUALIFICATION.md) for failure cases and release-lock boundaries.

## 1. Production Deployment Philosophy

A piece of software is not complete when it runs on the developer's laptop—it is complete when it can be reliably, reproducibly, and securely deployed into production with zero manual friction.

```mermaid
flowchart LR
    A["Verified Code"] --> B["Multi-Stage Docker Build"]
    B --> C["Strict Env Validation"]
    C --> D["Automated CI/CD Pipeline"]
    D --> E["Health & Readiness Probes"]
    E --> F["Rollback & Monitoring Runbook"]
```

---

## 2. Multi-Stage Dockerfile Standards

Production containers generated by the framework must adhere to strict enterprise containerization principles:

1. **Multi-Stage Separation:** Builder stage contains compilers/package managers; runtime stage contains only the compiled binary or stripped runtime.
2. **Minimal Base Image:** Use Alpine, Distroless, or Debian Slim.
3. **Non-Root Execution:** Never run as root (`USER node` or `USER appuser`).
4. **Deterministic Dependencies:** Use `npm ci`, `uv pip sync`, or `go mod download` with strict lockfiles.
5. **Built-in Healthcheck:** Include `HEALTHCHECK CMD curl -f http://localhost:PORT/healthz || exit 1`.

---

## 3. Environment Variable Security & Validation

Every project must enforce runtime environment validation at boot time (e.g. using Zod or Pydantic):

```typescript
// Example: src/config/env.ts
import { z } from 'zod';

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().default(3000),
  DATABASE_URL: z.string().url(),
  JWT_SECRET: z.string().min(32),
  RATE_LIMIT_MAX: z.coerce.number().default(100)
});

export const env = envSchema.parse(process.env);
```

- If any required variable is missing or malformed, the process **fails fast** with an explicit error message before accepting traffic.
- A fully documented `.env.example` file must be generated with placeholders and setup instructions.

---

## 4. Production Health Checks & Observability

- **Liveness Probe (`GET /healthz`):** Verifies the HTTP process is responsive.
- **Readiness Probe (`GET /readyz`):** Verifies active connections to the database, cache, and message queues.
- **Structured JSON Logging:** Outputs ISO timestamp, log level, correlation ID, and message without leaking PII or secrets.

### Mandatory local readiness probes

The deployment manager expects a JSON object with boolean `ready: true`
or a status of ready, healthy, ok or up. When both fields appear, both
must agree. HTML fallback pages, missing signals and degraded states fail.
Pass `requiredFeatures: ['crop', 'disease']` to the deployment manager
when both capabilities are mandatory. Each named feature must be explicitly
true under `features`, even when `requireReady` is false. Service and version
checks use the full bounded readiness response. A green probe alone cannot
establish correct inference or authorize a production release.

The programmatic coordinator forwards `requiredFeatures` to trusted local
fixture deployments. Static output, dry runs and skipped deployments cannot
satisfy this requirement. The production controller uses its own approved
contract. The coordinator blocks an unsupported feature list on that path
to prevent silent omission of a requested check.
