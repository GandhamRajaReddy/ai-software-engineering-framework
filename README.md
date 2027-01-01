# AI Software Engineering Framework (ASEF)

**Open your product in a coding editor, give its agent `AI_ENTRYPOINT.md` and a problem statement, and use ASEF to organize the work from requirements to implementation, verification, and deployment handoff.**

[![CI](https://github.com/GandhamRajaReddy/ai-software-engineering-framework/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/GandhamRajaReddy/ai-software-engineering-framework/actions/workflows/ci.yml)
[![Package qualification](https://github.com/GandhamRajaReddy/ai-software-engineering-framework/actions/workflows/release-gate.yml/badge.svg?branch=main)](https://github.com/GandhamRajaReddy/ai-software-engineering-framework/actions/workflows/release-gate.yml)

ASEF connects lifecycle guidance, specialist skills, templates, task dependencies, and verification records. Its editor workflow uses your existing Codex, Claude Code, Antigravity, or GitHub Copilot agent. Its separate standalone controller provides a more narrowly qualified execution and production-release path.

No framework can guarantee zero bugs or turn every possible statement into a production-ready system. ASEF should build and verify the supported scope, retain failures, and report missing requirements or capabilities honestly.

See the [engineering qualification record](lifecycle/ENGINEERING_EVIDENCE.md) for tested revisions, recovery checks and remaining deployment gates.

## Start in your website project

Use Node.js 22 or newer and a coding session with filesystem and terminal access.

1. Open the folder containing the website you want to build or change. It can be an empty product folder or an existing application.
2. Clone ASEF alongside it, or reuse an existing reviewed checkout.
3. Initialize editor mode from the product folder:

```bash
git clone https://github.com/GandhamRajaReddy/ai-software-engineering-framework.git ../ai-software-engineering-framework
node ../ai-software-engineering-framework/bin/asef.js init . --editor
```

4. Attach or mention the generated root **`AI_ENTRYPOINT.md`** in Codex, Claude Code, Antigravity, or GitHub Copilot and provide your problem statement:

> Read AI_ENTRYPOINT.md and use ASEF editor mode to build this website in the current workspace: [your users, features, content, design direction, constraints, and hosting target]. Inspect existing code and preserve unrelated work. Select the relevant skills, implement the agreed features, run the build, functional, browser, accessibility, and security checks, and prepare deployment. Continue through the lifecycle and report real blockers and actual deployment status.

The agent can perform initialization itself when you attach the checkout's entry point and the target project is clear. It must identify the product and framework roots first. If you opened ASEF itself, identify a separate product target; do not build the website over the framework's source.

**No additional ASEF model API key is needed for editor mode.** The native editor agent does the generation using your existing session. Application integrations and hosting still need their own configuration/access where required.

[Complete editor workflow and command reference](lifecycle/EDITOR_WORKFLOW.md)

### Dynamic applications

The [architecture gate and local dynamic profile](lifecycle/EDITOR_WORKFLOW.md#architecture-admission-and-dynamic-verification) require a stack decision before implementation. A disposable React, Django REST Framework and PostgreSQL cart replay exercises one authenticated increment, rejects both a simulated write and a write credited to another buyer, and checks persistence after reload. A predeclared external contract pins the fixture requirements. Other stack candidates can be developed with explicit verification limits. Dynamic deployment qualification remains open.

To reproduce the local trial on Linux with Docker, Node 22+ and Python 3.12, activate a clean virtual environment outside the checkout and run

```bash
python -m pip install -r tests/dynamic/requirements.txt
python -m playwright install chromium
npx --yes playwright@1.66.0 install chromium
npm run test:dynamic
```

The trial installs fixture packages in a temporary directory, starts a disposable PostgreSQL 16 container on loopback and removes the runtime on exit. It uses system Chromium when available. No real database credentials are needed. The trial runs API tests, Bandit and npm audit concurrently. It retains attempt identities, outcomes and observed check overlap under `editor-qualification-results/cart-*.json`. This replay does not exercise concurrent native editor agents.

## What gets installed

| Product path | Purpose |
| --- | --- |
| `.gitignore`, `.dockerignore` | Preserve previous rules and append exclusions for local configuration and ASEF state. |
| `AI_ENTRYPOINT.md` | Project entry point pointing to the pinned ASEF snapshot. |
| `AGENTS.md`, `CLAUDE.md`, `GEMINI.md`, `.github/copilot-instructions.md` | Small project instruction bridges. Existing instructions are preserved; conflicts are reported. |
| `.asef/framework/` | Pinned framework tools, lifecycle, contracts, skills, and resources. |
| `.asef/editor/` | Separate editor workflow state, checkpoints, task handoffs, and command observations. |
| `.asef/editor/artifacts/` | The product's requirements, architecture/design, plan, verification, deployment, and delivery documents. |

The initializer does not replace the application's source, package manifest, Git history, or controller authority. Repeated installation is checked rather than silently overwriting a modified snapshot. Legacy `asef init <target>` remains a separate scaffolding operation; use `--editor` for this workflow.

## How the editor orchestrates a build

The native agent performs the work; the CLI reports and validates progress. It does not start a hidden second model session.

| Stage | Outcome |
| --- | --- |
| Problem | Original objective, existing-project inventory, constraints, assumptions, and missing inputs. |
| Requirements | Stable requirement IDs, user journeys, acceptance cases, and measurable expectations. |
| Architecture and design | Stack decisions, component/data boundaries, visual direction, responsive layouts, and accessibility. |
| Plan | Dependency-ordered tasks with files, checks, requirement mappings, and selected skill IDs. |
| Implementation | Working product changes, meaningful tests, and recorded task completion. |
| Verification | Actual build, functional, browser, accessibility, and security checks tied to the source and requirements. |
| Deployment preparation | Build output, configuration, target prerequisites, deployment/recovery instructions, and real access blockers. |
| Delivery | Product paths, reproducible commands, evidence references, observed deployment status, and limitations. |

The agent obtains current-stage context, reads the selected skills, executes ready tasks, records results, and continues. Failed checks return to bounded repair. A conversation interruption can resume from persisted artifacts and the actual working tree.

From the product root:

```bash
# Save the original problem in problem.md first.
node .asef/framework/bin/asef.js editor start --dir . --problem-file problem.md
node .asef/framework/bin/asef.js editor context --dir .

# Resume an existing editor workflow.
node .asef/framework/bin/asef.js editor status --dir .
node .asef/framework/bin/asef.js editor context --dir .
```

Use the [editor guide](lifecycle/EDITOR_WORKFLOW.md) for task schemas, `checkpoint`, `reopen`, and `check --host-observation`. Use `asef controller` only for retained standalone runs. Legacy template-stage `pipeline start`, `advance`, and `rollback` commands are retired; see [CLI migration](lifecycle/CLI_MIGRATION.md).

### Keep context focused

`editor context --dir . --budget-bytes 24000` emits a bounded context packet with the original objective, current task, requirement references, selected guidance, file hashes, and next action. Identical reference content is deduplicated. Optional references are omitted explicitly before mandatory input; an insufficient budget fails without truncating the goal. Read the complete required files before acting. Reuse a previous read only while its hash is unchanged.

The budget bounds ASEF's printed JSON, not the editor's model context, token allowance, or bill. Native token and cost telemetry remain unavailable unless the editor exposes them. See [context and report contracts](lifecycle/EDITOR_WORKFLOW.md).

### Website quality is part of the work

A website needs working routes, navigation, forms, useful loading/empty/error states, responsive layouts, keyboard access, and actual integration behavior where specified. The agent should exercise those behaviors in a real browser and create repeatable checks. It should prepare appropriate security checks for the product and its dependencies.

All five editor check categories—build, test, browser, accessibility, and security—must have fresh passing observations with validated tool reports before the verification stage advances. Verification schema v2 maps every requirement to actual executed test-case IDs. The initial adapters cover Node TAP, Playwright JSON, axe-core JSON, npm audit JSON, and observed build-output manifests. Empty, failed, skipped, malformed, stale, or modified results cannot qualify. Other stacks need an adapter for their actual reports; a category label or exit code alone is insufficient. Report validation establishes recorded execution and outcome structure, not independent proof of assertion quality or arbitrary semantic completeness. Inspect the tests and their scope.

For a static site, select `static-site-v1` by starting with `--acceptance-contract /absolute/path/to/reviewed.json`. The reviewer defines the checks before implementation. ASEF admits the scoped profile only with its pinned local Docker image, runs the required Node test observation in that image, and evaluates the reviewer’s assertions against the verified build. The [reviewed static-site profile](lifecycle/EDITOR_WORKFLOW.md#reviewed-static-site-profile) explains the contract and which checks still run on the host.

Editor evidence covers the checks performed in the selected workflow. Server-rendered and database-backed products require their own qualification. Production promotion uses the separate standalone controller.

## Choose the execution mode explicitly

| | Editor workflow | Standalone controller |
| --- | --- | --- |
| Generation | Native coding editor agent | ASEF's configured model-provider adapter |
| Start | Attach `AI_ENTRYPOINT.md`; `init --editor`, then `editor start` | `asef create` in a fresh workspace |
| Resume | `editor status` and `editor context` | `controller resume` |
| Skills | Current-stage/task bundle read by the editor agent | Required skill bundle attached to controller execution |
| State and observations | `.asef/editor`; explicit host observations and opt-in isolated Node tests | Controller-owned lifecycle, budget, task, test, and release authority |
| Production claim | Requires actual target qualification and release evidence; editor completion alone is insufficient | Only the explicitly supported profile, exact artifact acceptance, and authenticated approval |

For editor use, the product's platform bridges make the entry point discoverable. Current conventions include Codex `AGENTS.md`, Claude's `CLAUDE.md` imports, Antigravity `AGENTS.md`/`GEMINI.md`, and GitHub Copilot `.github/copilot-instructions.md`. If automatic loading is unavailable, explicitly attach the entry point. CLI tests do not establish that a particular vendor editor has completed a live website build; retain real editor trials separately. See the [platform references and limits](lifecycle/EDITOR_WORKFLOW.md#platform-integration-and-qualification-scope).

## Standalone production qualification boundary

The supported release-controller profile is **`node-http-single-host-v1`**: a stateless Node.js HTTP service using built-in modules on one trusted Linux Docker host. The broader skill catalog is engineering guidance, not qualification for every stack.

The production controller requires an operator-reviewed capability contract, independently checkpointed execution budgets, isolated verification, acceptance against the exact immutable image, and a separate Ed25519 operator approval. Unknown scope, missing authority, stale evidence, and uncertain outcomes block execution or release.

Database-backed generated products, package installation inside the supported runtime, runtime-secret injection, outbound API dependencies, and distributed scheduling remain outside this profile. Ingress/TLS and host operations need their own configuration and evidence. Live-model reliability and externally operated staging/production are separate qualification results.

- [Production contract, approval, deployment, and migration](lifecycle/06_DEPLOYMENT.md)
- [Structured capability admission](lifecycle/PRODUCTION_CAPABILITY_ADMISSION.md)
- [Independent execution-budget witness](lifecycle/EXTERNAL_BUDGET_CHECKPOINT.md)
- [Executable CLI requirement traceability](lifecycle/EXECUTABLE_REQUIREMENT_TRACEABILITY.md)
- [Release supervision and restoration](lifecycle/OPERATIONS_SUPERVISION.md)
- [Standalone orchestration engine](lifecycle/ORCHESTRATION_ENGINE.md)
- [CLI migration and retired commands](lifecycle/CLI_MIGRATION.md)

### Standalone simulation

With Docker and the trusted runner image available, a simulation exercises the separate controller without provider credentials:

```bash
export ASEF_RUNNER_IMAGE=node@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070
docker pull "$ASEF_RUNNER_IMAGE"
node bin/asef.js create --dir ./simulation-workspace --backend mock --target none \
  --problem "Build a minimal Node.js HTTP JSON API with health checks"
```

Mock results remain quarantined and cannot authorize production. Configure the real provider, reviewed contract, witness, operator identity, and isolated runner according to the production runbook before using the controller for a live trial.

### Local open-weight model (no paid inference API)

The standalone controller supports explicitly selected Ollama inference on a
trusted local host with a pinned model digest, zero API rates and no cloud/mock
fallback. Qwen3.6-35B-A3B is the recommended first candidate; it requires
real-model qualification on the operator's hardware. See the
[local inference setup and qualification guide](lifecycle/LOCAL_MODEL_INFERENCE.md).

### Qualify a real model-generated product

`asef qualify` uses an exact SHA-256-pinned package and budgeted configuration. It retains provider/model identity, usage, attempts, failures, acceptance, and release observations. The candidate stops at the independent operator approval boundary.

```bash
asef qualify --config /secure/qualification.json --preflight
asef qualify --config /secure/qualification.json
# Independently review/sign, submit approval, and resume with the trial's installed CLI.
asef qualify --config /secure/qualification.json --collect
```

Follow [LIVE_MODEL_QUALIFICATION.md](lifecycle/LIVE_MODEL_QUALIFICATION.md). A deterministic fixture or one successful trial does not establish reliability across arbitrary products. Publish failed and blocked trials as well as successful ones.

## Existing skills and resources

The [skill catalog](skills/) includes frontend design, responsive/UI guidance, browser testing, backend architecture, API contracts, security, databases, migrations, observability, reliability, and stack-specific engineering. The registry resolves requested skills and dependencies and screens required bundles before use. The agent should select the relevant bundle for the product and task, then read the actual instructions.

Useful starting areas:

- Frontend and interaction: [frontend design](skills/frontend-design/SKILL.md), [design taste](skills/design-taste-frontend/SKILL.md), [web design guidelines](skills/web-design-guidelines/SKILL.md).
- Product verification: [webapp testing](skills/webapp-testing/SKILL.md), [verification before completion](skills/verification-before-completion/SKILL.md), [API contract testing](skills/api-contract-testing/SKILL.md).
- Backend and data: [backend architecture](skills/backend-architecture/SKILL.md), [database engineering](skills/database-engineering/SKILL.md), [backend security](skills/backend-security/SKILL.md), and the stack-specific skill folders.
- Optional integrations: [tool integration guides](resources/tool_integrations/), [senior development tools](resources/senior_dev_tools/), [public API catalog](resources/public_apis/), and [model-provider resources](resources/free_llm_apis/).

Inspect current upstream documentation, licenses, access requirements, and the local script before using an optional integration. A resource listing does not provision credentials, install a service, or grant permission to contact it.

The bundled `scan-skill` scanner performs configured local pattern checks. It complements dependency, application, browser, and runtime security testing; it does not establish the absence of every vulnerability.

## Develop or verify ASEF itself

Run these from the framework checkout, not as substitutes for the generated product's tests:

```bash
npm ci
npm run lint
npm test
npm run test:package
```

Docker-qualified checks require the documented runner/runtime prerequisites:

```bash
npm run test:isolation
npm run test:production
```

See the [native-editor qualification procedure](lifecycle/EDITOR_QUALIFICATION.md), [contribution guide](CONTRIBUTING.md), [security policy](SECURITY.md), [release process](lifecycle/RELEASE_PROCESS.md), and [verification report](05_verification_report.md), required [CI workflow](.github/workflows/ci.yml), and [package qualification](.github/workflows/release-gate.yml). Repository governance is documented in [GITHUB_GOVERNANCE.md](lifecycle/GITHUB_GOVERNANCE.md); a committed ruleset file does not by itself activate the GitHub setting.

## Repository map

| Path | Responsibility |
| --- | --- |
| `AI_ENTRYPOINT.md` | Resolve the product/framework roots and start the appropriate workflow. |
| `bin/`, `cli/`, `engine/` | CLI, editor coordination, standalone control plane, and release runtime. |
| `lifecycle/`, `contracts/` | Procedures, schemas, and handoff templates. |
| `agents/`, `skills/` | Engineering roles and selectively loaded reusable guidance. |
| `resources/` | Optional integration and tool references. |
| `operations/` | Explicitly installed operational supervision examples. |
| `tests/`, `benchmarks/`, `examples/` | Framework tests, controlled benchmarks, and reference applications. |

License: [MIT](LICENSE). Maintainer: [Gandham Raja Reddy](https://github.com/GandhamRajaReddy).
