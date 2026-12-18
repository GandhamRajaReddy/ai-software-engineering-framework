# Build a website from your coding editor

## What this workflow does

Open the product workspace in Codex, Claude Code, Antigravity, or GitHub Copilot and give its coding agent `AI_ENTRYPOINT.md` plus your problem statement. The native agent plans and builds the website using ASEF's existing skills and lifecycle. ASEF's local editor CLI tracks the stages, task dependencies, handoffs, selected skills, and actual command observations.

This mode uses the model session you already opened. ASEF does not call a second model provider or request an additional model API key. The editor's account usage, permissions, terminal, and browser capabilities remain those of that editor. Hosting credentials and application integrations are separate prerequisites when your product needs them.

## 1. Open the product, keep the framework separate

Use Node.js 22 or newer. Open the website/application folder, whether empty or already containing a project. Inspect existing instructions and changes before adding ASEF.

Clone ASEF alongside that folder, or use an existing reviewed checkout. From the product folder, for example:

```bash
git clone https://github.com/GandhamRajaReddy/ai-software-engineering-framework.git ../ai-software-engineering-framework
node ../ai-software-engineering-framework/bin/asef.js init . --editor
```

Use the actual checkout path when it differs. The initializer installs a pinned snapshot in `.asef/framework` and project-facing instruction bridges. It preserves application code and existing instructions; conflicts are reported instead of being resolved by silently replacing user content. Re-running the same installation is supported. Review an intentional framework upgrade separately rather than editing the installed snapshot.

The generated root `AI_ENTRYPOINT.md` identifies the installed framework. Editor artifacts and observations stay under `.asef/editor`; they are separate from the standalone controller's state and evidence. Initialization and host checks reject a workspace that contains standalone controller authority; use a separate development workspace.

You can also attach the original checkout's `AI_ENTRYPOINT.md` to the editor and ask the agent to initialize the currently open product. The agent must resolve both roots before writing. Opening ASEF itself is a framework-maintenance context; a new website needs a separately identified target folder.

### Fresh clone with tracked ASEF instructions

When Git already contains the generated entry point, four editor bridges and
both ignore blocks, use the reviewed framework revision intended for the project.
From a fresh checkout with no local installation, run

```bash
node ../ai-software-engineering-framework/bin/asef.js init . --editor --restore-instructions
git diff --exit-code
```

The explicit option verifies the generated entry point and managed blocks
and leaves project files untouched. Preserve LF line endings for generated
instructions. Review surrounding custom instructions and any additional
ignore rules before use. This creates a new local snapshot of the selected
revision. It cannot recover an earlier digest, workflow history, evidence
or approvals from the instruction files. Never discard existing local
state to start over. An interrupted installation still requires review.

## 2. Give the agent a concrete problem

Attach or mention the product's root `AI_ENTRYPOINT.md`, then use a prompt such as:

> Read AI_ENTRYPOINT.md and use ASEF editor mode to build this website in the current product workspace: a responsive portfolio for an independent photographer, with a project gallery, project detail pages, an about page, and an accessible contact form. Preserve existing work. Select the relevant skills, implement the complete agreed scope, run build, functional, browser, accessibility, and security checks, and prepare deployment instructions. Continue through the lifecycle; report concrete blockers and the actual deployment status.

Add your real constraints: existing stack, content, branding, user journeys, accessibility needs, integrations, data retention, authentication, and hosting target. If a form must deliver email or save data, say so; a decorative success message is not a working integration. If you want an actual deployment, identify the target and make its access available through the editor's permitted credential mechanism.

The agent should resolve routine implementation choices and proceed. Missing business requirements, unknown destinations, or unavailable access are appropriate clarification points; an ordinary stage boundary is not.

## 3. Start or resume

The following commands run from the product root. Save the original user problem in a UTF-8 file such as `problem.md`:

```bash
node .asef/framework/bin/asef.js editor start --dir . --problem-file problem.md --max-rework-cycles 3
node .asef/framework/bin/asef.js editor context --dir .
```

`--problem "..."` is an alternative to `--problem-file`; supply one. The command creates a workflow record, not application code. The native agent reads the returned context and performs the work.

After interruption, context compaction, or moving to another supported editor, use:

```bash
node .asef/framework/bin/asef.js editor status --dir .
node .asef/framework/bin/asef.js editor context --dir .
```

Read the current artifacts, task state, observations, blockers, and actual Git diff before continuing. Do not restart the workflow to erase failures or replace its rework allowance. Do not use `controller resume` for editor state. Legacy template-stage `pipeline start/advance/rollback` operations are retired; see [CLI migration](CLI_MIGRATION.md).

### Compact context without losing the objective

```bash
node .asef/framework/bin/asef.js editor context --dir . --budget-bytes 24000
```

This emits a bounded JSON context packet containing the original objective, current task, requirements reference, relevant source-file identities, selected mandatory guidance, and next action. Identical reference content is deduplicated and optional references can be omitted explicitly. If mandatory metadata and the complete objective do not fit, the command fails and reports the required size. Increase the budget; do not truncate requirements to force a fit.

References are not summaries of file contents. Read the complete requirement/acceptance document and necessary selected guidance before acting. A prior read can be reused only while its SHA-256 remains unchanged. The reported byte count covers the emitted packet, not subsequent file reads, the editor's model context, actual token usage, or vendor billing. No measured token-saving claim is made.

## 4. Select skills and complete the lifecycle

