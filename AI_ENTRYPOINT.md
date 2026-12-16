# ASEF entry point: build the user's product

Use this entry point in a coding session with access to the target project's files and terminal. The native Codex, Claude Code, Antigravity, or GitHub Copilot agent performs the engineering work. ASEF supplies the lifecycle, selected skills, durable handoffs, and recorded checks. Editor mode does not require a second model-provider API key.

## 1. Establish the two roots before writing

- **Product root:** the website/application workspace the user wants to build or change. Inspect its instructions, Git state, manifests, and existing code. Preserve unrelated work and the user's stack constraints.
- **Framework root:** the ASEF checkout containing this file, `bin/asef.js`, `engine/`, and `skills/`, or the project's installed `.asef/framework` snapshot. Resolve paths from that directory; do not assume the current working directory is ASEF.
- If the open repository is ASEF itself and the request is framework maintenance, follow its `AGENTS.md`. If the request is to build a separate website, use an explicit separate target. Never replace ASEF's source with the website or guess a product directory.
- If the target is unambiguous and the user has requested the build, initialize editor mode as part of the authorized work. Ask only when the target or an essential requirement remains unclear.

From the product root, initialize once using the actual framework path:

```bash
node /absolute/path/to/asef/bin/asef.js init . --editor
```

Initialization installs a pinned framework snapshot at `.asef/framework`, creates a project entry-point bridge, and preserves existing project instructions. Read the resulting root `AI_ENTRYPOINT.md`. If initialization reports a conflict, inspect and resolve it; do not overwrite instructions or an existing controller's state to continue.

## 2. Start or resume the editor workflow

Read [the editor workflow](lifecycle/EDITOR_WORKFLOW.md) from the framework root. Save the user's original problem without silently changing its scope, then use the installed CLI from the product root:

```bash
node .asef/framework/bin/asef.js editor start --dir . --problem-file problem.md
node .asef/framework/bin/asef.js editor context --dir . --budget-bytes 24000
```

When an external reviewer supplies a contract, add `--acceptance-contract /absolute/path/to/reviewed.json` to the initial start command. Preserve the reviewed requirements, ownership checks and API bindings through every rework cycle. A trial without independent review must be labeled self-review.

For an existing run, use `editor status` and `editor context` instead of starting again. A context packet budget bounds printed guidance only; increase it if mandatory inputs do not fit, and never truncate the original problem or acceptance requirements. These commands report persisted state; they do not generate code or spawn another model. Use `asef create` and `controller` operations only for the separate standalone controller. Legacy template-stage `pipeline start/advance/rollback` commands are retired and do not build applications.

## 3. Orchestrate the work, not just the plan

Load the current stage's guidance, required artifacts, and selected skill bundle returned by `editor context`. The mandatory editor guide and returned mode instructions govern editor artifact paths and evidence boundaries; older standalone guidance is reference only. Read templates without editing them, and do not impose arbitrary line-count caps. Read only the relevant `SKILL.md` files and their needed references. Use real registry IDs for extra skills via `--skills`; never claim a skill was used without reading it.

All editor lifecycle artifacts live under `.asef/editor/artifacts/`. Application source belongs in the product's normal source directories.

