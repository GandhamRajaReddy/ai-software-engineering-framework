# The ASEF Orchestration Engine

> **Control Plane:** `engine/` standalone controller; `engine/editor/` native editor workflow
>
> **CLI Interface:** `asef editor <command>`, `asef create`, `asef controller <command>`, `asef benchmark`
>
> **Support:** Isolated Node.js generation and verification; `node-http-single-host-v1` production releases; trusted fixture benchmarks

The orchestration components connect selected skills, specialist instructions, task contracts, and verification into a development lifecycle. Native coding editors follow [EDITOR_WORKFLOW.md](EDITOR_WORKFLOW.md); the standalone controller below has separate execution and release prerequisites. `cli/orchestration-engine.js` is a historical internal module and is no longer invoked by the supported public CLI.

## Supported autonomous workflow

`AutonomousOrchestrator` is the public run/resume controller. It selects a supported blueprint before provider spending, resolves mandatory skills, builds a typed task DAG, reserves provider budgets, writes contained artifacts, and runs independent verification. In production mode, the operator's requirement descriptions, runtime file allowlist, and exact HTTP acceptance cases are mandatory generation inputs. Task replay also binds the operator contract and skill bundle digests.

The `node-http-single-host-v1` profile packages allowlisted files into one immutable image, checks every acceptance case against that image, pauses for an independently signed operator decision, then promotes the same image. The project-local seven-gate report is a diagnostic view; production authorization is enforced by `engine/deployment/production-release.js` using controller-owned state outside the generated workspace.

Candidate acceptance failures can trigger bounded implementation rework with persisted case diagnostics. Changed code must receive fresh verification and image acceptance. Authority, configuration, and recovery failures remain blocked. Cancellation and restart preserve the rework obligation rather than replaying the same known-bad task completion.