The context command returns this editor guide as mandatory guidance at every stage and resolves selected skills through the framework registry. Follow its editor-mode instructions, canonical artifact paths, and evidence boundaries when older lifecycle, persona, or skill text describes the standalone controller. Standalone lifecycle documents are optional reference. Templates are read-only examples: write their instantiated outputs under `.asef/editor/artifacts/`, never into the pinned framework. Use cohesive task scope rather than arbitrary line-count caps. Read selected skill files and the references needed for the task; do not load every skill into the prompt. To add relevant existing skills explicitly:

```bash
node .asef/framework/bin/asef.js editor context --dir . --skills frontend-design,webapp-testing
```

Choose IDs that actually exist and fit the task. The framework checks required skills and their dependencies; a missing or rejected skill is a blocker to investigate, not a reason to rename it or invent its contents.

Write these artifacts under `.asef/editor/artifacts/`:

| Stage | Required files | Engineering outcome |
| --- | --- | --- |
| 0 | `00_problem_statement.md` | Original objective, existing-project inventory, scope, constraints, assumptions, and open questions. |
| 1 | `01_requirements_spec.md` | Stable `REQ-*` IDs, acceptance cases, user journeys, errors, and non-functional expectations. |
| 2 | `02_tech_decision_record.md`, `02_architecture_spec.md`, `02_design_brief.md`, `architecture.json` | Justified stack, component/data boundaries, content and visual direction, responsive states, accessibility, and deployment assumptions. |
| 3 | `03_implementation_plan.md`, `tasks.json` | Dependency-ordered tasks with requirement mappings, files, checks, and actual skill IDs. |
| 4 | `04_patch_contract.md` | Implemented tasks, concrete changes, checks, and remaining issues. Application source lives in normal product paths. |
| 5 | `05_verification_report.md`, `verification.json` | Fresh recorded checks and explicit requirement mappings; failed and missing checks remain visible. |
| 6 | `06_deployment_plan.md` | Actual build output, configuration, target prerequisites, launch/deploy steps, health checks, supervision, and safe recovery. |
| 7 | `07_delivery_report.md` | Implemented scope, reproducible commands, evidence references, observed deployment status, limitations, and next inputs. |

The requirement and design documents should drive implementation. For a website, specify important routes, empty/loading/error states, content, breakpoints, keyboard behavior, validation, authentication boundaries where relevant, and the expected server/client behavior.

### Architecture admission and dynamic verification

Write `architecture.json` alongside the three stage 2 Markdown files. Record the user's exact constraints in the requirements first. Set `requiredStack` from a hard requirement, `existingStack` from the inspected manifests, and use JSON null for absent constraints. Pause on conflicts. Document preferences, rejected options, sources, migration approval and operational cost in the decision record. The CLI checks declared constraints and a limited set of dynamic keywords. Human review still matters for omissions and ambiguous language.

Inspect the registry shipped with the installed snapshot before selecting a profile.

```bash
node .asef/framework/bin/asef.js editor capabilities
```

This read-only command prints schema version 1. Each profile lists its stack, adapters, capabilities, services, environment, exclusions, deployment observer and check groups. Each adapter lists runtime prerequisites and report formats. The command describes support. It does not install dependencies, probe services or authorize a release.

| Profile | Scope | Required checks |
| --- | --- | --- |
| `static-site-v1` | Static files, browser, optional local or HTTPS static staging observation | Build manifest, functional tests, Playwright browser, axe, security |
| `python-react-postgres-single-host-v1` | Disposable loopback Django/DRF, React and PostgreSQL with authenticated sessions | Build manifest, pytest, Bandit, PostgreSQL journey, Django runtime, Playwright browser, axe and npm audit |
| `development-only` | A candidate stack with no matching integrated adapter set | Exploratory checks only. Stage 5 remains blocked |

At stage 1, translate hard dependencies from the problem into explicit lines in `01_requirements_spec.md`. Use comma-separated lowercase IDs. Keep the ordinary REQ identifiers and business descriptions.

```text
REQ-001: An authenticated buyer can add an item and retrieve it after reload.
Required capabilities: browser, api, authentication, postgres
Required services: django, postgres
```

These lines in the original goal and requirements accumulate. They cannot cancel one another. For example, adding `Required services: redis` prevents either integrated profile from passing admission. Preserve this constraint and choose development-only for a supported candidate until a matching adapter exists. Prose detection covers only some direct requests. Always record worker, queue, realtime, external integration and data-store requirements explicitly.

The architecture must declare exactly the selected profile's capabilities. Optional `requiredRegistryVersion` pins the exact integer schema version returned by the CLI. Omit it for existing snapshots. Unsupported versions and unknown profile IDs fail admission. Optional `requiredServices` adds service IDs. Optional `environment` pins the verification environment (`static-files` or `disposable-loopback`). Omission inherits the profile's dependencies. The registry owns `adapters`, `services`, `checks`, `evidence`, `registryVersion`, `productionQualified` and `deploymentObservation`. Do not put these output fields in architecture.json.

At stage 5, **every** check group needs a passing report of its declared kind. Formats within one group are alternatives. Two security groups require both reports. A Playwright test report cannot substitute for a browser report. The usual source, build-order, reviewed-case and freshness checks still apply. The planner's `editorSupport.profiles` lists candidates compatible with the selected stack and declared needs. It never authorizes standalone production execution.

To add an adapter, update `engine/registries/editor-capabilities.js`, implement its parser and invocation checks, and exercise real installed-product acceptance plus failing controls. Only the pinned framework defines adapters. Existing snapshots retain their original policy until explicitly upgraded.

For a read-only public page, use a decision such as

