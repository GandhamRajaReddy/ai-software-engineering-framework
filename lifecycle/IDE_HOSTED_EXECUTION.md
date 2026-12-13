# IDE-Hosted Execution

## Purpose

ASEF's IDE-hosted adapter uses the authenticated model session of Antigravity, Codex, or Claude Code. It does not start an additional provider process, require a direct LLM API key, or introduce a second lifecycle scheduler.

The control plane remains in ASEF:
- AutonomousOrchestrator owns the lifecycle, durable transitions, task DAG, retries, rework, and recovery.
- Agent, skill, template, and tool registries select contextual guidance for each dispatch.
- ExecutionCoordinator sends its existing specialist prompt through an injected execution callback.
- The MCP bridge returns that prompt to the IDE model and accepts a bounded result for the exact outstanding assignment.
- ASEF performs normal artifact parsing, scope checks, independent verification, and release gating after each response.

## Setup

From an ASEF checkout:

    node bin/asef.js init /absolute/path/to/product --ide all
    docker pull node@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070

The initializer merges the ASEF server into the host configuration and preserves unrelated server entries. It adds managed instruction blocks to the host's native project instructions. Re-running init updates only the ASEF-managed configuration entry. If a Codex configuration already has an unmanaged [mcp_servers.asef] table, initialization stops rather than overwriting it.

Restart/reload the IDE and trust the project MCP server as requested by the host. The server uses local stdio transport; it does not open a network listener.

## Assignment protocol

1. asef_start_project admits a new run and starts AutonomousOrchestrator.run(). It accepts a problem statement, optional project name/stack, none or staging deployment target, and bounded token/retry/rework/wall-clock policies.
2. When the coordinator dispatches a stage or task, IdeHostExecutionBridge creates a random assignment ID, queues the complete specialist prompt, and waits for the matching response.
3. asef_next_assignment returns one queued assignment. The host model follows the prompt and returns complete filepath:relative/path fenced artifacts.
4. asef_submit_result accepts only the live assignment ID, bounds the response to 2 MiB, and resolves the original coordinator callback. Unknown, expired, duplicated, or cross-session IDs are rejected.
5. The existing coordinator parses the result, commits only allowed artifacts, and performs the next lifecycle operation. The host cannot mark a task verified or fabricate evidence.
6. asef_get_status reports durable state. asef_pause_project requests a controlled pause. After an IDE/MCP restart, asef_resume_project reattaches the IDE worker only when the persisted run is explicitly marked backend=ide-host and executionKind=ide-host.

The MCP server is scoped to one absolute product workspace. It has no remote transport, accepts no arbitrary project path through tool arguments, and does not expose controller signing keys or raw persistence APIs.

## Resource and billing model

The adapter tracks local text-length token estimates, execution deadlines, retry ceilings, and rework ceilings. The IDE provider's exact model ID, token consumption, request IDs, and billed cost are not exposed by this MCP handoff. ASEF therefore records usageSource=host-estimated, accountingSupported=false, and no USD charge. A zero in ASEF's estimated USD field must not be interpreted as zero provider spend. Enforce provider-side quotas through the IDE account or its own administration controls.

## Qualification limits

- The adapter does not turn reading AI_ENTRYPOINT.md into an executable runtime. The initializer wires the local MCP server; the user's first task prompt causes the IDE agent to call it.
- The isolated verifier requires the configured local digest-pinned Node runner image. It executes node --test / node --check; npm test is a bounded alias for Node's built-in test runner, not a general npm script invocation. It does not install or resolve arbitrary package dependencies.
- The production release profile remains node-http-single-host-v1. General Next.js/PostgreSQL or other full-stack stacks are not automatically qualified because corresponding deployment, dependency, migration, and runtime acceptance profiles have not been qualified.
- IDE-hosted starts currently verify the workspace and prepare deployment artifacts only. Live staging/production promotion remains a separate operator-controlled path with a separate, authenticated approval bound to the exact artifact and environment.

## Troubleshooting

- MCP server is missing: verify the product path and absolute ASEF checkout path in the generated config, trust the workspace, and reload the IDE.
- Docker runner missing: pull the exact digest printed in the MCP environment and verify it with docker image inspect.
- An assignment timed out: inspect asef_get_status. Restart the MCP process and use asef_resume_project; do not create a second run over existing .asef state.
- Codex setup refused: inspect the existing [mcp_servers.asef] table and reconcile it manually; the initializer deliberately preserves unmanaged configuration.
- A task requires unsupported dependencies or runtime services: stop at admission/verification and qualify a matching execution profile rather than relabeling an unverified build as production-ready.
