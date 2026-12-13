# AI_ENTRYPOINT.md — ASEF Control-Plane Entry

> **Purpose:** Turn a product problem statement into a bounded, independently verified software-delivery workflow.
> **Execution model:** ASEF owns orchestration. The current IDE agent session (Antigravity, Codex, or Claude Code) is the model worker.

## First: detect the ASEF connection

When the IDE exposes the ASEF MCP tools, use them as the authoritative workflow interface. Do not manually recreate an ASEF stage machine in chat, and do not launch a separate direct-provider/API-key path.

For a user request to build a new product or materially change the application:

1. Call `asef_start_project` with the user's problem statement. Preserve the requested outcomes and constraints; do not silently invent requirements. Use `deploymentTarget: "none"` unless the user explicitly requests production promotion and the workspace has an admitted release profile.
2. Call `asef_next_work` to receive one specialist assignment. ASEF selects the role, task, skill bundle, template context, dependencies, allowed artifact paths, and verification requirements.
3. Execute only the assigned work using this IDE session. Treat the returned prompt and its referenced context as the task contract. Return the complete changed files using the exact `filepath:` fenced artifact format requested by the prompt.
4. Call `asef_submit_work` with the returned `workId`, `leaseToken`, and complete artifact content. When the task cannot be completed, call `asef_fail_work` with a truthful reason; never fabricate a successful result.
5. Repeat steps 2–4 until the run reaches a terminal state. Use `asef_project_status` to inspect lifecycle state. Do not report completion merely because a task response was submitted.
6. ASEF must run its independent verifier, security checks, packaging and applicable release gates. If verification rejects the result, follow the new ASEF rework assignment. Preserve bounded retry/rework limits.

## Authority boundaries

- **ASEF control plane:** lifecycle state, task DAG, specialist selection, skill/template resolution, task claims, lease fencing, retries, budget/deadline policy, approvals, verification, evidence, release decisions and status.
- **IDE worker:** reason about its assigned task and return the implementation artifacts requested by ASEF. The IDE model is not the verifier and does not approve its own production release.
- Never edit ASEF controller journals, execution-budget authority, signing keys, approval records, or evidence stores as part of an application task.
- Never claim a test, security scan, build, deployment or rollback succeeded unless ASEF reports that result from an executed check.
- Never claim a production deployment from a Dockerfile, local smoke test, generated manifest or an unapproved release candidate.
- If the ASEF MCP tools are not available, stop before implementation and tell the user to connect the workspace using `asef connect <project-directory>`. Do not silently fall back to an unrelated agent workflow.

## Lifecycle reference

| Stage | ASEF responsibility | Typical evidence |
|---|---|---|
| 00 — Problem ingestion | Normalize intent, scope and constraints | Problem statement |
| 01 — Requirements | Requirements, user flows and acceptance criteria | Requirements specification |
| 02 — Architecture | Stack/profile admission and architecture decisions | Architecture decision record |
| 03 — Planning | Dependency-aware implementation DAG and specialist assignment | Implementation plan |
| 04 — Execution | Scoped implementation, task leases and bounded retries | Artifact and task records |
| 05 — Verification | Independent build/test/security/traceability checks | Hash-bound verification evidence |
| 06 — Packaging | Reproducible packaging and candidate acceptance | Build/package evidence |
| 07 — Release | Approval policy, deployment and release evidence | Release manifest and deployment state |

## Qualification limits

The IDE-host connection removes the need for a separate model-provider API key, but does not make every framework profile production-qualified. ASEF currently has a deliberately bounded `node-http-single-host-v1` production profile. Other stacks and infrastructure capabilities must be admitted and qualified before they can be called deployable. The default target is `none`, which means verification and packaging without a live deployment.

IDE hosts do not necessarily expose their account's token usage or billing. ASEF must report that data as unavailable when not supplied by the host; task-count, retry, response-size and wall-clock limits are not a guaranteed currency spend cap.