```json
{
  "schemaVersion": 1, "profile": "static-site-v1", "stack": "static",
  "existingStack": null, "requiredStack": null, "capabilities": ["browser"],
  "rationale": "Public read-only pages need no server mutations.",
  "operations": "Serve the generated files from the existing static host."
}
```

A reviewer contract remains a separate option at workflow start. A static declaration alone supplies no reviewer evidence.

For a dynamic project, compare at least two of `mern`, `modern-ts-fullstack`, `django-drf`, `fastapi-postgres`, `springboot-enterprise` and `go-microservice`. The stage 2 checkpoint records the evaluator's heuristic ranking. Supply explicit constraints and explain assumptions. A higher score does not authorize changing a required stack. Use `development-only` for a supported candidate without a matching verification profile. This permits implementation and exploratory checks but blocks stage 5. Never omit a capability to fit a profile.

Reviewer schema v1 covers a single authenticated quantity increment per journey. Example decision

```json
{
  "schemaVersion": 1,
  "profile": "python-react-postgres-single-host-v1",
  "stack": "django-drf",
  "existingStack": null,
  "requiredStack": "django-drf",
  "alternative": "fastapi-postgres",
  "rationale": "Django sessions and relational transactions fit this authenticated cart.",
  "tradeoff": "FastAPI fits Python inference too, but would require separate session integration.",
  "operations": "One Django service serves the React build and owns PostgreSQL migrations.",
  "constraints": {
    "needsAcid": true, "needsSeo": false, "needsStrictTypes": false,
    "expectedRps": 50, "hasComplexRelations": true, "aiIntegration": false, "teamSkills": ["python"]
  },
  "capabilities": ["browser", "api", "authentication", "postgres"],
  "journeys": [
    { "id": "REQ-001", "page": "/", "api": "/api/cart/", "table": "cart",
      "owner": "owner_id", "quantity": "quantity", "button": "add", "display": "count" }
  ]
}
```

Classify each remaining purely visual requirement in a `browserOnly` array and map it to a selected Playwright browser case. For each persistent requirement, declare a unique journey. The observer expects a same-origin page and GET/POST API, numeric JSON `quantity`, a button and output identified by `data-testid`, and at most one integer quantity row per owner in a public PostgreSQL table. Additional business rules need their own tests. Use development-only for incompatible contracts, multi-item carts, workers, payments or other unsupported operations.

For external review, the reviewer saves a separate JSON file outside the product tree before starting. The following contract binds the example above

```json
{
  "schemaVersion": 1,
  "profile": "python-react-postgres-single-host-v1",
  "requirementIds": ["REQ-001"],
  "journeys": [
    { "id": "REQ-001", "page": "/", "api": "/api/cart/", "table": "cart",
      "owner": "owner_id", "quantity": "quantity", "button": "add", "display": "count" }
  ]
}
```

Supply it on the first invocation

```bash
node .asef/framework/bin/asef.js editor start --problem-file problem.md --acceptance-contract /absolute/path/to/reviewed.json
```

Declare every requirement ID and include the same optional `browserOnly` list as in the decision. The CLI pins the contract path and digest. Stage 1 checks the exact ID set. Stage 2 and verification compare the profile, ordered journey declarations and browser-only assignments. Reopening a stage retains the original review contract. A changed external file invalidates the run. Use a separate reviewed run for an intentional change. Reviewers should protect their contract with separate filesystem permissions. The path and digest check cannot authenticate the author or prevent a workspace writer from forging local history. Without a reviewer, record self-review explicitly.

For the increment journey, render the initial nonnegative integer quantity and enable the reviewed button without changing either fixture account. The observer compares the displayed count and committed database value before clicking. The authenticated POST must return a JSON integer, update the display immediately and persist exactly one increment. A new browser context must retrieve and render that same count. These observations detect a premature write during page load and reject booleans masquerading as quantities. They sample the two fixture accounts at checkpoints and cannot rule out transient writes between samples.

### Reviewed state changes (reviewer schema v2)

Keep architecture.json at schema 1. Set the external reviewer contract to schema 2, include at least one transition journey and copy the ordered journeys into the architecture. Existing increment journeys may coexist. See tests/dynamic/booking.json in the repository for a complete example.

A transition can include `relatedTables` for a disposable fixture with multiple
tables. For each table, declare `table`, ordered `columns` and `states`. Supply one
initial row set followed by the expected rows after each step. For example,
the booking fixture starts with inventory `[[7,1]]` and an empty receipt table.
A successful reservation must leave inventory `[[7,0]]` and receipt `[[1,7]]`.
Keep the same row lists on denied requests, conflicts and reads.

Use at most eight distinct additional public tables, eight unique columns per
table and 32 rows per snapshot. Use short lowercase SQL identifiers (up to
63 characters) and public scalar fixture values only. The observer compares
the full projected rows, ignoring row order but counting duplicates. It checks
the primary and related tables in one read-only repeatable-read transaction
at each transition checkpoint and repeats related checks after reload and at
runtime. A mismatch fails the journey without recording actual row contents.
The signed reviewer digest binds the expected states. Use matching verifier
and editor versions. This checks committed outcomes at specific times and
cannot prove isolation between samples or replace concurrency and crash tests.
Never point these whole-table comparisons at a shared tenant.

