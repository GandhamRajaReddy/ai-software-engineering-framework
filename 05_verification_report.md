# Unified editor workflow and structured product verification

Date: 14 December 2026. Base: `220e99edfc71ab50340685911021205623984326` (PR #9). This increment keeps native editor execution and the standalone controlled release profile separate. It strengthens the user's existing workflow: attach `AI_ENTRYPOINT.md`, supply the problem, and let the current coding agent use ASEF's skills, task state and checks.

## Changes and review decisions

- **One editor workflow:** Copilot now gets a preservation-safe `.github/copilot-instructions.md` bridge alongside Codex, Claude Code and Antigravity. All bridges refer to the same entry point; no competing model execution backend or mandatory provider key was added.
- **Unambiguous public commands:** template-based `pipeline start/advance/rollback` and related mutations are retired before any state writes. Genuine standalone operations use `controller status/resume/pause/approve/reconcile-usage`; old aliases remain only for those real controls. Status does not initialize or reset missing/malformed state. `ACTIVE_PIPELINE.md` is a static state-location guide, not a stale run claim.
- **Structured tool results:** schema-v2 verification maps every requirement to executed functional/browser case IDs. Node TAP, Playwright, axe-core, npm audit and build-file adapters validate complete nonempty results, identities and freshness. Exit-only, malformed, skipped, flaky, failed, stale or modified results cannot qualify the gate. These reports remain ordinary host evidence; a self-authored test/report does not establish independent semantic truth.
- **Build/acceptance consistency:** independent review reproduced a rebuilt output being combined with its earlier tests. The final gate requires the latest build and acceptance that starts after it, including ordinary build attempts. Subsequent output mutations invalidate delivery. Private configuration in build output, linked paths, unbounded directory/report traversal and malformed axe nodes now have explicit rejection coverage.
- **Bounded context packets:** an optional byte budget preserves the full objective and mandatory task/design/requirement references, deduplicates identical content, and omits optional references explicitly. It does not control native-editor token usage or billing.
- **Repository security and maintenance:** full-SHA Actions pins, weekly dependency proposals, shared runtime/security scan across 12 roots, contribution/security/ownership guidance and a release procedure. Three scanner-definition self-matches have exact reviewed file/line/rule/digest exceptions; changed or extra matches fail the gate. Scanner rules were not weakened.
- **Concrete product specimen:** a predeclared eight-requirement workshop website has real Node, Playwright and axe tests, a four-file public build and an allowlisted HTTP runtime. A new required CI job packs/installs ASEF and drives the public editor lifecycle against that specimen, including post-build mutation, invalidated delivery, bounded reopen and re-verification. This replay does not generate another product or establish a vendor-editor reliability rate.

## Fresh local results

| Check | Observed outcome |
| --- | --- |
| Full framework `npm test` after the Windows freshness correction | **433 passed, 0 failed, 0 skipped**, Node 24/Linux; 22.6 seconds. |
| Clean `npm run test:package` | Passed pack, install, initialization, copied editor runtime and repeat initialization. |
| Context budget regressions | **6/6 passed**, including exact UTF-8 byte accounting, mandatory-input overflow and changed/linked references. |
| Shared scanner regressions | **8/8 passed**, including stale/broadened exceptions and executable malicious additions. |
| Workshop build | Passed; four public output files. |
| Workshop functional/HTTP/security tests | **9 passed, 0 failed, 0 skipped**. |
| Workshop dependency audit | Zero reported advisories in the observed report. |
| Installed local editor journey | Actual build and nine Node cases passed; browser prerequisite blocked further qualification. |

The local `/usr/bin/chromium` wrapper targets a missing executable. The supported pinned-browser download returned HTTP 403 from the environment's network restriction. Browser and axe work were retained as blocked, not passed; no alternate proxy or download bypass was used. The required GitHub CI job supplies the real browser/accessibility and complete installed-journey evidence before merge. Docker is also unavailable locally and remains a required remote qualification.

The full local framework run and package smoke include all final runtime/parser changes. The retained results in GitHub Actions qualify the exact published revision; earlier green runs cannot qualify later code. The new native-editor job is included in `Required Production Qualification`, alongside Windows, Docker, PostgreSQL and reference-application checks.

## First published specimen result

On PR #10 revision `1326504`, [the actual installed website job](https://github.com/GandhamRajaReddy/ai-software-engineering-framework/actions/runs/49341438392/job/151837520545) passed: four build files, nine Node cases, sixteen Playwright cases, 144 axe rule results across four states, and the dependency audit. All eight predeclared requirements have executed case mappings. Deliberate build-output mutation invalidated delivery; rebuilding and rerunning all five categories restored `DELIVERY_RECORDED` with one consumed rework cycle and the original goal retained. The complete reports and desktop/mobile screenshots were inspected. See the [versioned specimen record](benchmarks/editor-campaign/workshops-report.md) for exact package, source and artifact digests.

Linux passed 431/431 on that revision. Windows recorded 403 passing tests, one failure and 19 explicit platform skips: its installed CLI journey copied a valid new build file while preserving the source's old modification time, which the freshness check incorrectly rejected. The corrected build check observes individual new/changed output identities and changed fresh metadata. It still rejects no-op builds and now also rejects removal-only changes with unchanged surviving output. Both targeted regressions failed before the correction; the focused report/observation/workflow/installed CLI suite passed 56/56 afterward. Report-file freshness, exact output manifests and the requirement to rerun acceptance after the latest build remain intact. Fresh full CI is required for the corrected revision; the earlier successful website subset alone did not authorize merging.

Each installed replay now preserves its own trial directory, including failed attempts; rerunning cannot overwrite earlier evidence. A repeated local replay confirmed that the original blocked summary was retained separately from the new trial's blocked browser result.

## Scope and outstanding proof

This is a controlled engineering workflow with a JavaScript report-adapter boundary. Other test/security ecosystems require actual adapters. The workshop was authored in a ChatGPT coding-tool session and reviewed as ordinary development work. Named Codex, Claude Code, Antigravity and Copilot product-generation trials remain unperformed. No paid model API, externally managed deployment, real booking system, database profile, package-registry release or universal bug-free guarantee is claimed.

PR #7 and PR #8 were re-reviewed: their remaining useful MCP concepts are future adapter criteria, not prerequisites for native editor use. Their competing transports are superseded by the chosen direction; branches/diffs preserve the work. See [native-editor qualification](lifecycle/EDITOR_QUALIFICATION.md), [editor workflow](lifecycle/EDITOR_WORKFLOW.md), [CLI migration](lifecycle/CLI_MIGRATION.md), and [specimen's local record](benchmarks/editor-campaign/workshops-report.md).

---

# Historical qualification records

The entries below record prior revisions and their original verification conditions. They are not current run state or guarantees about products generated later.

## Native editor website orchestration qualification

Date: 13 December 2026. Base: `902f5ebce49c4563239c56e5f7149279e8c5ea63` (merged PR #6). This increment connects the user's existing Codex, Claude Code, or Antigravity coding session to ASEF's lifecycle and skill registry. It does not invoke a second model provider or expand the standalone production release profile.

## Changes

- **Product bootstrap:** `asef init <product> --editor` installs a complete, pinned framework snapshot and project `AI_ENTRYPOINT.md`. Managed blocks preserve existing `AGENTS.md`, `CLAUDE.md`, and `GEMINI.md` instructions. Conflicts, modified snapshots, linked paths, interrupted publication and mixed standalone controller authority fail explicitly. The copied CLI works after the original checkout is removed.
- **Resumable workflow:** `editor start`, `context`, `checkpoint`, `status`, and `reopen` retain the original goal, task dependency plan, selected skills, current artifacts, failures and bounded rework. Native-editor guidance takes precedence over incompatible standalone instructions. Templates remain read-only; product records have explicit canonical paths. Planned dependent tasks may extend the same source file; unrelated edits invalidate completion.
- **Actual command observations:** `editor check --host-observation` runs an allowed executable and argument array without a shell, captures bounded output and exit status, and binds the result to observed source inputs. Provider credentials and environment loaders are removed from the child environment. Common credential-bearing arguments are rejected before dispatch or recording. Timeouts, incomplete output, source mutation and uncertain detached-process cleanup cannot pass.
- **Website verification:** all five categories (build, test, browser, accessibility and security) and every declared requirement need fresh passing observation references. Missing or modified logs, deleted latest failures, later failing attempts and changed source invalidate the handoff. Categories and requirement mappings remain engineering claims to inspect; they do not establish arbitrary semantic coverage.
- **Truthful delivery:** editor progress cannot mint controller evidence, provider-budget authority, independent acceptance or operator approval. Deployment preparation and an actually observed deployment remain distinct. The existing `node-http-single-host-v1` controller keeps its own qualification boundary.

## Verification scope

The public CLI integration fixture initializes a project with existing instructions, uses the copied CLI, traverses all stages, records real child-command results, blocks missing check kinds, resumes the original goal, and invalidates a previously completed handoff after a new failure. Its browser/accessibility category commands are deliberately labeled protocol fixtures; they are not real browser or accessibility qualification. The separate reference-application browser job remains its own evidence.

Focused negative tests cover preserved user instructions, package portability, installation integrity, controller-authority separation, task dependency cycles, Windows path aliases, selective mandatory skills, stale artifacts, requirement references, retained rework, shell-free arguments, credential rejection, failed-attempt deletion, output truncation, log tampering, source mutation, and a real detached descendant retaining output pipes.

### Local results

| Check | Observed result |
| --- | --- |
| `npm test` | **387 passed, 0 failed, 0 skipped**, Node 24 on Linux; approximately 112 seconds. |
| New editor coverage | **51 tests**: installer 15, workflow 25, command observations 9, public CLI journey/arguments 2. Included in the full run. |
| `npm run lint` | **121 JavaScript files, 16 JSON files**, zero configured critical/high scan findings. |
| `npm run test:package` | Passed clean pack/install, legacy initialization, portable editor initialization/repeat initialization, installed start/context/status and authority separation. |
| `git diff --check` | Passed. |

The first full run passed 386/387: an existing HTTPS transport test reused its deliberately tight 250 ms fault-injection deadline for a healthy recovery lookup under concurrent load. Its focused rerun passed. The final test keeps all short-timeout fault assertions and uses the fixture's normal configured transport budget for the separate healthy recovery assertion; no production timeout, retry, witness or release behavior changed. The full rerun above passed.

Docker is unavailable locally. Fresh GitHub CI, Windows, both Node package jobs and the installed production qualification remain mandatory for the published revision before merge. No live Codex/Claude Code/Antigravity product-generation session, paid model call, external deployment or vendor-specific UI automation is claimed by these tests.

### First published revision

[PR #9](https://github.com/GandhamRajaReddy/ai-software-engineering-framework/pull/9) revision `cfc0b57` passed Linux and both Node package suites (387/387), isolated Docker acceptance (5/5), installed production release/recovery (3/3), reference applications, dependency review and security checks. Its [Windows run](https://github.com/GandhamRajaReddy/ai-software-engineering-framework/actions/runs/49139770688) failed an existing multiprocess test during temporary-directory cleanup with `EBUSY`; the aggregate qualification correctly failed. Windows recorded 359 passing tests, one failure and 19 explicit platform skips; its new editor checks passed.

The multiprocess fixture is corrected to join concurrent children before propagating failures, await bounded child shutdown before removing their working directory, and retain primary and cleanup errors. Lease ownership, expiry, stale-worker fencing and event-chain assertions are retained. The final revision must pass fresh Windows and aggregate CI; an earlier green subset does not qualify it.

### Boundaries

Host checks use the native editor/caller permissions. Environment filtering does not restrict filesystem access or guarantee cleanup of deliberately detached descendants. Use a trusted development workspace separate from standalone controller authority. Source freshness excludes generated output, caches and private environment files; it is not an immutable deployed-artifact attestation. Ordinary editor state can be edited by the same user and is not a cryptographic release authority. A held-out campaign of actual editor-generated websites and independently checked deployments remains necessary before claiming reliable autonomous product generation.

Procedure: [Editor website workflow](lifecycle/EDITOR_WORKFLOW.md). The root [entry point](AI_ENTRYPOINT.md) and [README](README.md) describe the supported user journey.

### Existing MCP proposals

Read-only review of [PR #7](https://github.com/GandhamRajaReddy/ai-software-engineering-framework/pull/7) at `cd77369` and [PR #8](https://github.com/GandhamRajaReddy/ai-software-engineering-framework/pull/8) at `f02bc6c` found competing adapters for the same controlled `ide-host` backend. They should be consolidated into one adapter before merging. Both retain the existing constrained offline Node/Docker verifier, so neither replaces the native website build/browser/accessibility workflow delivered here.

Temporary reproductions confirmed that both bridges accept an advertised-expired response when the event loop delays its timeout callback, and that PR #7's setup can write through a symlinked configuration parent outside the product. Source review also found unbounded line buffering before PR #8's response-size check and a conflict between its relocation instructions and refusal to replace changed MCP paths. These findings do not establish a production-release bypass. The existing PRs and branches were left unchanged.

Useful future consolidation: PR #8's normal provider-manager integration, durable unmetered invocation accounting and work lease tokens; PR #7's explicit production-target prohibition and bounded transport; this increment's pinned installation and clear editor/controller authority separation. An actual host startup and complete assignment canary remains required before claiming live MCP integration.

---

# Structured assurance and operational supervision qualification

Date: 13 December 2026. Base: `9124faf3f7e97e9bac725a65eab524696650f964` (merged reliability PRs #1–#5). This increment preserves the `node-http-single-host-v1` production boundary and integrates the assurance controls into the normal public workflow. It does not establish a general-purpose autonomous software factory.

## Changes and independent review decisions

- **Structured admission:** a complete operator-reviewed capability declaration pins the exact problem, requirement meanings, profile and schema. Missing, unknown, unsupported or contradictory scope blocks before paid dispatch. Planner findings only veto; they cannot authorize unknown capabilities. Normal create/resume, prompt provenance and immutable candidate acceptance carry the bindings.
- **Executable requirement coverage:** the bounded `node-cli-acceptance-v1` adapter executes operator-owned CLI assertions in the real pinned isolated runner. The controller assigns IDs and evaluates observations. Receipts are signed by an authority outside the product and bind source, snapshot, contract, image, attempt and report. A failed/interrupted latest attempt blocks older evidence, even if local records are deleted. Persisted run policy enforces the same current authority on resume and before packaging. Generic Gate 5 consumes this authority; the production HTTP profile retains its separate image acceptance and operator signature. Malformed contract flags cannot silently select unit-only verification.
- **Whole local budget-authority rollback detection:** a separately provisioned HTTPS witness acknowledges journal/anchor changes before the API permits execution. Fresh nonce/request-bound Ed25519 receipts and monotonic CAS detect an older full local authority restore. No missing-config downgrade or automatic reprovision exists. Watchdog deadline observation does not block lease heartbeats on synchronous network I/O; actual authority transitions still require a fresh witness. The final provider-dispatch check revalidates control, local worker ownership and the original deadline after the durable acknowledgement without another remote wait.
- **Operational supervision:** `asef supervise` observes health/readiness/GET business cases and optionally recovers retained approved releases once. It never generates, approves or promotes a candidate, and does not resurrect an explicit stop. Systemd templates, alert/log integration guidance and a backup/restore rehearsal procedure require explicit operator installation.
- **Qualification protocol v3:** old archives cannot receive model credentials through the qualifier. The new trial configuration pins the reviewed contract, independently provisioned checkpoint policy and configuration-file digest. Installed generation/collection receives the same authority; npm receives neither provider credentials nor the checkpoint path.

Focused tests first reproduced absent admission, missing witness enforcement and absent supervisor behavior. Review then added negative cases for forged stdout/test IDs, stale or incomplete trace receipts, removal of failed-attempt records, missing acceptance entrypoints, coherent replacement capability contracts on resume, old complete authority restoration, witness response loss, unsafe credential files, competing CAS clients, and rejected rollback before truncating torn evidence. These are included in the full run below.

Final integration review reproduced stale acceptance reuse (eight failing freshness regressions), malformed acceptance options (18 failing public CLI regressions), and provider dispatch after deadline/lease expiry during the last witness acknowledgement. Those tests now pass. The dispatch tests use an actual independently running HTTPS witness and authenticated CAS with a controlled clock at the acknowledgement boundary. No provider transport is invoked after expiry, consumed attempts and uncertain reservations remain durable, and no product artifact is published.

## Fresh local verification

Executed on Node v24.24.0 after integrating the final resume, CLI argument and dispatch-fence corrections:

| Check | Observed result |
| --- | --- |
| `npm test` | **336 passed**, 0 failed, 0 cancelled, 0 skipped; 36.1 seconds. |
| `npm run lint` | **113 JavaScript files, 16 JSON files**, zero configured critical/high findings. |
| `npm run test:package` | Exit 0: clean pack/install, public CLI smoke and repeated initialization. |
| SwiftLink `npm test` | **9 passed**, 0 failed, 0 skipped. |
| Configured static scans | **57 skills, 41 engine, 4 benchmark files**; zero critical/high/medium matches. |
| `systemd-analyze verify` for all three shipped unit templates | Exit 0; syntax validation only. No service was installed on this host. |
| `git diff --check` | Exit 0. |

The checkpoint tests run real HTTPS service and client processes, actual competing clients and controller/witness crash boundaries. They use locally generated TLS credentials; this proves protocol behavior, not independently operated off-host storage. Windows-specific public production constructors remain unsupported; portable authority logic has separate tests. Linux-only filesystem/production-boundary checks are explicitly identified on Windows.

## Remote qualification and operational limits

The first PR #6 revision, `31397fdd8ddc2f417574d2af8d55e80b528fb9ce`, passed all 13 GitHub checks: Linux 304/304; Windows 288 passed with eight explicitly unsupported-platform skips; real Docker isolation/acceptance 5/5; installed production integration 3/3; both Node 22/24 package jobs; reference applications and Dependency Security Review. See [CI run 49112361071](https://github.com/GandhamRajaReddy/ai-software-engineering-framework/actions/runs/49112361071) and [package run 49112361066](https://github.com/GandhamRajaReddy/ai-software-engineering-framework/actions/runs/49112361066).

The review corrections above were made after that first green run. Fresh exact-head CI, both package jobs, Windows framework tests, reference apps and Dependency Security Review are mandatory before merging them; earlier CI cannot qualify a later revision. The final results are retained on [PR #6](https://github.com/GandhamRajaReddy/ai-software-engineering-framework/pull/6). Docker is unavailable locally, so real isolation/acceptance, installed deterministic-provider generation/release, HTTPS checkpoint use, supervisor recovery and confirmed shutdown are required remote evidence.

No real model API, externally managed staging host, installed systemd host reboot, off-host backup restore, external alert delivery, database-backed generated product, runtime secret profile or distributed scheduler has been qualified by this work. The witness backing store must itself be protected from rollback in an independent trust/backup domain; restoring both authorities to the same old state is outside the guarantee. The traceability adapter proves explicit observable assertions, not arbitrary semantic completeness. Static scans report configured patterns, not absence of every vulnerability.

Legacy production contracts/receipts and unwitnessed execution authority require explicit migration: decommission with their original installed version, preserve audit records, configure a fresh reviewed profile/authority and requalify/reapprove. The new code never silently grants a replacement allowance or re-signs legacy release evidence.

Runbooks: [capability admission](lifecycle/PRODUCTION_CAPABILITY_ADMISSION.md), [executable traceability](lifecycle/EXECUTABLE_REQUIREMENT_TRACEABILITY.md), [external budget checkpoint](lifecycle/EXTERNAL_BUDGET_CHECKPOINT.md), [supervision and restoration](lifecycle/OPERATIONS_SUPERVISION.md), and [live-model qualification](lifecycle/LIVE_MODEL_QUALIFICATION.md).

---

## Prior healthy release destination and recovery qualification

Date: 13 December 2026. Reliability PR C follows the durable budget and renewable lease changes in PR #3 and PR #4. The supported deployment profile remains `node-http-single-host-v1` on one trusted Linux Docker host.

Rollback verifies its requested retained destination before switching traffic, without requiring the outgoing release to be healthy. Recovery freshly tests approved retained runtimes; if none passes, it records unavailability and returns HTTP 503 instead of claiming a successful rollback. An independently qualified and approved repair can replace an unhealthy active release. Container recreation uses recorded intent and retained runtime identity. Loss of the release lock aborts work and fences subsequent state, route and audit changes.

## Fresh local verification

| Check | Observed result |
|---|---|
| `npm test` | **231 passed**, 0 failed, 0 cancelled, 0 skipped; 43.9 seconds on Node v24.24.0. |
| `npm run lint` | **92 JavaScript files, 13 JSON files**, zero configured critical/high findings. |
| `npm run test:package` | Exit 0; clean pack/install, installed CLI help/version/doctor/qualification help and repeated initialization. |
| Earlier recovery, approval, operator identity and collector subset | **57/57 passed**; the later route-flush regression is included in the full suite above. |
| Actual Linux `flock` ownership-loss test | **1/1 passed**, with no stale route/state/audit writes. |
| Configured static scans | **57 skill files, 33 engine files, 4 benchmark files**; zero critical/high/medium matches. |
| `git diff --check` | Exit 0. |

The initial recovery regressions failed before the implementation (13 passed, 9 failed). Independent review added same-image/different-container and interrupted-container-recreation cases; the controller now resolves the exact requested runtime after reconciliation. The new collector regression first failed because pending recovery could qualify, then passed after all incomplete and unavailable release states became blocking evidence. Full framework verification above includes these controls and the synchronized Windows coordinator fixture described below.

PR #5's first CI run passed all Linux/Docker/package jobs, including all three installed production integration cases, but Windows passed 228/230. The diagnostic assertion identified a genuine PowerShell identity-observation timeout. Windows now permits two bounded 30-second observations; other platforms retain 12 seconds, and identity exhaustion, mismatches and PID reuse still fail closed. A second failure came from a Windows fixture flushing a directory. Linux production retains its temporary-file flush, atomic rename and parent-directory sync; the Windows fixture path flushes the renamed file through a writable handle. The public production constructor still rejects Windows. Both corrections have regressions that failed before the fix; real flush errors still propagate and file handles close. These changes do not qualify Windows production or power-loss recovery.

The following Windows run passed those corrections but the healthy-renewal test's 450 ms lease expired during filesystem work (230/231 passed overall). That real-timer fixture now uses a 1,500 ms lease and 5,000 ms of work, preserving the ratio of more than three lease periods and additionally requiring renewal beyond the original expiry plus two TTLs. Missing renewal still fails; expiry, stale-worker rejection, cancellation, completion and original-fence assertions remain enforced. All 11 lease tests passed locally after this final fixture-only scaling. The full local run above preceded that scaling; fresh full CI remains the exact-revision gate. Production leases and heartbeat settings were not changed.

The installed Docker integration journey now includes unhealthy V2 to healthy V1 rollback, approved repair when both retained releases are unhealthy, and failed cutover with no healthy fallback. It also deletes the disposable metrics cache and collects directly from authenticated budget authority without recreating the cache. Those real Docker cases are required CI; Docker is unavailable in this local environment. The generated application still comes from an explicitly deterministic provider fixture.

See `lifecycle/RELEASE_RECOVERY_QUALIFICATION.md` and the updated `lifecycle/06_DEPLOYMENT.md`. Fresh exact-head Windows, Node 22/24, Docker isolation and production recovery, reference applications and Dependency Security Review must pass before merge. No live model, external production host or distributed scheduler was qualified here. Recovery is an explicit command; Docker actions already accepted by its daemon can outlive a client and require the next authorized controller to reconcile recorded intent.

---

## Prior renewable worker ownership qualification

Date: 13 December 2026. Reliability PR B builds on PR #3, merged as `796019d0684a52e306e005e96528dc6d7398215e` after all 13 pull-request checks passed (200 tests on Linux/Windows and both Node versions).

Worker heartbeats renew only the current unexpired fence. The normal coordinator carries cancellation and ownership through provider queues/transport, verification and artifact publication. Bounded synchronous commits hold the task ownership lock across final file publication and completed-task authority, so another process cannot acquire the task midway through a stale commit.

## Fresh local verification

| Check | Observed result |
|---|---|
| `npm test` | **211 passed**, 0 failed, 0 cancelled, 0 skipped; 80.4 seconds on Node v24.24.0. |
| `npm run lint` | **92 JavaScript files, 13 JSON files**, zero configured critical/high findings. |
| Lease suite | **11/11 passed**, including the normal coordinator cancellation-to-artifact path. |
| Combined lease/budget/dispatch/hardening subset | **45/45 passed** before the additional coordinator integration case. |
| `git diff --check` | Exit 0. |

The first full run passed 209/211. Two existing HTTP fixtures failed their short startup probes under parallel load (one health endpoint was unavailable before readiness subsequently responded). The package test command now explicitly caps test-file concurrency at four. Every test and health/acceptance assertion remains enabled. The fresh complete run above passed with this bounded scheduling policy; no failure expectation was relaxed.

The first PR #4 CI run passed Linux, both Node package jobs, Docker and dependency review, but Windows passed 210/211. The new coordinator integration fixture used a 120 ms lease that expired during synchronous setup before its executor ran. It now allows five seconds for that setup and waits for the actual ownership-loss abort after explicitly replacing the worker. All cancellation, replacement-owner and absent-artifact assertions remain; the separate short-TTL expiry/renewal cases are unchanged. The corrected lease suite passed 11/11 locally. Fresh exact-head full CI is required for this correction.

On the next Windows run the corrected lease test passed. Two other tests failed: the real offline npm-install happy path exhausted its 60-second fixture allowance, and a persistent local-service startup returned failure without a diagnostic assertion message. The Windows workflow now runs test files sequentially while retaining real multi-process contention inside the tests. Only the npm-install happy-path fixture receives a 120-second total allowance (180-second outer test limit); dedicated short-deadline and cancellation regressions and all runtime production limits are unchanged. The startup assertion now includes the controller's failure reason. No runtime behavior was weakened or inferred from timing alone. The affected qualification/readiness subset passed 31/31 locally after these fixture corrections; fresh full CI remains required.

The lease cases cover real child-process contention, multiple TTL renewals, stale renew/completion rejection, cancellation while waiting for a provider slot, protected atomic artifact replacement, publication failure, cancellation/expiry during temporary-file I/O, and heartbeat cleanup. The coordinator integration displaces the real task owner while its executor is waiting and checks that the combined signal aborts, the replacement owner remains intact and no stale artifact appears.

See `contracts/renewable_worker_leases.md`. This remains local filesystem coordination; distributed SQL scheduling is not qualified. Full Windows/Node/Docker checks on the resulting PR must pass before merge. No live model or external production host was used.

---

## Prior durable execution and provider dispatch qualification

Date: 13 December 2026. Based on merged PR #2 (`d52b8eed12720d67764a22b746d94333bb956af1`, tree equal to `e90c628`).

This change makes task/stage attempts, rework counts, token/cost reservations and the original wall-clock deadline survive controller crashes and projection loss. Provider dispatch is recorded at the transport boundary; known local rejections retain failure history without locking unsent usage. Qualification protocol v2 requires the new execution controls before providing credentials to an installed archive.

## Fresh local verification for this change

| Check | Observed result |
|---|---|
| `npm test` | **200 passed**, 0 failed, 0 cancelled, 0 skipped; 49.5 seconds on Node v24.24.0. |
| `npm run lint` | **91 JavaScript files, 13 JSON files**, zero configured critical/high findings. |
| `npm run test:package` | Exit 0; clean offline pack/install, public CLI smoke and repeated initialization. |
| `git diff --check` | Exit 0. |

The tests retain actual child-process crash cases before projection/anchor publication and during the final allowed attempt. Additional cases cover stage-level claims, snapshot loss, corrupted authority, pinned deadlines/epochs, tiny charges, local admission failures, stale dispatch fences, credential-bearing redirect rejection, and interrupted preflight.

Independent review found that a caught projection or telemetry error after durable completion could regenerate the task. The added regression first failed, then passed after `TASK_COMMIT_RECOVERY_REQUIRED` made that boundary fatal to the current execution. Subsequent resume validates and reuses the authenticated completion. The full combined suite above includes this correction.

The original short-deadline regression used 40 ms of real time for setup and expired under parallel test load. It now advances a controlled clock while exercising the same admission, restart and expiry checks. The provider admission fixture now calls the real transport-boundary hook before claiming a dispatched response; real HTTP-fixture coverage confirms dispatch ordering independently.

## Operational limits

Defaults are one task retry, one verification rework cycle and one deployment rework cycle, with a 30-minute absolute execution deadline. The deadline includes downtime and approval waits. An ambiguous interrupted execution consumes its attempt; dispatched unknown usage remains reserved. Existing workspaces without the authenticated budget authority require reviewed migration or their original framework version; the new version never resets their allowance silently.

The journal and its authenticated anchor protect recorded history within this local controller. Restoring the entire authority and key from an older consistent backup requires an external monotonic checkpoint to detect. These tests establish process-crash behavior, not host-power-loss guarantees. Windows, Docker isolation and production integration must pass the pull request CI for this exact resulting revision before merge. No live provider or external deployment was run here.

Patch contracts: `lifecycle/EXECUTION_BUDGET_QUALIFICATION.md` and `lifecycle/LIVE_MODEL_QUALIFICATION.md`. Renewable leases and unhealthy-release recovery are separate follow-up changes.

---

## Earlier live qualification and controller verification

Date: 13 December 2026. Base revision: `034a6aa0d0a4711f2600c3e005eec68835ec083e`.

This change adds an opt-in, exact-package live-model qualification command and closes concrete controller, provider-accounting and verification gaps. The supported release profile remains `node-http-single-host-v1`. A live-provider result is not established by these local fixture tests.

## Fresh local verification

Executed against the combined implementation on Node v24.24.0:

| Command | Observed result |
|---|---|
| `npm test` | 177 passed, 0 failed, 0 cancelled, 0 skipped; about 39 seconds. |
| `npm run lint` | 88 JavaScript files and 13 JSON files; zero critical/high configured static matches. |
| `npm run test:package` | Exit 0; clean pack/install, help/version, installed `qualify --help`, diagnostic doctor, init and repeated init. |
| `npm test --prefix examples/saas-url-shortener` | 9 passed, 0 failed, 0 skipped. |
| `node bin/asef.js scan-skill skills/` | 57 files; zero critical/high/medium configured matches. |
| `node bin/asef.js scan-skill engine/` | 32 files; zero critical/high/medium configured matches. |
| `node bin/asef.js scan-skill benchmarks/` | 4 files; zero critical/high/medium configured matches. |
| `git diff --check` | Exit 0. |

The full framework output ended with:

```text
tests 177
pass 177
fail 0
cancelled 0
skipped 0
todo 0
```

The starting revision was also independently checked before editing: 141 framework tests passed, and lint passed. The increase is regression and qualification coverage, not a measurement of generated-product reliability.

## What the tests establish

- Recovery projects progress and obligations from verified events instead of trusting an ahead snapshot. Malformed ownership fails closed, and displaced controllers cannot append further work.
- Live process locks remain exclusive. A forced two-process stale-reaper race cannot remove a newly acquired live owner's lock. A killed reaper recovers through its own claim, and process-local reentry verifies the on-disk owner. The forced-race test also rejected an unsafe-unlink mutation made only in a temporary copy outside the repository.
- Provider responses must contain complete, consistent usage. Missing or unsupported accounting remains uncertain and reserved; an empty/refused/truncated/simulated response cannot qualify. Provider request IDs survive sanitized failures, and caller cancellation retains a total deadline.
- The independent static scan includes root runtime files and `.cjs`/`.mjs` sources even when `tests/` exists. Authenticated SECURITY_SCAN evidence records its exact scope and becomes stale after source changes.
- Qualification verifies the archive hash, installs offline without lifecycle scripts or model credentials, admits only protocol-v1 packages, and invokes the installed CLI with explicit bounds. It joins every invocation to traces, pricing and aggregate usage, retains failure history, and rejects missing or mismatched evidence. Fixture runs always remain fixtures.
- Trial reports cannot be overwritten by repeated/competing runs. Collection preserves the original trial and rejects changed packages, images, generation history and contracts, as well as cancellation or an exhausted deadline.

The live-qualification tests perform a real offline npm pack/install. Their generation and runtime transports are explicitly injected fixtures. The provider tests use mocked HTTP transport. These tests do not invoke a paid API or establish real model output quality.

## CI qualification

Use the pull request checks for the exact resulting revision. Existing jobs cover Linux/Windows framework execution, Node 22/24 package qualification, Docker test isolation, installed production CLI trust/recovery, FastAPI production/PostgreSQL, and SwiftLink browser/PostgreSQL behavior.

The installed production integration journey still uses a deterministic provider transport fixture. It now additionally calls the qualification evidence collector against actual Docker image/container state, independent acceptance, authenticated test/security records and the approved running route. This closes the integration gap between the qualifier's unit fixtures and real controller output; it is still not live-provider evidence.

The Required Production Qualification aggregate must fail for any applicable failure, cancellation or unexpected skip. Dependency Security Review must execute on a pull request. Its skip on a main-branch push does not establish dependency review. `.github/rulesets/main.json` is an importable configuration; only applying and verifying it in GitHub enables protection.

## Boundaries and negative evidence

This workspace has no Docker executable or provider API credentials. Docker integration, Windows execution and Node 22 must therefore be observed in CI; live generation needs a separately configured operator-approved trial. No paid model run, external production deployment, database-backed generated product, runtime-secret profile or distributed scheduler was qualified here.

`node bin/asef.js gate-check .` was also executed. It exited 1 at 15/100 because this framework checkout is not a generated product with product requirements, fresh registered product tests and a release manifest; its broad scan also reports three critical configured pattern matches. The requested runtime/skill/benchmark scans above passed. The local gate checker is diagnostic and cannot attest an approved deployed artifact. No production readiness claim is inferred from its score or from unit test counts.

The filesystem coordinator requires a local filesystem with atomic hard-link support. Ambiguous lock ownership and more than 16 consecutive interrupted lock-recovery generations fail closed for operator inspection. This is not distributed SQL scheduling.

See `lifecycle/LIVE_MODEL_QUALIFICATION.md` for a budgeted canary and preserved evidence, `lifecycle/06_DEPLOYMENT.md` for independent approval and recovery, and `lifecycle/GITHUB_GOVERNANCE.md` for the repository settings.
