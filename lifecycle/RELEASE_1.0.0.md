# ASEF v1.0.0

This first GitHub distribution provides a shared eight-stage engineering workflow for native coding agents. It adds a required architecture decision, dependency-aware task batches, an optional in-process leased handoff, local credential exclusions and machine-readable verification reports. The framework retains explicit boundaries between editor observations, deployment preparation and authorized promotion.

## Installation and migration

Download the npm archive and SHA256SUMS from this release. Verify the checksum in a clean directory with `sha256sum -c SHA256SUMS`. Use Node.js 22 or 24. From an empty tooling directory run

```sh
npm install --ignore-scripts /absolute/path/to/gandhamrajareddy-ai-software-engineering-framework-1.0.0.tgz
./node_modules/.bin/asef init /absolute/path/to/product --editor
```

Open the product, attach its AI_ENTRYPOINT.md and supply the problem statement. Keep real credentials in protected local configuration or the deployment secret manager.

Existing editor workspaces keep their pinned snapshot. Preserve the old workspace, including its evidence, before trying the new release in a separate clean product copy. New workflows require architecture.json at stage 2 and schema-v2 verification.json with executed cases at stage 5. Recreate checks on the current source. To roll back, restore the previous product and its matching pinned snapshot together. Do not mix evidence between runs.

## Supported scope

- Native editor workflows support Node, Playwright, axe, npm audit, pytest and Bandit reports. The static specimen exercises build, local serving, mutation detection and recovery.
- A disposable React, Django REST Framework and PostgreSQL cart replay verifies a session-authenticated increment and committed data after reload. It rejects a simulated write and a wrong-owner write. Other profiles can remain development-only.
- The standalone production controller is limited to its documented stateless Node HTTP single-host profile with separate operator authorization. The provider fixture exercises controller behavior locally.
- These tests do not establish live generation in every editor, arbitrary full-stack qualification, a hosted dynamic deployment or an independent security certification. No npm registry publication is included.

The attached CycloneDX inventory covers the framework npm dependency graph. External application toolchains, example projects, containers and vendored resources require separate inventories.