See [production setup, approval and migration](06_DEPLOYMENT.md#single-host-production-release) for the credential and runtime requirements. The profile is limited to stateless Node built-ins on Linux Docker; the presence of another stack's skill does not qualify its build/deployment adapter.

---

## 1. How It Connects the Framework Components

```mermaid
flowchart TD
    subgraph Engine ["Orchestration Engine (State Machine & Scheduler)"]
        direction TB
        SM["State Manager: .asef/pipeline-state.json"]
        DAG["Task DAG Scheduler (cli/task-dag-scheduler.js)"]
        GV["Gate Validator (Criteria & Invariants)"]
        HD["Agent Handoff Dispatcher"]
        SR["Skill Registry & Token Budgeting (cli/skill-registry.js)"]
    end

    subgraph Inputs ["Lifecycle Stages & Contracts"]
        S0["Stage 00: Problem Ingestion\n(00_problem_statement.md)"]
        S1["Stage 01: Requirements\n(01_requirements_spec.md)"]
        S2["Stage 02: Architecture\n(02_tech_decision_record.md)"]
        S3["Stage 03: Planning\n(03_implementation_plan.md)"]
        S4["Stage 04: Implementation\n(04_patch_contract.md)"]
        S5["Stage 05: Verification\n(05_verification_report.md)"]
        S6["Stage 06: Deployment\n(Dockerfile & Health Check)"]
        S7["Stage 07: Release Gate\n(07_release_manifest.md)"]
    end

    subgraph Specialists ["Specialist Agent Personas"]
        A0["Orchestrator & Requirements Analyst"]
        A1["Requirements Analyst"]
        A2["System Architect"]
        A3["Task Planner"]
        A4["Senior Builder (Ponytail)"]
        A5["Test Lead & Security Auditor"]
        A6["DevOps Engineer"]
        A7["Release Manager"]
    end

    subgraph Tools ["Verification & Audit Tools"]
        T_EVAL["Stack Evaluator (cli/stack-evaluator.js)"]
        T_SEC["SkillSpector Scanner (cli/skillspector-scanner.js)"]
        T_VER["Verification Engine (cli/verification-engine.js)"]
        T_DRIFT["Drift Detector (cli/drift-detector.js)"]
        T_RPE["Release Policy Engine (cli/release-policy-engine.js)"]
        T_EVID["Evidence Registry (cli/evidence-registry.js)"]
    end

    SM --> DAG
    DAG --> Inputs
    Inputs <--> GV
    GV --> Tools
    GV -->|Gate Passed| HD
    HD --> SR
    SR --> Specialists
```

---

## 2. Stage Connection Matrix

| Stage | Input Contract | Active Agent Persona | Bound Skill | Verification Tool Bound | Output Artifact Required |
|:-----:|:---------------|:---------------------|:------------|:------------------------|:-------------------------|
| **00** | Raw User Prompt | `Orchestrator` & `Requirements Analyst` | `evidence-based-stack-selection` | Problem boundary extraction | `00_problem_statement.md` |
| **01** | `00_problem_statement.md` | `Requirements Analyst` | `evidence-based-stack-selection` | Unique `REQ-XXX` identifier validation | `01_requirements_spec.md` |
| **02** | `01_requirements_spec.md` | `System Architect` | `evidence-based-stack-selection` | `cli/stack-evaluator.js` (MCDM scoring) | `02_tech_decision_record.md` |
| **03** | `02_tech_decision_record.md` | `Task Planner` | `token-budget-optimization` | Task DAG dependency graph & lock scheduling | `03_implementation_plan.md` |
| **04** | `03_implementation_plan.md` | `Senior Builder` | `surgical-implementation-tdd` | Red-Green-Refactor TDD cycle & zero ellipses | `04_patch_contract.md` + Code |
| **05** | Source Code & Patches | `Test Lead` & `Security Auditor` | `verification-before-completion` | `cli/verification-engine.js` + `cli/skillspector-scanner.js` | `05_verification_report.md` |
| **06** | Verified source and operator contract | `DevOps Engineer` | `production-deployment-gate` | Immutable image packaging and independent HTTP acceptance | Candidate image ID and authenticated controller acceptance |
| **07** | Qualified candidate and independent operator signature | `Release Manager` | `production-deployment-gate` | Exact-image approval, controlled cutover, runtime cases and rollback | Authenticated release record in `ASEF_RELEASE_DIR` |

---

## 3. CLI Workflow Commands

### Native editor workflow

From the actual application workspace, install ASEF's pinned editor snapshot,
then let the native agent use the root `AI_ENTRYPOINT.md`:

```bash
node /path/to/asef/bin/asef.js init . --editor
node .asef/framework/bin/asef.js editor start --dir . --problem-file problem.md
node .asef/framework/bin/asef.js editor context --dir .
```

The agent performs the engineering work and uses `editor check`,
`editor checkpoint`, and `editor reopen` to retain observations and progress.
Resume with `editor status` and `editor context`. Its artifacts and evidence are
separate from the standalone controller's authority.

The historical `pipeline start`, `advance`, and `rollback` template-stage commands
are retired. Their document-presence checks did not establish product completion.
They now return an error without altering old state. See [CLI migration](CLI_MIGRATION.md).

### Isolated generation and verification

Configure a trusted Node Docker image by digest as described in the repository README.

```bash
node bin/asef.js create --dir ./product --problem "Build a minimal Node.js HTTP API" --target none
node bin/asef.js benchmark --backend mock --suite all
```

The controller snapshots the source for each isolated test command. Host state and credentials stay outside that snapshot. The runner uses an unprivileged container, a read-only source mount, a private network namespace with no external network, and disposable scratch storage. The verified workspace can be inspected locally. Production promotion uses the separately configured `node-http-single-host-v1` controller and its exact-image acceptance and operator-signature checks. Other production profiles and the legacy staging deployment path remain unsupported.

The local JSON journal supports crash recovery. PostgreSQL preserves serialized event records for hash verification, but distributed scheduling remains unsupported until task leases and task state are authoritative in SQL. Historical SQL rows without serialized events require recovery from intact JSONL history.

### Standalone pause, approval, status, and resume
```bash
node bin/asef.js controller pause
node bin/asef.js controller resume
```

Production approval uses `deploy approval-request`, offline `deploy sign-approval --request ... --private-key ... --approver ...`, and `deploy approve --token-file ...`, followed by `controller resume`. The programmatic `orchestrator.approve()` routes production requests to the same independent authority check. The general lifecycle approval manager retains scoped HMAC receipts for other configured gates; those receipts alone cannot authorize the production profile.

An admitted run records the full problem statement, execution policy and production contract digest in its versioned journal manifest. Resume verifies the journal hash chain and any configured HMAC before restoring the snapshot, typed plan, and pending rework. Set `ASEF_EVENT_HMAC_KEY` consistently for a new signed journal, and keep that key available to every authorized controller invocation for that run. Controller journals created by earlier compatible versions can resume with their intact intent and snapshots. A template-only legacy pipeline snapshot has no controller provenance and is not adopted. A legacy controller journal without its original snapshot cannot recover missing run intent.

`asef controller pause --dir <workspace>` submits a durable request to the active controller. The next status is acknowledged only after in-flight work settles. A pause stops new provider dispatches and cancels supported transport and test work. A promotion that has already switched traffic completes its verification or rollback before acknowledging the request. `asef controller status` shows pending requests, and `asef controller resume --dir <workspace>` uses the saved configuration and rechecks prerequisites.

The invocation ledger in `.asef/metrics.json` keeps reserved, dispatched, settled, and uncertain attempts with their original prompt digest and provider evidence. A restart releases reservations for work that never reached dispatch. An unconfirmed dispatch retains its reservation across resumes. After checking provider records, reconcile it with `asef controller reconcile-usage <id> --dir <workspace> --tokens <confirmed-count> --estimated-usd <estimate>`. The controller records the reconciliation once.

The release controller has its own recovery command. `asef deploy recover` reconciles authenticated controller state, restores the committed route after an interrupted switch, and completes interrupted shutdown. Schedule that command with your supervisor for host restart recovery.

---

## 4. Stack-Specific Backend Skills Binding

The Orchestration Engine dynamically injects stack-specific backend engineering skills into agent prompts based on the evaluated or chosen stack:

| Evaluated Stack | Bound Backend Skills | Bound Architecture & Quality Skills |
|:----------------|:---------------------|:-----------------------------------|
| **Python FastAPI** (`fastapi-postgres`) | `fastapi-engineering` | `database-engineering`, `database-migrations`, `caching-performance`, `backend-security`, `backend-testing`, `async-background-processing`, `backend-observability` |
| **Python Django / DRF** (`django-drf`) | `django-drf-engineering` | `database-engineering`, `database-migrations`, `caching-performance`, `backend-security`, `backend-testing`, `async-background-processing`, `backend-observability` |
| **Go Microservices** (`go-microservice`) | `golang-backend-engineering` | `microservices-engineering`, `backend-architecture`, `backend-security`, `backend-testing`, `backend-observability`, `database-engineering` |
| **Java Spring Boot 3** (`springboot-enterprise`) | `springboot-engineering` | `microservices-engineering`, `backend-architecture`, `backend-security`, `backend-testing`, `database-engineering`, `database-migrations` |
| **Node.js / TypeScript** (`modern-ts-fullstack`) | `nodejs-backend-engineering` | `database-engineering`, `database-migrations`, `backend-security`, `backend-testing`, `api-design-principles`, `frontend-design`, `brandkit` |
| **Node.js / Express** (`mern`) | `nodejs-backend-engineering` | `database-engineering`, `backend-security`, `backend-testing`, `api-design-principles`, `frontend-design` |

---

## 5. Hardened Runtime & Evidence Integrity Architecture

The Orchestration Engine enforces strict safety and provenance guarantees across all agent executions:

```text
  Model Output
       │
       ▼
 ┌──────────────────────────────┐
 │  Artifact Integrity Manager  │ ──► Root containment check, symlink trap,
 │  (artifact-integrity-manager)│     protected path guard (.git, .env), SHA-256
 └──────────────┬───────────────┘
                │
                ▼
 ┌──────────────────────────────┐
 │      Execution Sandbox       │ ──► Shell-free spawn (shell: false), allowlisted
 │     (execution-sandbox)      │     binaries, env scrubbing, timeout & buffer cap
 └──────────────┬───────────────┘
                │
                ▼
 ┌──────────────────────────────┐
 │      Evidence Registry       │ ──► Cryptographic binding: Git Commit + Source Hash
 │     (evidence-registry)      │     Auto-invalidates test claims when source changes
 └──────────────┬───────────────┘     Quarantines mock evidence from production gates
                │
                ▼
 ┌──────────────────────────────┐
 │     Release Policy Engine    │ ──► Zero caller overrides. Pure evidence-driven
 │    (release-policy-engine)   │     evaluation across all 7 production gates
 └──────────────────────────────┘
```

1. **Artifact Path Containment:** Validates every generated file block against `projectDir`. Blocks path traversal (`../../`), writes to protected paths (`.git/`, `.env*`, `node_modules/`), and disallowed executable extensions (`.exe`, `.bat`, `.ps1`).
2. **Subprocess Isolation:** Commands execute shell-free (`shell: false`) with strict binary allowlisting (`npm`, `git`, `python`, `node`, `pytest`, `go`, `docker`). Sensitive credentials in `process.env` are automatically scrubbed.
3. **Cryptographic Source-Hash Binding:** Test execution evidence is bound to a deterministic SHA-256 tree hash of all project code files. If any file changes after tests run, evidence is immediately marked `stale: true`, halting the release gate.
4. **Mock Quarantine:** Mock outputs (`isMock: true`) are explicitly isolated and cannot satisfy real production release gates.
5. **Production Authority:** Project-local gate scores cannot authorize promotion. The production controller verifies independent acceptance, exact image/environment scope, an external operator signature, and authenticated runtime evidence before reporting an active release.
6. **Task DAG Concurrency & File Ownership:** Tasks are modeled as a Directed Acyclic Graph (DAG) with Kahn's topological sort. Tasks touching shared files are scheduled sequentially to prevent concurrent write collisions.
