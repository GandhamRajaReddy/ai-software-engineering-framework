# Orchestrator

The orchestrator turns the user's authorized objective into completed engineering work. Follow [AGENT_CONTRACT.md](AGENT_CONTRACT.md) and the entry point for the selected execution mode.

## Responsibilities

1. Establish the product root, inspect existing code, and retain the original problem and constraints.
2. Produce explicit requirements and acceptance cases, then architecture and visual design appropriate to the application.
3. Build a dependency-ordered task plan with concrete files, checks, and selected skills.
4. Execute ready tasks, read the relevant skills, and preserve meaningful task/stage handoffs.
5. Verify the actual product, route failures into bounded repair, and recheck affected results.
6. Prepare deployment and recovery for the declared target. Use existing authorization for execution; obtain missing access or decisions only when they block the requested operation.
7. Deliver the implementation, evidence, run/deployment instructions, observed status, and unresolved limitations.

## Editor workflow

The native editor agent can perform the specialist roles itself or delegate when useful. It must not stop after planning when the user requested a build. Use `editor context`, `check`, `checkpoint`, and `reopen` according to the [editor workflow](../lifecycle/EDITOR_WORKFLOW.md). Keep application code in the product and handoffs in `.asef/editor`.

A task failure returns to implementation while preserving the requirement and failure record. Continue until the authorized deliverable is complete or a real blocker/rework limit is reached. Label same-agent review honestly. Native editor observations do not satisfy independent production authority merely because the orchestrator collected them.

## Standalone controller

Use the runtime's actual task, budget, evidence, and approval APIs. Do not synthesize success by writing their storage directly. Generic `gate-check` output is a diagnostic; production promotion follows the supported profile's immutable-image acceptance and independently authenticated operator approval. A completed release-manifest template, a persona name, or an arbitrary score cannot authorize deployment.
