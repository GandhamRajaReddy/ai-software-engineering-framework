# The ASEF Orchestration Engine

> **Control Plane:** `engine/` modular subsystem (`cli/orchestration-engine.js` compatibility facade)  
> **CLI Interface:** `asef create`, `asef benchmark`, `asef pipeline <command>`  
> **Support:** Isolated Node.js generation and verification, plus trusted fixture benchmarks

The **Orchestration Engine** is the central nervous system of the AI Software Engineering Framework. It connects the disparate skills, specialist agents, contract templates, and verification gates into a single development lifecycle.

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
| **06** | `05_verification_report.md` | `DevOps Engineer` | `production-deployment-gate` | Multi-stage Docker build, non-root user, `/healthz` | `Dockerfile`, `docker-compose.yml` |
| **07** | All Prior Artifacts | `Release Manager` | `production-deployment-gate` | `cli/release-policy-engine.js` (100/100 required, zero overrides) | `07_release_manifest.md` |

---

## 3. CLI Workflow Commands

### 1. Start a New Lifecycle Run
```bash
node bin/asef.js pipeline start --problem "Build an autonomous AI agent for database monitoring" --stack "fastapi-postgres"
```
- Initializes the state machine at Stage 0.
- Scaffolds starter artifacts.
- Outputs the targeted prompt handoff for the incoming agent.

### 2. Advance to the Next Stage
```bash
node bin/asef.js pipeline advance
```
- Evaluates the exit gates of the current stage.
- If gate criteria fail, prints actionable remediation tasks and **blocks progression**.
- If gate criteria pass, transitions to Stage N+1, updates `ACTIVE_PIPELINE.md`, and prints the next agent's instructions.

### 3. Check Live Pipeline Status
```bash
node bin/asef.js pipeline status
```
- Prints the active stage, assigned agent persona, and stage breakdown.
- Auto-generates a living Mermaid diagram in `ACTIVE_PIPELINE.md`.

### 4. Safely Rollback to an Earlier Stage
```bash
node bin/asef.js pipeline rollback 2
```
- Reverts to Stage 2 (`02_ARCHITECTURE`) if tests fail or assumptions require architectural re-evaluation.
- Resets downstream stages to `PENDING` to prevent stale contract execution.

### 5. Isolated Generation and Verification

Configure a trusted Node Docker image by digest as described in the repository README.

```bash
node bin/asef.js create --dir ./product --problem "Build a minimal Node.js HTTP API" --target none
node bin/asef.js benchmark --backend mock --suite all
```

The controller snapshots the source for each isolated test command. Host state and credentials stay outside that snapshot. The runner uses an unprivileged container, a read-only source mount, a private network namespace with no external network, and disposable scratch storage. The verified workspace can be inspected locally. Staging and production remain blocked until a persistent deployment adapter and an independent acceptance authority can attest the same artifact.

The local JSON journal supports crash recovery. PostgreSQL preserves serialized event records for hash verification, but distributed scheduling remains unsupported until task leases and task state are authoritative in SQL. Historical SQL rows without serialized events require recovery from intact JSONL history.

### 6. Checkpoint Pause, Approval & Resume
```bash
node bin/asef.js pipeline pause
node bin/asef.js pipeline approve <approvalId> [--approver <operator>] [--token <hmac>]
node bin/asef.js pipeline resume
```
- Safely checkpoints in-flight state at `PAUSED` or `BLOCKED`, enforces separation-of-duties (`author !== verifier !== approver`) plus optional HMAC-SHA256 operator tokens (`ASEF_APPROVAL_SECRET`) with expiry scoping in `.asef/approvals.json`, and reconciles crashed snapshots directly from `.asef/events.jsonl` before resuming.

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
5. **Zero-Override Release Policy:** Gates cannot be bypassed by caller parameters. Every release requires physical, fresh, verified evidence.
6. **Task DAG Concurrency & File Ownership:** Tasks are modeled as a Directed Acyclic Graph (DAG) with Kahn's topological sort. Tasks touching shared files are scheduled sequentially to prevent concurrent write collisions.