Have a separate administrator install the independently reviewed JSON outside the product, for example at `/etc/asef/reviews/booking.json` with root ownership and mode 0444. All parent directories must be root-owned and protected against replacement. Use a canonical path. Run the editor unprivileged on Linux without sudo, privileged capabilities or access to administrator-controlled mounts. The file must contain only public fixture data. The reader rejects editor-owned files even if read-only. Alternatively a trusted Linux supervisor can supply a process-lifetime contract at `/proc/<pid>/fd/<fd>` using an asef-review memfd with write, grow, shrink and seal locks. The supervisor must stay alive through every status check. ASEF uses the system /usr/bin/python3 to check kernel seals. See tests/dynamic/review.py for the replay. The CI fixture verifies that a write fails on the sealed descriptor. It does not attest reviewer authorship, isolate the host interpreter or sign a verdict.

Each transition journey supplies `id`, `page`, `table`, `owner`, `column`, `display` and 4–32 ordered `steps`. Seed exactly one row per account. A step declares a unique `id`, actor (`anonymous`, `other`, `owner`), same-origin `api`, `method` (GET, POST, PUT, PATCH or DELETE), flat JSON `body` (empty object for GET), exact HTTP `status`, one response `field` and expected `equals`, plus the owner's column values `before` and `after`. Use safe integers, booleans or short alphanumeric tokens with underscores or hyphens. The page must provide the Django CSRF cookie for protected writes.

Include both anonymous and second-user denials (401 or 403), a successful change and a final owner GET returning the committed value. Errors and reads preserve state. Each step uses a fresh session context and checks both accounts. A fresh browser must read the final API and render the value in the reviewed test ID using scripts from the current build. Map the journey as `postgres:REQ-...` alongside its pytest and Playwright cases. The report retains ordered step IDs bound to both input digests. This checks one column and one sentinel per operation. It cannot establish multi-row atomicity, concurrent booking safety, hosted identity or production approval.

### Disposable service setup

Run migrations and serve the tested build and API on loopback using disposable fixtures. Use two different test owners with separate authenticated Django sessions. Seed the second quantity to a value distinct from the first and its expected increment. Give the separate PostgreSQL role `asef_reader` SELECT only on the fixture tables and columns `app, name, applied` of `public.django_migrations` in `asef_test`. Write a private, unlinked `.env.asef-test` (POSIX mode 0600) using a local fixture provisioner. Use one unquoted KEY=value per line for `HTTP_PORT`, `DB_PORT`, `OWNER_ID`, `SESSION_ID`, `OTHER_OWNER_ID`, `OTHER_SESSION_ID` and the reader's `DB_PASSWORD`. Never supply production data. The check changes the test owner's quantity. Reset fixtures between independent trials.

At stage 5, activate a trusted Python environment with pytest, pytest-json-report, Bandit, psycopg and Playwright Chromium. After the build, run the usual Playwright, axe and npm audit checks plus these checks, adapting the test and backend paths

```bash
mkdir -p test-results
node .asef/framework/bin/asef.js editor check --host-observation --kind test --report-format pytest-json --report test-results/pytest.json -- python -m pytest --json-report --json-report-file=test-results/pytest.json tests
node .asef/framework/bin/asef.js editor check --host-observation --kind security --report-format bandit-json -- python -m bandit -q -f json -r backend
node .asef/framework/bin/asef.js editor check --host-observation --kind browser --report-format postgres-journey-json -- python -I .asef/framework/engine/editor/postgres_journey.py
node .asef/framework/bin/asef.js editor check --host-observation --kind test --report-format django-runtime-json -- python -I .asef/framework/engine/editor/postgres_journey.py --runtime
```

Select all eight reports in the five check categories. Each persistent requirement needs passing pytest, Playwright browser, `api:REQ-...` and `postgres:REQ-...` references in its case list. The observer compares the other account’s authenticated GET and committed quantity before and after the mutation. It checks anonymous rejection, browser POST, a committed database delta, then a fresh browser context using the same authenticated session with a GET and rendered value. Both pages must load external scripts. Each observed successful script response must match a JavaScript digest from the latest build manifest. This supplies local host observations. The host, interpreter, application and operator remain trusted. This does not establish independent deployment identity, exhaustive tenant isolation, concurrency safety, recovery, HTTPS staging or production authorization.

New snapshots require the Django runtime check after the write probe. It checks the initial auth and sessions migration receipts, anonymous denial, and an authenticated GET against the committed owner row for every journey. This covers the two baseline migrations only. It cannot establish migration graph completeness or hosted runtime identity. Upgrading needs the reader grants above and a fresh verification mapping.

### JUnit XML observations

Use a direct pytest invocation with a fresh report under test-results. For example, from an activated environment run

```bash
node .asef/framework/bin/asef.js editor check --host-observation --kind test --report-format junit-xml --report test-results/junit.xml -- python -m pytest -q --junitxml=test-results/junit.xml tests
```

The bounded pytest xUnit2 subset requires timestamped suites with zero errors, failures and skips, exact counts, and unique self-closing cases with classname, name and duration. Case IDs use `junit:classname::name`. Extra XML elements, entity references and untimed suites fail closed. JUnit is supplemental for Django and an available functional format for unreviewed static checks. It does not replace the isolated runner for reviewed static profiles or qualify Java execution.

Request configuration by key and local destination only. Never request password values in chat. Use a secret manager for hosted services. Initialization appends Git and Docker exclusions. The editor checks the Git index for tracked environment files and selected staged credential patterns. Check nested ignore overrides, Dockerfile-specific contexts, templates, history, logs, screenshots and image contents separately. Rotate exposed values. Host checks can read local files.

### Task plan

Use `readyBatch` from full context for up to four eligible tasks. Each worker reads the task's own skills via `editor context --skills`. The bounded packet carries IDs and the serial `nextTask`. Use a single coordinator to assign each task once and checkpoint after joining workers. Serialize migrations. The scheduler checks declared paths, it cannot lock an editor's filesystem. Keep shared contracts fixed and run integrated checks on the joined tree. Use serial execution when the editor cannot isolate work.


