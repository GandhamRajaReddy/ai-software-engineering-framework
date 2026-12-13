# AI Software Engineering Framework (ASEF)

<div align="center">

```
   █████╗ ███████╗███████╗███████╗
  ██╔══██╗██╔════╝██╔════╝██╔════╝
  ███████║███████╗█████╗  █████╗  
  ██╔══██║╚════██║██╔══╝  ██╔══╝  
  ██║  ██║███████║███████╗██║     
  ╚═╝  ╚═╝╚══════╝╚══════╝╚═╝     
  AI SOFTWARE ENGINEERING FRAMEWORK
```

**An orchestration framework that connects problem statements, specialist skills, executable verification, and explicitly supported production release profiles.**

<br/>

[![Version](https://img.shields.io/badge/version-1.0.0-blueviolet.svg?style=for-the-badge&logo=rocket)](.)
[![License](https://img.shields.io/badge/license-MIT-green.svg?style=for-the-badge)](LICENSE)
[![CI](https://github.com/GandhamRajaReddy/ai-software-engineering-framework/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/GandhamRajaReddy/ai-software-engineering-framework/actions/workflows/ci.yml)
[![Package qualification](https://github.com/GandhamRajaReddy/ai-software-engineering-framework/actions/workflows/release-gate.yml/badge.svg?branch=main)](https://github.com/GandhamRajaReddy/ai-software-engineering-framework/actions/workflows/release-gate.yml)

[![Agent Compatibility](https://img.shields.io/badge/compatible%20with-Claude%20Code%20%7C%20Cursor%20%7C%20Antigravity%20%7C%20Windsurf-blue.svg?style=for-the-badge)](.)
[![Author](https://img.shields.io/badge/author-Gandham%20Raja%20Reddy-ff6b6b.svg?style=for-the-badge)](https://github.com/GandhamRajaReddy)

</div>

---

## 🎯 The Core Philosophy: Evidence Over Speculation

> **The Fundamental Engineering Constraint:**  
> *No framework can guarantee zero bugs or reliably implement every possible problem statement. Release claims require executable evidence for a declared supported profile, with failures blocked or returned for bounded rework.*
>
> We replace vibes with **evidence-based implementation**, **explicit assumptions**, **executable tests**, **independent security audits**, and **non-negotiable release gates**.  
> **An unverified feature is NEVER reported as complete.**

---

## Qualification boundary

The supported production release profile is `node-http-single-host-v1`: a stateless
Node.js service using built-in modules on one trusted Linux Docker host. The
skills and template catalog contains broader guidance; it does not qualify every
cataloged stack for deployment. Real-provider generation quality and an externally
operated staging/production host still require retained qualification evidence.

The normal production workflow requires an operator-reviewed capability contract,
independently checkpointed execution budgets, isolated verification, exact-image
HTTP acceptance and a separate Ed25519 operator approval. Unknown scope, missing
authority and uncertain verification block execution or release.

- [Production contract and migration](lifecycle/06_DEPLOYMENT.md)
- [Structured capability admission](lifecycle/PRODUCTION_CAPABILITY_ADMISSION.md)
- [Independent budget witness](lifecycle/EXTERNAL_BUDGET_CHECKPOINT.md)
- [Executable CLI requirement traceability](lifecycle/EXECUTABLE_REQUIREMENT_TRACEABILITY.md)
- [Operator-managed supervision and restoration](lifecycle/OPERATIONS_SUPERVISION.md)
- [Pinned-package live-model qualification, protocol v3](lifecycle/LIVE_MODEL_QUALIFICATION.md)

## IDE-hosted mode: Antigravity, Codex, and Claude Code

ASEF can use the model session already authenticated by your IDE. The IDE supplies inference; ASEF remains the control plane. No separate OpenAI/Anthropic/Gemini API key or provider selection is needed for this mode.

### One-time workspace setup

1. Clone this framework and ensure Node.js 22+ and Docker with Linux-container support are installed.
2. Keep the ASEF checkout at a stable local path. From that checkout, initialize your existing product repository:

    node /path/to/ai-software-engineering-framework/bin/asef.js init /path/to/your-product --ide all

3. Pull the pinned offline verification image once (the initializer writes its digest into the generated MCP configuration):

    docker pull node@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070

4. Open the product directory in Antigravity, Codex, or Claude Code. Trust the workspace/MCP server when prompted and reload the IDE so its local ASEF MCP server starts.

The initializer adds/merges the IDE-specific files without replacing other MCP servers:
- Antigravity: .agents/mcp_config.json, GEMINI.md, and AGENTS.md
- Codex: .codex/config.toml and AGENTS.md
- Claude Code: .mcp.json and CLAUDE.md

Generated MCP commands contain absolute local paths to the ASEF checkout and product workspace. Keep the checkout at that path or rerun init after moving it. Review the generated files before committing them to a shared repository.

### Daily use

Open the product workspace and give the IDE agent one normal request, for example: “Build a responsive appointment booking website for a small clinic. Include the user flows, accessibility requirements, tests, and deployment constraints.”

The agent reads AI_ENTRYPOINT.md and starts asef_start_project. ASEF then issues specialist work through asef_next_assignment; the IDE model completes each task and submits artifacts through asef_submit_result. ASEF continues the lifecycle, runs its independent verifier, and returns the final state through asef_get_status. The agent must not bypass the task contract by directly writing implementation files.

Available MCP operations are asef_start_project, asef_next_assignment, asef_submit_result, asef_get_status, asef_pause_project, and asef_resume_project. A paused or interrupted run remains in .asef/ and can be resumed after the host reconnects.

### Honest qualification limits

- The IDE-hosted adapter uses the existing IDE account/session; it does not spawn claude -p, codex exec, or call a direct provider API.
- Provider billing and exact token counts are not exposed through this adapter. ASEF records character-based token estimates and enforces the estimated token, retry, rework, and wall-clock limits; it cannot enforce an exact provider USD cap in this mode.
- The independent runner supports pinned Node.js images and offline node --test / node --check execution. Its npm test input is only a bounded alias for Node's built-in test runner; ASEF does not execute arbitrary npm scripts, install packages, or resolve frontend/database dependencies.
- The qualified production release profile remains node-http-single-host-v1. This MCP workflow verifies the workspace and creates deployment artifacts only; it does not perform live staging or production promotion. Live production still requires a structured capability contract, independent budget witness, actual staging host, and separate operator approval. A successful IDE model response is never a production verification result.

See the IDE-hosted execution runbook at lifecycle/IDE_HOSTED_EXECUTION.md for the protocol, recovery, and troubleshooting details.

---

## 🔄 The 6-Stage Lifecycle & Release Gate

```mermaid
flowchart TD
    IN(["Input: Problem Statement\n(Business requirements, constraints, users, and expected outcomes)"]) --> S1
    
    subgraph S1 ["01 Requirements"]
        R1["Functional & Non-Functional Analysis"]
        R2["Requirements Traceability Matrix (REQ-001..N)"]
    end
    
    S1 --> S2
    
    subgraph S2 ["02 Architecture"]
        A1["Evidence-Based Technology Selection"]
        A2["C4 Architecture & Relational Data Models"]
    end
    
    S2 --> S3
    
    subgraph S3 ["03 Planning"]
        P1["Milestones & Sequenced Dependency Graph"]
        P2["Atomic Tasks (<=50 lines) & Assumptions Ledger"]
    end
    
    S3 --> S4
    
    subgraph S4 ["04 Implementation"]
        I1["Senior Builder Ethos (Ponytail & Karpathy)"]
        I2["Test-Driven Development (Red-Green-Refactor)"]
        I3["Full Output Enforcement (Zero Truncation)"]
    end
    
    S4 --> S5
    
    subgraph S5 ["05 Verification"]
        V1["The Iron Law: Fresh Test Output (Exit 0)"]
        V2["Static security checks and independent audit"]
        V3["Filesystem & Symbol Grounding Check"]
    end
    
    S5 --> S6
    
    subgraph S6 ["06 Deployment"]
        D1["Multi-Stage Non-Root Dockerization"]
        D2["Automated CI/CD Workflows & Health Probes"]
        D3["Strict Boot-Time Environment Validation"]
    end
    
    S6 --> RG
    
    subgraph RG ["Production release authority"]
        G1["Independent acceptance of the immutable image"]
        G2["Operator signature, controlled cutover, and recovery"]
    end
    
    RG --> OUT(["🚀 Shipped to Production / Staging"])
```

---

## ⚡ Quick Start

### 1. Install or Scaffold in Any Project
```bash
# Clone or install the CLI tool
git clone https://github.com/GandhamRajaReddy/ai-software-engineering-framework.git
cd ai-software-engineering-framework
npm ci
npm test
```

### 2. Scaffold into an Existing Project
```bash
node bin/asef.js init ./my-project
```

### 3. Let Your AI Agent Run It
Paste this prompt into **Claude Code**, **Cursor**, **Antigravity**, or **Windsurf**:
> *"Read `AI_ENTRYPOINT.md` and initialize the lifecycle for: Build a privacy-first URL shortener with analytics and custom domains."*

---

## Orchestration Engine

ASEF connects problem intake, requirements, architecture, a dependency-ordered task plan, specialist prompts, artifact writes, and verification. Use a new workspace for each run.

A reproducible simulation exercises the same isolated Node verification path without model-provider credentials.

```bash
export ASEF_RUNNER_IMAGE=node@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070
docker pull "$ASEF_RUNNER_IMAGE"
node bin/asef.js create --dir ./simulation-workspace --backend mock --target none \
  --problem "Build a minimal Node.js HTTP JSON API with health checks"
```

For model-backed generation, configure the [pinned provider, model, and estimated rates](lifecycle/06_DEPLOYMENT.md#single-host-production-release) and select `--backend direct-llm` with a different empty workspace. The current isolated profile supports Node applications and tests that can run using built-in dependencies, without network access. Generated work is tested in a non-root container using a read-only source copy, with disposable storage for runtime data. Keep runner images on a trusted, local Docker daemon.

`--target none` produces a workspace for inspection and verification. The `node-http-single-host-v1` production profile uses an operator-owned [release contract](lifecycle/06_DEPLOYMENT.md#single-host-production-release), an immutable Docker image, independent HTTP acceptance, and an approval scoped to the image and environment. The benchmark runs trusted fixtures. Distributed PostgreSQL task coordination and other production profiles remain outside this release boundary.

### Complete production workflow

The supported production profile is stateless Node HTTP using built-in modules on one Linux Docker host. Database-backed generated products, package installation, runtime secret injection, external API calls, ingress/TLS, and distributed scheduling require additional profiles. Provider transport remains outside the isolated product runtime.

Configure the controller, operator-owned acceptance contract, independent operator public key, pinned runner image, and provider credentials using the [production runbook](lifecycle/06_DEPLOYMENT.md#single-host-production-release). Then use the following workflow with a fresh product directory matching that contract:

```bash
asef create --dir /srv/products/hello-api --backend direct-llm --target production \
  --problem "Build a stateless Node HTTP greeting API without a database"

# Use the approval ID printed after immutable-image acceptance succeeds.
export ASEF_APPROVAL_TRANSFER_DIR=/secure/approval-transfer
mkdir -p -m 700 "$ASEF_APPROVAL_TRANSFER_DIR"
asef deploy approval-request --dir /srv/products/hello-api \
  --approval-id APR-... > "$ASEF_APPROVAL_TRANSFER_DIR/approval-request.json"

# Run on the operator's machine, using their private credential outside controller/product directories.
asef deploy sign-approval --request "$ASEF_APPROVAL_TRANSFER_DIR/approval-request.json" \
  --private-key /secure/operator/alice.pem --approver alice > "$ASEF_APPROVAL_TRANSFER_DIR/approval-token.txt"

# Transfer only the signed token back to the controller.
asef deploy approve --dir /srv/products/hello-api --approval-id APR-... \
  --approver alice --token-file "$ASEF_APPROVAL_TRANSFER_DIR/approval-token.txt"
asef pipeline resume --dir /srv/products/hello-api
asef deploy status --dir /srv/products/hello-api
```

Keep the transfer directory outside both the product workspace and controller directory. Creating request or token files inside the product changes the qualified source hash. Review the public request before signing and transfer only the request/token between the controller and operator machines.

Generation receives the approved requirement meanings, runtime file allowlist, and exact acceptance cases. Required skills and their dependency digests are attached to task execution; provider calls reserve budget durably. Failed candidate cases feed a bounded, persisted rework loop. Approval, configuration, and recovery failures block promotion instead of becoming prompts to change the product. The production controller requires the operator's Ed25519 signature for the exact image, contract, and environment; a supplied operator name or controller HMAC alone cannot approve it.

Use `asef deploy recover` after an interrupted release or Docker/controller restart, `deploy rollback` to restore the retained approved image, and `deploy stop` for confirmed cleanup. Recovery uses authenticated state and preserves a pending stop intent. See the runbook before migrating an older controller or changing operator trust configuration.

CI exercises a deterministic provider fixture through generation and acceptance, plus the installed production CLI, independent operator credentials, controller interruption, Docker restart on a disposable CI host, rollback, and shutdown. Live-model reliability and an external production deployment are separate qualification results; passing fixtures do not establish them.

### Qualify one real model-generated product

`asef qualify` runs one explicitly budgeted trial through a SHA-256-pinned, locally installed npm archive. It records the exact provider/model policy, every invocation and uncertain reservation, independent verification, the accepted image, and a separate observation after signed approval. Start with a disposable staging environment and the existing stateless Node profile:

```bash
asef qualify --config /secure/qualification.json --preflight
asef qualify --config /secure/qualification.json
# Independently sign the exported request, submit approval, and resume with the trial's installed CLI.
asef qualify --config /secure/qualification.json --collect
```

The command stops for operator approval. Failed trials are retained, and deterministic fixtures cannot produce a live qualification claim. A successful canary is evidence for that problem, model, package, contract and image; it does not establish a success rate for arbitrary products. See the [live qualification runbook](lifecycle/LIVE_MODEL_QUALIFICATION.md) for configuration, budgets, evidence and repeated-trial reporting.

Enforce the release checks on `main` using the [repository governance instructions](lifecycle/GITHUB_GOVERNANCE.md) and versioned ruleset. Committing the ruleset file does not enable the GitHub setting.

```bash
node bin/asef.js benchmark --backend mock --suite all
npm run test:package
npm run test:isolation
npm run test:production
```

See the [orchestration engine documentation](lifecycle/ORCHESTRATION_ENGINE.md) for the controller and task model.

---

## 🧠 Evidence-Based Technology Selection Engine

This is **not a monolithic application**. It does not force every project into React, MERN, or any single stack.

When a user suggests a stack (e.g. *"Use MERN stack"*), the framework runs an objective multi-criteria evaluation analyzing **ACID transaction guarantees**, **SEO / SSR performance**, **end-to-end type safety**, **concurrency (RPS)**, and **developer velocity**:

```bash
node bin/asef.js evaluate-stack --proposed mern --acid true --seo true --rps 2000
```

### Output Trade-Off Matrix:
```markdown
# Architecture & Technology Selection Record
> Status: OVERRIDDEN / OPTIMIZED (Alternative Stack Recommended)

| Rank | Architecture / Stack | Score | Key Rationale |
|:----:|:---------------------|:-----:|:--------------|
| #1 | Modern TypeScript (Next.js, PostgreSQL, Drizzle, Tailwind) | 76/100 | Relational ACID foreign keys & Server-Side SEO |
| #2 | Python High-Performance (FastAPI, PostgreSQL, Redis) | 70/100 | Async I/O, OpenAPI docs, and native AI integration |
| #3 | Python Batteries-Included (Django 5, DRF, PostgreSQL, Celery) | 68/100 | Admin dashboard, ORM security defaults, background jobs |
| #4 | Go High-Throughput (Go Gin, PostgreSQL, Redis) | 69/100 | Sub-millisecond p99 latency & <20MB RAM footprint |
| #5 | Java Enterprise (Spring Boot 3, Spring Data JPA, Docker) | 65/100 | Enterprise dependency injection & Virtual Threads |
| #6 | MERN Stack (MongoDB, Express, React SPA, Node.js) | 41/100 | Document modeling and client-side rendering trade-offs |
```

---

## 🏗️ Stack-Neutral Backend Engineering Skill Family

Our framework is strictly **stack-neutral** and does not assume every backend uses Node.js or Express. It includes a comprehensive, independently selectable suite of **18 backend skills** organized across four engineering pillars:

```text
 ┌────────────────────────────────────────────────────────────────────────┐
 │                   BACKEND ENGINEERING SKILL FAMILY                     │
 ├────────────────────────────────┬───────────────────────────────────────┤
 │ 1. Backend Architecture        │ 2. Stack-Specific Implementation      │
 │ • backend-architecture (Clean) │ • fastapi-engineering (Python)        │
 │ • api-design-principles (REST) │ • django-drf-engineering (Python)     │
 │ • microservices-engineering    │ • golang-backend-engineering (Go)     │
 │ • distributed-systems-         │ • springboot-engineering (Java)       │
 │   reliability (Sagas, Outbox)  │ • nodejs-backend-engineering (Node/TS)│
 ├────────────────────────────────┼───────────────────────────────────────┤
 │ 3. Data Engineering            │ 4. Backend Quality & Infrastructure   │
 │ • database-engineering         │ • backend-security (OWASP Top 10)     │
 │   (PostgreSQL, MySQL, MongoDB) │ • backend-testing (TDD, Rollbacks)    │
 │ • database-migrations          │ • api-contract-testing (Pact, OpenAPI)│
 │ • caching-performance (Redis)  │ • backend-performance-engineering     │
 │                                │ • async-background-processing (Queues)│
 │                                │ • backend-observability (OpenTelemetry│
 └────────────────────────────────┴───────────────────────────────────────┘
```

When a stack is chosen or evaluated, the Orchestration Engine dynamically loads the exact stack-specific backend skill content and transitive dependencies via the built-in **Skill Registry**, preventing generic Express guidance from being fed into a FastAPI or Go project.

---

## 🔒 Hardened Orchestration Runtime & Evidence Integrity

To prevent path traversal, code injection, and counterfeit claims, the orchestration runtime enforces 5 critical security and evidence layers:

1. **Artifact Integrity Manager (`cli/artifact-integrity-manager.js`):** Enforces strict project root containment. Blocks path traversal (`../../`), writes to protected paths (`.git/`, `.env*`, `node_modules/`, `bin/`), and prevents execution of dangerous extensions (`.exe`, `.bat`, `.ps1`). Computes SHA-256 for all writes.
2. **Execution Sandbox (`cli/execution-sandbox.js`):** Subprocesses execute shell-free (`shell: false`) with strict binary allowlisting (`npm`, `git`, `python`, `node`, `pytest`, `go`, `docker`). Secret environment variables are automatically scrubbed, and runaway processes are killed on timeout.
3. **Immutable Evidence Registry (`cli/evidence-registry.js`):** Test and review evidence is cryptographically bound to a SHA-256 tree hash of all project source code. Any source mutation immediately invalidates test evidence (`stale: true`).
4. **Mock Mode Quarantine:** Any output produced by mock execution (`isMock: true`) is strictly blocked from satisfying real release gates.
5. **Release Policy Engine (`cli/release-policy-engine.js`):** Zero caller-controlled success overrides. Every release gate is evaluated purely from physical files and immutable evidence.


---

## 🛡️ The Anti-Hallucination & Token Optimization Core

### 1. Context-Aware Selective Loading (70% Token Savings)
Monolithic prompts dump the entire codebase into context, causing model attention saturation and hallucinations. ASEF uses smart routing:

| Active Phase | Files Loaded | Token Footprint |
|:-------------|:-------------|:---------------:|
| Problem Ingestion | `lifecycle/00_PROBLEM_INGESTION.md` | ~800 tokens |
| Requirements | `lifecycle/01_REQUIREMENTS.md` | ~1,200 tokens |
| Stack Selection | `lifecycle/02_ARCHITECTURE.md`, `cli/stack-evaluator.js` | ~1,800 tokens |
| Atomic Implementation | Active task contract, target file, associated test | ~2,500 tokens |
| Test Verification | `lifecycle/05_VERIFICATION.md`, command output | ~1,000 tokens |

### 2. The Iron Law of Verification
```
NO COMPLETION CLAIMS WITHOUT FRESH VERIFICATION EVIDENCE
```
- If you have not executed the test command in the current message and confirmed Exit Code 0, you are forbidden from claiming the feature works.
- Expressions like *"should work now"* or *"probably fixed"* are strictly rejected.

### 3. Google Elephant-Goldfish Model (EGM) Drift Detection
Prevents architectural drift over long sessions. Run:
```bash
node bin/asef.js drift-detect 01_requirements_spec.md
```
Detects missing database models, unimplemented API routes, and placeholder shortcuts.

---

## Local Skill Security Checks

The bundled scanner uses seven local pattern checks. Use the official NVIDIA SkillSpector separately when its scan report is required.
```bash
node bin/asef.js scan-skill skills/
```

### Scanned Vulnerability Classes:
- **SEC-001:** Prompt Injection & System Jailbreak Overrides
- **SEC-002:** Data Exfiltration (curl/wget/fetch with env tokens)
- **SEC-003:** Unsafe Subprocess Shell Invocations (`eval()`, `child_process.exec`)
- **SEC-004:** Privilege Escalation (`sudo`, `chmod 777`)
- **SEC-005:** Tool Poisoning & Shadowing
- **SEC-006:** Plaintext Secrets & API Tokens
- **SEC-007:** Unpinned Shell Execution (`curl | bash`)

---

## 🚪 The 7 Production Readiness Release Gates

To prevent shipping buggy or half-finished code, every release must achieve a **100/100 score**:

```bash
node bin/asef.js gate-check .
```

| Gate | Check Item | Weight | Pass Requirement |
|:----:|:-----------|:------:|:-----------------|
| **GATE-1** | **Requirements Traceability** | 15% | All P0/P1 FRs mapped to tests |
| **GATE-2** | **Executable Test Evidence** | 25% | Fresh test output with Exit Code 0 |
| **GATE-3** | **Security & SkillSpector** | 20% | 0 Critical, 0 High vulnerabilities |
| **GATE-4** | **Filesystem Grounding** | 15% | Zero hallucinated imports or phantom files |
| **GATE-5** | **Independent Review & Scope** | 10% | Surgical changes (<= 50 lines / patch) |
| **GATE-6** | **Deployment Artifacts** | 10% | Dockerfile, health probe (`/healthz`), `.env.example` |
| **GATE-7** | **Release Manifest & Rollback** | 5% | Signed manifest and rollback runbook |

---

## 🧰 Curated Resources & Senior Dev Toolkits

- **[Free LLM API Directory](resources/free_llm_apis/):** Production failover client (`unified_llm_client.js`) routing across Google Gemini, Groq, OpenRouter, and GitHub Models.
- **[Public APIs Registry](resources/public_apis/):** Vetted, zero-cost public APIs (Geocoding, Weather, Finance, Mock data) maintained from [GandhamRajaReddy/public-apis](https://github.com/GandhamRajaReddy/public-apis).
- **[NVIDIA SkillSpector Setup](resources/tool_integrations/skillspector_setup.md):** Security gate instructions.
- **[FreeLLMAPI Setup](resources/tool_integrations/freellmapi_setup.md):** Local failover proxy guide.
- **[Lemo-Opuscar Setup](resources/tool_integrations/lemo_opuscar_setup.md):** Programmatic video & UI asset generation.
- **[Ponytail Setup](resources/tool_integrations/ponytail_setup.md):** Lazy senior developer minimization heuristics.
- **[Agent-Reach Setup](resources/tool_integrations/agent_reach_setup.md):** Structured web and platform scraping.
- **[Senior Dev Tools](resources/senior_dev_tools/):** In-depth guides for Context7, Graphify, Magic MCP (21st.dev), and Strix Security.

---

## 📁 Repository Structure

```
ai-software-engineering-framework/
├── .github/workflows/         # CI/CD, SkillSpector scans, PostgreSQL RLS, and release gates
├── bin/asef.js                # Executable CLI entrypoint
├── engine/                    # Modular Autonomous Control Plane (orchestrator, persistence, planning, registries, governance, runtime, verification, deployment, observability)
├── benchmarks/                # Clean-room generation benchmarks & external evaluation harness
├── cli/                       # CLI adapters, sandbox, integrity guards, release policy & facade
├── lifecycle/                 # The 8-Stage Core (00 through 07)
├── contracts/                 # Canonical JSON schemas and Markdown templates
├── anti_hallucination/        # Iron laws, token budget heuristics, grounding rules
├── agents/                    # Multi-agent specialist personas (Orchestrator, Architect, Builder...)
├── skills/                    # Reusable agent skills with YAML frontmatter
├── resources/                 # Free LLM APIs, Public APIs, and Tool Setup Guides
├── examples/                  # Reference projects (SaaS URL Shortener & Backend Service)
├── tests/                     # Automated test suite for all framework & engine modules
├── AI_ENTRYPOINT.md           # Universal smart entrypoint with selective context loading
└── package.json               # NPM package manifest
```

---

## 🤝 Contributing & License

Contributions, bug reports, and pull requests are welcome!

- **License:** MIT License — see [LICENSE](LICENSE)
- **Author & Maintainer:** [Gandham Raja Reddy](https://github.com/GandhamRajaReddy)
