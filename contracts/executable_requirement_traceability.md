# Patch contract: executable requirement traceability

**Patch ID:** PATCH-EXECUTABLE-TRACEABILITY-001  
**Scope:** Independent verifier, bounded isolated Node CLI acceptance, external receipt authority and targeted evidence-selection correction.

## Problem and resulting behavior

The verifier previously returned `passed: false` for every requirement because builder-authored stdout cannot prove independent acceptance. This change adds a controller-owned, external data contract with exact requirement → acceptance case → stable test ID mappings. The controller executes every Node CLI case in the existing isolated runner, asserts its observable behavior and signs a source/contract/image/report-bound receipt outside the product workspace. Readback validates that signature and the latest attempt. Missing, duplicate, fabricated, skipped, stale or unsupported evidence remains blocked.

The production HTTP acceptance and approval boundary is unchanged. The supported adapter and remaining limits are documented in [Executable requirement traceability](../lifecycle/EXECUTABLE_REQUIREMENT_TRACEABILITY.md).

## Surgical changes

- Added `engine/verification/requirement-traceability.js` for the strict contract, controller-owned assertions, external receipt/attempt authority and verification API.
- Extended the existing isolated runner with shell-free CLI argument/stdin observations, source/snapshot bindings and an in-process capability for genuine unit-test runners; retained its pinned-image, read-only, non-root, networkless boundary.
- Connected contract execution to `IndependentVerifier.verifyProject`; fixture/injected unit executors quarantine receipts.
- Added an append-order tie-breaker when evidence timestamps are identical, so a failed retry wins over an older passing record.
- Added focused unit and real-Docker qualification suites. Normal CLI/orchestration/policy wiring is recorded by the integrating controller change.

## TDD verification evidence

Initial red run:

```text
node --test tests/requirement-traceability.test.js
Error: Cannot find module '../engine/verification/requirement-traceability'
tests 1; pass 0; fail 1; exit 1
```

Further targeted red tests demonstrated two existing/reintroduced authority gaps before their fixes: an old signed receipt passed without a current external attempt anchor, and equal-timestamp evidence selected the earlier passing record instead of the failed retry. Both tests failed with assertion errors before the corresponding changes.

Current local green run:

```text
node --test tests/requirement-traceability.test.js
tests 28; pass 28; fail 0; cancelled 0; skipped 0; todo 0; exit 0
```

The existing scan-scope and production-readiness regression suites also passed with the initial new tests: 43 tests, 43 passes, exit 0. Fresh integrated verification is recorded in the repository verification report by the integrating controller.

A follow-up red/green test requires the acceptance entrypoint to exist as a regular copied source file before execution. Before the check, a missing entrypoint reached Docker; afterward missing files and directory entrypoints fail closed. The broader `verification`, `autonomous-engine` and `production-readiness` regression run passed 32 tests with exit 0.

Real Docker qualification was invoked locally with the pinned CI runner image. It could not qualify successful execution because Docker is absent (`spawn docker ENOENT`). The positive test failed closed with exit 1. The dedicated integration tests are required on the Docker CI host; local fixtures must not be reported as real isolation qualification.