| Stage | Work and required handoff |
| --- | --- |
| 0 — Problem | Inspect the workspace, capture users, scope, constraints, assumptions, and success criteria in `00_problem_statement.md`. |
| 1 — Requirements | Define stable `REQ-*` requirements, user journeys, error cases, and measurable acceptance in `01_requirements_spec.md`. |
| 2 — Architecture and design | Run `node .asef/framework/bin/asef.js editor capabilities` and check the required services against the pinned profiles. Preserve justified existing choices. Produce `02_tech_decision_record.md`, `02_architecture_spec.md`, `02_design_brief.md`, and [`architecture.json`](lifecycle/EDITOR_WORKFLOW.md#architecture-admission-and-dynamic-verification), including responsive layouts and accessibility expectations. |
| 3 — Plan | Produce `03_implementation_plan.md` and a dependency-ordered `tasks.json` linking requirements, files, checks, and skills. |
| 4 — Implement | Use conflict-checked `readyBatch` where concurrent workers are available or serial `nextTask`. Build each ready task, including deployment configuration, add meaningful tests, execute checks, and record `04_patch_contract.md`. Submit task completion through `editor checkpoint`; do not edit completion state by hand. |
| 5 — Verify | Execute fresh build, test, browser, accessibility, and security checks. Use supported machine-readable tool reports and map every requirement to actual executed test-case IDs in schema-v2 `verification.json` and explain results in `05_verification_report.md`. |
| 6 — Prepare deployment | Write `06_deployment_plan.md` with the actual target, artifacts, configuration, prerequisites, health checks, and recovery procedure. Record unavailable hosting access as a blocker to deployment. When there is an authorized static staging target and a reviewed external contract, run `editor observe-deployment` through the installed CLI. |
| 7 — Deliver | Write `07_delivery_report.md` with implemented scope, checks, exact launch/deployment instructions, observed deployment status, and unresolved limitations. |

Checkpoint each stage using the documented JSON record, then obtain the next context and continue. A stage boundary is not a reason to stop and ask whether to proceed. Continue within the user's authorized scope until the deliverable is complete or a concrete blocker prevents further useful work. If verification fails, diagnose and repair within the retained rework limit; never change an acceptance requirement just to make a test pass.

## 4. Website verification and honest completion

- For persistent behavior, agree the API, ownership, authorization and database invariants before implementation. Exercise the real API and storage from the browser. Test doubles are temporary. Never downgrade dynamic scope to a static profile.
- Ask for missing configuration through protected local files or the host secret manager. Never ask the user to paste passwords in chat. Keep secrets out of Git, build layers and evidence.

- Exercise the real application, including loading, empty, success, failure, and invalid-input states. Check relevant viewport sizes, navigation, forms, keyboard operation, and accessibility. Convert browser discoveries into repeatable tests where possible.
- Use the project's own build and test commands and retain their actual supported tool reports. Empty, skipped, failed, stale, or modified results cannot qualify. Report adapters cover Node TAP, pytest, Bandit, the local PostgreSQL journey, Playwright, axe-core, npm audit and build-file manifests; unsupported stacks need a report adapter and must remain blocked until one exists. ASEF's framework tests do not prove that this website works.
- `editor check --host-observation` records an explicitly permitted command's output and exit status on the current host. These records are editor observations, not isolated execution or independent release authority. Host commands retain filesystem access. Use trusted development commands authorized by the session and supported by the editor's permissions, in a workspace separate from standalone controller authority. Keep secrets out of command arguments; incomplete output or uncertain cleanup cannot count as a pass.
- If the original context declares `static-site-v1`, retain the reviewer contract unchanged. Run `editor check --isolated --kind test --report-format node-test-tap -- node --test tests/unit.test.js` with the reviewer-pinned local runner, adapting the test path to the product. The stage 5 checkpoint also evaluates the reviewer’s assertions against the verified build. Use the [reviewed profile instructions](lifecycle/EDITOR_WORKFLOW.md#reviewed-static-site-profile) for setup and scope.
- Missing browser tools, credentials, deployment targets, or required checks must remain visible as blockers or unverified work. Do not substitute a screenshot, a checked box, or a successful unit test for a missing browser or deployment check.
- A persona change or a second prompt is not independent review. If a separate reviewer is unavailable, label the review as self-review.
- Never manufacture production receipts, operator signatures, controller budgets, or protected controller files. The qualified `node-http-single-host-v1` release controller remains a separate bounded path. Building a React, Next.js, static, or database-backed website in an editor does not qualify it under that profile.

Finish with the product paths, actual results, how to run it, deployment status, and remaining blockers. Report the scope supported by evidence; do not promise zero bugs or universal production readiness.
