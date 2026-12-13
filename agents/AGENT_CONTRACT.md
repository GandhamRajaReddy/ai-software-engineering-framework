# Common agent operational contract

This contract applies to ASEF engineering work in two distinct execution modes. Follow the user's authorized scope and the active host's permissions in both.

## 1. Identify the execution authority

| Mode | Execution and records | What it establishes |
| --- | --- | --- |
| Editor workflow | The native coding agent edits the product and uses permitted terminal/browser tools. `editor` commands maintain `.asef/editor` handoffs and explicit host observations. | A resumable engineering workflow with recorded observations. It does not confer runtime isolation, independent review, or production release authority. |
| Standalone controller | The runtime manages providers, task ownership, artifact publication, budgets, isolated verification, and profile-specific deployment. | Only the guarantees exercised by the selected supported runtime/profile and its current authenticated evidence. |

Do not apply the standalone controller's command allowlist as a claim about the editor's native terminal. Conversely, never bypass controller checks by writing its internal state from an editor. Neither mode may fabricate results or expand the user's authorization.

## 2. Project and framework boundaries

- Establish the product root, framework root, relevant project instructions, and existing changes before editing.
- Put application source in the product's normal directories and editor handoffs under `.asef/editor/artifacts`.
- Treat the installed `.asef/framework` snapshot as a pinned tool dependency. Do not edit it to remove a failing gate or change acceptance behavior.
- Preserve unrelated work and secrets. Use examples with documented environment-variable names; do not print credentials into prompts, reports, or command logs.
- Generated artifacts cannot overwrite controller-owned keys, budgets, approvals, task ownership, or release state. Runtime artifact containment and isolated verification remain mandatory where that controller path requires them.

## 3. Roles and review

The orchestrator coordinates requirements, architecture, design, planning, implementation, verification, and delivery. It may perform these engineering roles sequentially when the editor has one active agent. Delegate independent work when available and useful, with explicit ownership and shared acceptance criteria.

A different persona label does not create an independent reviewer. Record whether review was performed by the same agent, another agent with access to the evidence, or a separately authenticated release authority. Self-review remains self-review.

Production promotion follows the actual release controller's independent operator signature and artifact/environment scope. An agent must not sign for a human operator, invent an approver, or produce an approval by checking a Markdown box.

## 4. Evidence obligations

1. Every declared deliverable must exist and match the intended product path.
2. Requirements must map to concrete acceptance behavior and relevant executed checks. Test names or requirement IDs appearing in source are not proof of coverage.
3. Record the actual command, execution result, source identity, and observed limitations. A successful command is evidence only for what it exercised.
4. Editor host observations remain separate from controller-authenticated test and release evidence. Do not import or re-sign them as independently trusted records.
5. Source changes invalidate affected prior verification. Re-run appropriate checks before a fresh completion or release claim.
6. Missing tooling, skipped checks, unsuccessful commands, uncertain outcomes, and incomplete deployment remain visible. No unknown result becomes success.
7. Simulation and deterministic-provider tests are labeled accordingly and cannot qualify live-model generation.

## 5. Repair, continuation, and blockers

Use the persisted task dependencies and rework limits. Diagnose ordinary build/test failures and repair within the authorized scope; a failing check is not automatically a reason to stop and ask the user to do the implementation.

Block the affected operation when requirements are materially ambiguous, access is missing, authority/integrity fails, a required acceptance check cannot run, or remediation would require an unapproved destructive change. Continue independent useful work when it does not depend on that blocker. Report the concrete cause and next required input.

Do not remove a failed observation, reset a budget, weaken a test, or change an approved requirement to obtain a passing status. Use the appropriate editor reopen or controller recovery operation and retain the history.
