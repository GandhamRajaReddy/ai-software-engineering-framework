# Release assessment and deployment handoff

> **Status:** UNVERIFIED — template only
> **Execution mode:** [editor observation / standalone controller]
> **Product and revision:** [actual product path, commit, and source identity]
> **Assessment date:** [date]
> **Target environment/profile:** [declared target, or NOT CONFIGURED]

Complete this document from actual results. It is a human-readable handoff, not an authenticated release receipt or permission to promote. Do not pre-check gates, invent evidence IDs/signatures, or replace missing checks with a claimed score.

## 1. Requirements and implementation

| Requirement | Delivered behavior | Actual acceptance/check references | Remaining limitation |
| --- | --- | --- | --- |
| [REQ-ID] | [implemented behavior] | [existing record/test identifiers] | [limitation or none observed] |

List all required features, including error paths. Identify omitted or blocked scope explicitly.

## 2. Verification assessment

| Area | Status: UNVERIFIED / PASSED / FAILED / BLOCKED / NOT APPLICABLE | Evidence and scope |
| --- | --- | --- |
| Requirements coverage | UNVERIFIED | [actual mappings and unmet requirements] |
| Build and functional tests | UNVERIFIED | [commands, source identity, outcomes, skipped checks] |
| Browser and accessibility | UNVERIFIED | [real user journeys, viewport/keyboard checks, limitations] |
| Security and dependencies | UNVERIFIED | [actual scanner/configuration scope and unresolved findings] |
| Review | UNVERIFIED | [reviewer and whether independent or self-review] |
| Deployment qualification | UNVERIFIED | [built artifact, environment, acceptance and readiness results] |
| Release authority | UNVERIFIED | [actual controller approval/receipt references if applicable] |

Justify every NOT APPLICABLE entry. The editor workflow's required checks still apply; this template cannot waive them. Retain failures and stale observations rather than copying their former passing status.

## 3. Deployment handoff

- Artifact and immutable identity: [actual built output/image and digest, or NOT BUILT]
- Target and endpoint: [configured target and observed URL, or NOT DEPLOYED]
- Configuration: [required variable names and secret provisioning location; no secret values]
- Launch/deployment procedure: [commands verified for this product and target]
- Liveness, readiness, and business acceptance: [actual checks and results]
- Supervision, logs, and alerts: [configured controls and their verification status]
- Deployment authorization: [scope/approval required or actually granted]

## 4. Recovery and data safety

- Define the failure conditions and verified healthy recovery destination.
- Document a target-specific traffic restoration procedure and how it will be checked.
- Identify stateful components, migration compatibility, backup ownership, and the tested restore procedure where applicable.
- State which recovery operations were rehearsed and which remain unverified.

Do not substitute generic container-stop or database-downgrade commands for a reviewed recovery plan. Destructive migration reversal or restoring an old backup can lose data; use the product's approved, tested procedure.

## 5. Final observed status

[State what was implemented, verified, packaged, and actually deployed separately. Identify remaining blockers and the next necessary input. A deployed URL alone does not establish production qualification.]