A minimal `tasks.json` shape is:

```json
{
  "schemaVersion": 1,
  "requirements": ["REQ-001"],
  "tasks": [
    {
      "id": "TASK-001",
      "requirementIds": ["REQ-001"],
      "dependsOn": [],
      "files": ["src/app.js"],
      "checks": ["npm test"],
      "skills": ["frontend-design"],
      "status": "pending"
    }
  ]
}
```

Replace the example with the real product plan. Initially every task is pending. Select a task whose dependencies are complete, read its skills, implement it, and execute its checks. Submit completion through a checkpoint; do not directly edit its persisted completion status. Tasks should form cohesive, reviewable changes. Tasks that edit the same product file must have an explicit dependency order. Planned dependent edits are permitted; unrelated changes to a completed task's output invalidate its completion. An arbitrary line-count limit is not a quality gate. Implement deployment configuration and scripts during stage 4 so final verification covers those inputs.

### Stage checkpoint

Write a JSON record outside the pinned framework, for example `.asef/editor/checkpoint.json`:

```json
{
  "schemaVersion": 1,
  "stage": 0,
  "summary": "Recorded the requested portfolio scope and existing project inventory.",
  "blockers": []
}
```

Then advance using:

```bash
node .asef/framework/bin/asef.js editor checkpoint --dir . --record .asef/editor/checkpoint.json
node .asef/framework/bin/asef.js editor context --dir .
```

Use the actual current stage number and an accurate summary. Required artifacts must exist before a successful checkpoint. At stage 4, a record may additionally contain task updates:

```json
{
  "schemaVersion": 1,
  "stage": 4,
  "summary": "Implemented the gallery task and recorded its checks.",
  "blockers": [],
  "tasks": [
    {
      "id": "TASK-001",
      "status": "completed",
      "summary": "Implemented the agreed gallery behavior.",
      "observationIds": ["OBS-REPLACE-WITH-ACTUAL-RECORDED-ID"]
    }
  ]
}
```

Use only observation IDs returned by actual checks. A partial task checkpoint remains at implementation until all planned tasks are complete. Blockers keep the affected stage blocked; record a precise explanation rather than a guessed successful artifact.

## 5. Execute and record checks

The agent inspects the product manifest and creates meaningful tests appropriate to the product before final verification. The recorded website gate now requires supported machine-readable tool reports, as well as command success and source freshness. The base website adapters below combine with the dynamic checks described above. Do not substitute a fabricated JSON file or a no-op command for an unsupported tool.

| Kind | Report adapter | What ASEF validates |
| --- | --- | --- |
| Build | `build-files` | A nonempty freshly produced output tree; retained file paths, byte sizes, and SHA-256 identities; private development files and links rejected. |
| Test | `node-test-tap` or `playwright-json` | Actual reported case IDs, complete counts, successful outcomes, no skipped/failed/flaky cases. |
| Browser | `playwright-json` | Complete Playwright execution results and outcome counts; inspect test code to establish browser interactions and user-journey coverage. |
| Accessibility | `axe-json` | Actual rendered-page axe-core results with executed DOM nodes; violations and incomplete results block. Manual accessibility review remains separate. |
| Security | `npm-audit-json` | npm audit v2 dependency findings; all reported vulnerability severities block. Application authorization, input-handling, and runtime security need additional assertions/review. |

Examples assume that the product scripts exist and perform the stated work:

```bash
node .asef/framework/bin/asef.js editor check --dir . --kind build --host-observation --report-format build-files --report dist -- npm run build
# For a Vite app in frontend/ use its normal output directory instead.
node .asef/framework/bin/asef.js editor check --dir . --kind build --host-observation --report-format build-files --report frontend/dist -- npm --prefix frontend run build
node .asef/framework/bin/asef.js editor check --dir . --kind test --host-observation --report-format node-test-tap --report stdout -- node --test --test-reporter=tap tests/unit.test.js
node .asef/framework/bin/asef.js editor check --dir . --kind browser --host-observation --report-format playwright-json --report test-results/browser.json -- npm run test:browser
node .asef/framework/bin/asef.js editor check --dir . --kind accessibility --host-observation --report-format axe-json --report test-results/accessibility.json -- npm run test:a11y
node .asef/framework/bin/asef.js editor check --dir . --kind security --host-observation --report-format npm-audit-json --report stdout -- npm audit --json
```

Build observations also accept generated directories beneath a single
`frontend`, `client`, `web` or `ui` directory. The manifest records paths from
the project root. Independent acceptance still requires a matching approved
profile and output directory.

Configure Playwright's JSON reporter to write the full report, not only failures. Write actual `axe.run` results to the accessibility report. Report files must be under `test-results/`, `playwright-report/`, `coverage/`, or `.asef/editor/reports/`. Use `stdout` only when the command prints a complete unprefixed report. Supported build roots are `dist`, `build`, `out`, `.next`, `.nuxt`, `.output`, and `.svelte-kit`. Inputs and retained summaries have explicit size/case limits; an oversized or unsupported report blocks rather than being silently truncated.

Each check uses an allowed executable and argument array after `--`, with shell execution disabled. Do not combine pipelines or multiple commands into a shell string. A bounded `--timeout-ms` is available. Use the editor's permitted credential mechanism, not command arguments: common secret flags, authorization values, and credential-bearing URLs are rejected before dispatch. Secret-bearing structured reports are rejected rather than published as evidence. Timeout cleanup has a bounded grace period; uncertain cleanup or incomplete output cannot pass.

