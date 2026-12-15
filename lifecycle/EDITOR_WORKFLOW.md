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
| 2 | `02_tech_decision_record.md`, `02_architecture_spec.md`, `02_design_brief.md` | Justified stack, component/data boundaries, content and visual direction, responsive states, accessibility, and deployment assumptions. |
| 3 | `03_implementation_plan.md`, `tasks.json` | Dependency-ordered tasks with requirement mappings, files, checks, and actual skill IDs. |
| 4 | `04_patch_contract.md` | Implemented tasks, concrete changes, checks, and remaining issues. Application source lives in normal product paths. |
| 5 | `05_verification_report.md`, `verification.json` | Fresh recorded checks and explicit requirement mappings; failed and missing checks remain visible. |
| 6 | `06_deployment_plan.md` | Actual build output, configuration, target prerequisites, launch/deploy steps, health checks, supervision, and safe recovery. |
| 7 | `07_delivery_report.md` | Implemented scope, reproducible commands, evidence references, observed deployment status, limitations, and next inputs. |

The requirement and design documents should drive implementation. For a website, specify important routes, empty/loading/error states, content, breakpoints, keyboard behavior, validation, authentication boundaries where relevant, and the expected server/client behavior.

### Task plan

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

The agent inspects the product manifest and creates meaningful tests appropriate to the product before final verification. The recorded website gate now requires supported machine-readable tool reports, as well as command success and source freshness. The initial adapters qualify the Node/JavaScript website toolchain below; other stacks need adapters for their real report formats. Do not substitute a fabricated JSON file or a no-op command for an unsupported tool.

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
node .asef/framework/bin/asef.js editor check --dir . --kind test --host-observation --report-format node-test-tap --report stdout -- node --test --test-reporter=tap tests/unit.test.js
node .asef/framework/bin/asef.js editor check --dir . --kind browser --host-observation --report-format playwright-json --report test-results/browser.json -- npm run test:browser
node .asef/framework/bin/asef.js editor check --dir . --kind accessibility --host-observation --report-format axe-json --report test-results/accessibility.json -- npm run test:a11y
node .asef/framework/bin/asef.js editor check --dir . --kind security --host-observation --report-format npm-audit-json --report stdout -- npm audit --json
```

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
