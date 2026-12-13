# IDE-hosted orchestration runbook

## Objective

Use the already-authenticated model session in Antigravity, Codex or Claude Code as ASEF's coding worker. Do not require a second provider API key. ASEF remains the control plane and retains ownership of task scheduling, lifecycle state, verification, evidence and release decisions.

## One-time setup

Requirements: Node.js 22 or newer; Docker with the pinned ASEF runner image for independent verification; a local clone of this framework.

```bash
git clone https://github.com/GandhamRajaReddy/ai-software-engineering-framework.git
cd ai-software-engineering-framework
npm ci
```

Connect an existing application repository. Run this command from the framework checkout:

```bash
node bin/asef.js connect /absolute/path/to/your-application
```

The command writes or safely merges:
- `.agents/mcp_config.json` for Antigravity,
- `.codex/config.toml` for Codex,
- `.mcp.json` for Claude Code,
- `AI_ENTRYPOINT.md` when the project does not already have one,
- ASEF-managed instruction blocks in `AGENTS.md`, `CLAUDE.md` and `GEMINI.md`,
- local IDE config ignore rules in `.gitignore`.

The MCP configurations point to the exact Node executable and ASEF checkout used by `connect`. They are machine-local; re-run `connect` after moving either directory or setting the project up on another machine. Existing custom instructions are preserved and an ASEF-managed block is appended. Existing conflicting MCP entries are not overwritten.

Reload/reopen the application workspace. Trust the workspace when the IDE asks. Approve the project-scoped ASEF MCP server when Claude Code asks. Confirm the ASEF tools are visible to the agent.

## Normal usage

Open the connected application repo in the IDE and give the agent a product problem, for example:

> Build a customer portal for a small logistics company. Customers can sign in, view shipments, and download proof-of-delivery documents. Include responsive design, access controls, tests and production deployment instructions.

The agent should:
1. call `asef_start_project` with the problem,
2. pull a specialist assignment with `asef_next_work`,
3. execute the exact task prompt and return complete `filepath:` fenced artifacts using `asef_submit_work`,
4. repeat until the ASEF run finishes,
5. report the authoritative lifecycle, independent verification and release status.

Use `asef_project_status` to inspect progress and `asef_pause_project` / `asef_resume_project` for controlled pause and recovery.

## Runtime model and boundaries

- The MCP server is a local stdio process launched by the IDE. It is not a public network listener.
- The existing IDE account/session supplies model inference. ASEF does not need `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, or another direct-provider key for `ide-host` mode.
- The initial bridge runs one work item at a time. It limits invocation count, prompt/result size, per-request time and overall wall-clock time. ASEF also retains task retry and verification rework limits.
- The IDE host may not expose authenticated model token or billing usage. In that case ASEF records an unmetered host invocation, not a made-up token count or zero-dollar provider charge. Its `costBudgetUsd` field is not a hard cap on the IDE account's invoice. Do not advertise it as one.
- The model worker returns artifact text to ASEF. The controller validates artifact paths and task scope before writing them. The worker does not receive release-signing or controller-state authority.
- Host-native file-editing tools are outside ASEF's direct enforcement boundary. The connected workflow therefore asks the agent to submit artifact content through ASEF rather than treating arbitrary IDE filesystem edits as verified work.
- The default deployment target is `none`: ASEF verifies and packages but does not deploy to a live host. Production promotion remains separately gated by an admitted profile and an independent operator signature.

## Current qualification boundary

The current production release profile is `node-http-single-host-v1`: stateless Node HTTP on one trusted Linux Docker host. It is not a general Next.js/PostgreSQL/cloud platform profile. A website that requires a database, external identity service, queues, outbound APIs, runtime secrets, TLS/ingress or multi-host deployment must not be labelled production-qualified until a matching capability profile, verifier and release workflow have been implemented and qualified.

The IDE integration is an execution adapter, not proof that every selected stack is deployable. The independent verifier still requires a working isolated Docker runner (configure `ASEF_RUNNER_IMAGE` with a trusted image pinned by digest). See `lifecycle/LIVE_MODEL_QUALIFICATION.md`, `lifecycle/PRODUCTION_CAPABILITY_ADMISSION.md` and `lifecycle/RELEASE_RECOVERY_QUALIFICATION.md` for current profile gates.

## Troubleshooting

- **ASEF tools absent:** rerun `node bin/asef.js connect <project>`, then restart/reload the IDE. Confirm its project trust and MCP approval controls.
- **MCP process fails to start:** confirm the configured Node path and framework checkout still exist. Re-run `connect` after moving either folder.
- **Runner image missing:** set `ASEF_RUNNER_IMAGE` to the approved digest-pinned runner image and run `node bin/asef.js doctor`.
- **Run blocked for unsupported architecture:** the requested application is outside the currently admitted execution profile; do not bypass the admission check.
- **No new work:** call `asef_project_status`; if the run is paused or interrupted, call `asef_resume_project`. A terminal run must be started as a new project only after its existing durable state has been archived or explicitly reset by an operator.