`--host-observation` acknowledges host execution under the native editor/caller's permissions. It is not Docker isolation or independent acceptance authority. A filtered child-process environment does not restrict filesystem access: commands can still read project files such as `.env`. Run trusted development commands in a workspace separate from standalone controller authority.

All five categories are mandatory. Missing browser tooling, an unsupported report adapter, an unfinished command, or a failed required check leaves verification blocked. Real browser tests should exercise important routes, interactions, viewport sizes, errors, and keyboard behavior. A native browser inspection is useful, but retain repeatable executable checks for the recorded gate.

### Reviewed static-site profile

Use `static-site-v1` for a product that can be served entirely from static files in `dist`, `build`, or `out`. The output must contain a root `index.html` and at most 256 supported public files. Server rendering, server-side APIs, and databases require separate qualification. The profile checks the declared contract and runner at `start` and the actual static artifact at verification.

A reviewer prepares the contract before implementation and maintains it in a directory outside the product workspace. Use separate OS permissions for the reviewer when the editor or its host commands are untrusted. The editor stores the contract path and digest. A changed or missing contract invalidates the evidence. To review a revised contract, preserve the prior run and start a new one in a clean workspace.

This example binds an exact greeting and the absence of an unpublished file to `REQ-001`. Replace the placeholder with the digest-pinned reference of the trusted, locally installed Node image approved by the reviewer.

```json
{
  "schemaVersion": 1,
  "profile": "static-site-v1",
  "buildDirectory": "dist",
  "runnerImage": "node@sha256:<64 lowercase hex characters>",
  "requirementIds": ["REQ-001"],
  "cases": [
    { "id": "AC-TITLE", "requirementId": "REQ-001", "file": "index.html", "assertion": "contains", "text": "<h1>Hello, world!</h1>" },
    { "id": "AC-UNPUBLISHED", "requirementId": "REQ-001", "file": "unpublished.html", "assertion": "absent" }
  ]
}
```

```bash
export ASEF_RUNNER_IMAGE='node@sha256:<reviewer-approved digest>'
node .asef/framework/bin/asef.js editor start --dir . --problem-file problem.md \
  --acceptance-contract /absolute/path/to/reviewed.json
node .asef/framework/bin/asef.js editor check --dir . --kind test --isolated \
  --report-format node-test-tap -- node --test tests/unit.test.js
```

The required IDs must exactly match the approved specification. Each requirement needs at least one positive `contains` assertion. The contract also needs a negative `excludes` or `absent` assertion. Paths are relative to the static output directory. Text assertions inspect bytes already bound to the build manifest. A missing file fails `contains` and `excludes`. Stage 5 retains the case outcomes and their contract, build, and source identities.

The Docker test command runs only Node’s built-in test runner using a bounded, read-only snapshot, a non-root UID, no network, and no host credential mounts. It excludes ASEF state and common private filenames. Keep all secrets and standalone controller data outside the product workspace. Tests must run without installing dependencies inside the container. Use the isolated TAP observation for the required `test` category and any corresponding test case or task references. Build, browser, accessibility, and npm audit observations still run on the host with explicit permission. Run those trusted commands on a disposable host for generated projects.

The reviewer’s assertions establish only the declared static file properties. Use browser assertions and independent review for behavior that file contents cannot demonstrate. The editor retains these results for delivery. Promotion authority stays with the standalone release controller.

### Requirement-to-case mapping

Use schema version 2 for `.asef/editor/artifacts/verification.json`. Map each requirement to actual passing `test` or `browser` case IDs returned in `observation.report.summary.cases`. Build-file names, a successful audit, or the presence of a requirement ID in source cannot satisfy functional requirement coverage.

```json
{
  "schemaVersion": 2,
  "requirements": [
    {
      "id": "REQ-001",
      "cases": [
        { "observationId": "OBS-ACTUAL-TEST-RECORD", "caseId": "node:TEST-001 greeting response" }
      ]
    }
  ],
  "checks": [
    { "kind": "build", "observationIds": ["OBS-ACTUAL-BUILD-RECORD"] },
    { "kind": "test", "observationIds": ["OBS-ACTUAL-TEST-RECORD"] },
    { "kind": "browser", "observationIds": ["OBS-ACTUAL-BROWSER-RECORD"] },
    { "kind": "accessibility", "observationIds": ["OBS-ACTUAL-AXE-RECORD"] },
    { "kind": "security", "observationIds": ["OBS-ACTUAL-AUDIT-RECORD"] }
  ]
}
```

These IDs are placeholders. Copy actual observation/case IDs from executed reports and inspect that their assertions exercise the requirement. A real test-runner report establishes structured recorded outcomes; it does not independently prove the meaning or completeness of the test. The native agent/user can author tests and local reports, so ordinary host evidence remains distinct from the production controller's independent acceptance authority.

### Freshness and migration

Records retain report digests and source identity. Missing or changed retained reports, empty results, inconsistent counts, skipped/flaky/failed cases, reused old timestamped reports, and changed build outputs cannot qualify delivery. A later failed attempt remains authoritative; deleting it cannot revive an older pass. Observations expire after 60 minutes and are rechecked after stage 5. Rerun the actual check to produce fresh evidence.

Source identity excludes dependency/cache directories, generated outputs, ASEF state, and private `.env` files except `.env.example`. The build adapter separately retains output-file identities and rechecks them. Neither is an externally attested deployed artifact.

