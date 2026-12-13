---
name: production-deployment-gate
description: Verify release qualification, artifact-bound approval, and the running production service.
---

# Production Deployment Gate

## Overview
Check release prerequisites and use the configured production controller for authorization and runtime verification.

## Execution Steps
1. Run the gate checker:
   ```bash
   node bin/asef.js gate-check .
   ```
2. Verify all 7 gates:
   - Gate 1: Requirements & Assumptions Traceability (15%)
   - Gate 2: Executable Test Evidence (25%)
   - Gate 3: SkillSpector Security Clearance (20%)
   - Gate 4: Filesystem Grounding (15%)
   - Gate 5: Independent Review (10%)
   - Gate 6: Deployment Ready Dockerfile & Health Check (10%)
   - Gate 7: Release Manifest & Rollback Plan (5%)
3. Treat project-local check results as diagnostics. Production authorization requires the operator-owned acceptance contract, immutable image ID, and a scoped approval. Follow the single-host release instructions in `lifecycle/06_DEPLOYMENT.md`.