Exit-only observations and old schema-v1 mappings remain historical development records; they do not satisfy the new gate. Existing pinned workspaces keep their installed version. To adopt this version, preserve the old run, review a fresh installation, rerun real checks with supported reports, and write a v2 mapping. Do not edit the pinned snapshot, silently upgrade its state, or relabel old receipts.

### Repair and reopen

A failed check should lead to diagnosis and repair within the original scope and retained rework limit. For example:

```bash
node .asef/framework/bin/asef.js editor reopen --dir . --stage 4 --reason "Browser acceptance exposed an invalid form submission path."
```

Resume implementation, fix the defect, and repeat affected checks. Do not change requirement meanings to match incorrect behavior. Do not delete failed records or edit internal workflow state to make a gate pass.

## 6. Prepare deployment and deliver

Stage 6 records deployment preparation and the handoff for configuration already implemented and verified. Provide the actual build output, target-specific configuration, environment-variable names, documented installation/run steps, health checks, monitoring needs, and a recovery procedure. If deployment preparation requires changing product source, configuration, or scripts, reopen stage 4 and repeat the affected checks before recording verification again. Record deployment as not performed when it was not performed.

Deploy the built website and its required application runtime. Keep `.asef/`, the framework checkout, Git metadata, and development records out of publicly served files and deployment bundles. Configure the product's build and hosting rules accordingly, and check the actual published file set.

### Observe a deployed static build

After completing stage 6, an operator can observe a running static staging site. Keep the reviewed contract outside the product directory. Use `local-staging` for a disposable HTTP origin at `127.0.0.1` or `[::1]`, or `https-staging` for a staged HTTPS origin. The contract contains explicit HTTP requirements, which can be a subset of the product's requirements. Each listed requirement needs a case. Browser-only journeys still need meaningful browser tests.

```json
{
  "schemaVersion": 1,
  "target": "local-staging",
  "origin": "http://127.0.0.1:4317",
  "requirementIds": ["REQ-008"],
  "cases": [
    { "id": "AC-HOME", "requirementId": "REQ-008", "path": "/", "status": 200, "bodyIncludes": "<main" },
    { "id": "AC-HEALTH", "requirementId": "REQ-008", "path": "/healthz", "status": 200, "bodyIncludes": "\"status\":\"ok\"" },
    { "id": "AC-MISSING", "requirementId": "REQ-008", "path": "/unpublished", "status": 404 }
  ]
}
```

```sh
node .asef/framework/bin/asef.js editor observe-deployment --dir . --contract /absolute/reviewed-staging.json
node .asef/framework/bin/asef.js editor status --dir .
```

The installed CLI compares every public file in the verified build manifest with the served bytes, verifies that the origin root serves the verified `index.html`, and checks MIME types for HTML, CSS, and JavaScript. Then it runs the contract's GET cases without following redirects. Success cases require a response-body assertion. Keep response markers specific to the agreed behavior, and leave credentials out of the contract. The observer sets a 30-second overall deadline and caps static manifests at 256 files.

A successful, current receipt reports `DEPLOYED_OBSERVED`. `deploymentObservationStatus` reports `NOT_DEPLOYED` when the latest attempt failed, expired, or belongs to an earlier build or workflow checkpoint. A failed observation exits nonzero and retains its outcomes in `.asef/editor/deployment-observation.json`. Each attempt replaces the latest local receipt. Retain its JSON output for qualification history. Receipts expire after 15 minutes. They describe what the editor host observed at a point in time and keep `productionQualified: false`. Use a separate trusted release controller for promotion and ongoing operations.

If the user has authorized an actual deployment and the target/access are available, the native editor may perform it using its permitted tools and the target's supported procedure. Check the running product's expected behavior and record the observed destination and release identity. If access is unavailable, complete useful local preparation and report the concrete deployment blocker. Do not invent a live URL or a successful release.

A static, React, Next.js, or database-backed website built in editor mode is not automatically qualified by ASEF's standalone `node-http-single-host-v1` profile. That controller remains limited to the separately documented stateless Node HTTP/Linux Docker boundary, with its own capability contract, witness, immutable-image acceptance, and independent operator approval. See [the production runbook](06_DEPLOYMENT.md).

The final response should state what was built, where it lives, the actual checks and their limits, how to run/deploy it, whether deployment was observed, and what remains blocked. A completed editor handoff is not a signed production release.

## Platform integration and qualification scope

The initializer uses project instruction bridges rather than assuming a repository filename is automatically recognized everywhere. Existing project instructions remain in force.

- **Codex:** the project `AGENTS.md` bridge points to ASEF's entry point. See [official AGENTS.md guidance](https://developers.openai.com/codex/guides/agents-md).
- **Claude Code:** a `CLAUDE.md` import uses `@AI_ENTRYPOINT.md`. Imported paths resolve from that file. See [official project-memory guidance](https://code.claude.com/docs/en/memory).
- **GitHub Copilot:** `.github/copilot-instructions.md` is a small Markdown link into the same project entry point, not a separate workflow. Existing instructions are preserved. Support varies by Copilot surface; verify the file appears in the client's references. See [official repository instructions](https://docs.github.com/en/copilot/how-tos/copilot-in-your-ide/customize-copilot/configure-custom-instructions/add-repository-instructions-in-your-ide).
- **Antigravity:** `GEMINI.md`/`AGENTS.md` are documented project instructions. Its inline include syntax is `@[label](path)`; bare `@filename` is a reference. New native customizations use `.agents/`; `.agent/` is legacy-compatible. `.antigravityrules` is not a documented current discovery mechanism. See [rules](https://antigravity.google/docs/rules/) and [discovery](https://antigravity.google/docs/customization-discovery/).

If automatic loading is unavailable in a specific client/version, explicitly attach the root `AI_ENTRYPOINT.md` and ask the coding agent to read it and follow the editor workflow. Confirm what the client actually loaded; attaching a file does not grant terminal or deployment access.

CLI/bootstrap tests establish the generated files and local workflow behavior. They do not establish that a real Codex, Claude Code, Antigravity, or GitHub Copilot session has completed a website. That requires a retained trial in the actual editor, including its real browser/tool behavior and the generated product's acceptance results. Use the [native-editor qualification procedure](EDITOR_QUALIFICATION.md); a local coding-tool specimen does not establish a vendor-wide reliability rate.

### Credential boundaries (ASEF-108)

Installation and subsequent verification inspect current Git index blobs, including
binary-marked files. Verification also blocks unignored local environment and
ASEF state files exposed by nested Git rules. The scanner recognizes private key
headers, common credential-bearing database and broker URLs, GitHub tokens and
AWS access key IDs. Matching build paths or bytes and raw reports fail collection.
Matching retained output streams are discarded and the observation fails. Remove
the original tool output securely and rotate any exposed secret at its provider.
Encoded content, arbitrary passwords, Git history, external transcripts, image
layers, ignored files and secrets written directly by product code remain outside
this pattern check. Use a restricted build context and separate history and image scans.

Before using real credentials or preparing a release, run the separate
`node .asef/framework/bin/asef.js editor audit-history --dir .` from a trusted,
full local Git clone with at least one commit. This read-only check covers the
whole repository, even when started in a subdirectory. It applies the same
patterns to raw objects reachable from HEAD and local refs, including deleted
blobs, commit messages and annotated tags. It returns counts only. A match
or incomplete scan exits nonzero. Investigate locally and rotate or revoke
any affected keys. Never paste the matching bytes into a ticket or chat.

The scanner rejects shallow clones and limits traversal to 100,000 objects,
16 MiB per object and 512 MiB total with a two-minute Git command budget.
Use a dedicated scanner for larger repositories. Reflog-only and unreachable
objects, unmaterialized LFS content, submodule repositories and unfetched
refs need separate review. A clean result grants no release approval.

A trusted POSIX supervisor can use `withServiceSecrets` from
`engine/qualification/service-secrets.js`. Give each service a private 0700
directory outside the product on an ephemeral filesystem under a separate account.
Pass the service's exact key names, a trusted resolver returning Buffers, and a
trusted runner. The runner receives only the corresponding file paths. Mount only
those files read-only and await service shutdown before returning.

```js
await withServiceSecrets({
  directory, projectDir, names: ['DB_PASSWORD'],
  resolve: name => vault.readBytes(name),
  run: files => superviseDatabaseClient(files.DB_PASSWORD)
})
```

The helper removes temporary files on completion or exception. Restrict same-user
access, clean up after host termination and revoke credentials at the provider.
Deleting a file cannot invalidate a copied value or open handle. The helper
does not grant approval or implement vault administration.

### Optional native batch adapter (ASEF-110)

At stage 4, a trusted client can import `dispatchEditorBatch` from the pinned
`engine/editor/workflow.js`. Use the ordinary `nextTask` flow when there is no
adapter. The API dispatches the current DAG batch serially unless the adapter
explicitly supports parallel execution and separate workspaces.

```js
const proposal = await dispatchEditorBatch(projectDir, {
  client: { parallel: supportsParallel, isolatedWorkspaces: supportsIsolation },
  timeoutMs: 300000,
  async run({ lease, binding, task, contract, files }, signal, report, readSkill) {
    const guidance = task.skillManifest.map(({ dir }) => ({ id: dir, text: readSkill(dir) }))
    const updated = await isolatedClient.edit({ task, contract, files, guidance }, signal)
    return { lease, binding, id: task.id, files: updated }
  }
})
```

The fourth callback argument resolves an exact skill ID from the screened
snapshot for that task, including transitive dependencies. The manifest lists
IDs in dependency order and binds their SHA-256 digests to the dispatch.
Use the reader within the adapter call, before abort. Each task permits up to
64 successful reads totaling at most 1 MiB. Repeated reads count again.
Existing adapters can omit this argument. In the local dispatch record,
`skillReads` lists IDs, digests and UTF-8 byte counts, including reads before
a failed edit. An empty list means no retrieval through this API. Reading a
skill does not prove the model followed it. These bytes are separate from
the initial payload size and from client-reported token usage.

Each worker gets a separate virtual workspace of declared UTF-8 files. Null
means a new file. Return the complete map of owned files as text. No extra
paths, binary data, hidden files or deletions are accepted. The batch allows
128 files, 1 MiB per file and 8 MiB total per direction. Keep shared API
definitions in the versioned architecture spec. Its bytes, the workflow,
source and task skill bundles contribute to the binding. The adapter must
isolate native tools from the real checkout, restrict their network access
and terminate workers on abort. A JavaScript callback alone provides no OS sandbox.

A single dispatch lock covers proposal generation. The coordinator checks for
staleness before returning a deterministic merged proposal. Under exclusive
checkout ownership, review and apply it only against the same unchanged base.
Discard it if the checkout changed. Run task checks, checkpoint the outputs
and repeat integrated verification. The dispatch record in
`.asef/editor/dispatch-<lease>.json` records timing, outcomes and hashes only.
An interrupted process may leave a lock without a result. Inspect ownership
before recovery. A proposal grants no checkpoint, acceptance or release status.
Live client concurrency and skill adherence still require client trials.
