# Renewable worker leases and guarded artifact commits

**Patch ID:** PATCH-RENEWABLE-WORKER-LEASES-1  
**Date:** 2026-12-13  
**Scope:** Single-host JSON task coordination; distributed SQL orchestration remains outside this patch.

## Problem

A healthy task could outlive its fixed worker lease, fail its completion fence, and leave a running task without an owner. Checking a lease before writing an artifact also left a gap in which another process could reclaim ownership before file publication.

## Contract

- `TaskRepository.renewLease(taskId, workerId, fenceToken, ttlMs)` extends only the matching, unexpired lease under the repository lock. It preserves the fence; new claims monotonically increment it.
- Fenced task progress preserves current ownership metadata, including a heartbeat renewal newer than the caller's task snapshot.
- `WorkerPool` retains its `(task, workerId, leaseCtx)` handler signature. `leaseCtx.signal` combines batch cancellation with ownership loss, `assertLeaseOwned()` checks the current owner, and `withLease(syncFn)` holds ownership across a bounded synchronous commit.
- Heartbeats run at one third of the TTL, capped at five seconds. Ownership loss or a failed renewal aborts the task. Timers stop on cancellation and settlement; releasing transient execution returns the task to `READY` without resetting attempts or diagnostics.
- `TaskRepository.withLease(...)` excludes other processes until a synchronous commit exits and rejects asynchronous callbacks or promise results. Its callback receives an ownership assertion for a final expiry check immediately before publication. Network requests, tests, and asynchronous work stay outside this lock.
- Artifact writes check the expected baseline inside the ownership lock, create an exclusive temporary file, flush its content, recheck ownership and the baseline, and atomically rename it. A failed publication preserves prior bytes and removes the temporary file.
- `ToolRegistry.writeArtifact()` keeps authorization, artifact publication, and its write event within the supplied commit boundary. Unowned writes keep their existing API; callers performing task execution must supply the worker's commit boundary and cancellation/lease guard.

## Integration

The coordinator passes `leaseCtx.signal`, `leaseCtx.assertLeaseOwned`, and `leaseCtx.withLease` into TaskRunner's `abortSignal`, `leaseGuard`, and `commitWithLease` options. TaskRunner forwards these to execution context. Provider dispatch checks the guard after any slot wait and immediately before transport. Artifact metadata receives `runCtx.commitWithLease` and `runCtx.leaseGuard`.

## Verification evidence

- Initial red run: `node --test tests/renewable-worker-leases.test.js` failed all five original cases, including a healthy task outliving its lease and a provider-slot waiter missing a cancellation signal.
- Initial green run: all five passed after repository renewal and worker heartbeat/cancellation were implemented.
- Expanded red run: three added artifact/recovery cases failed before locked atomic publication and transient-state release were implemented. They then passed.
- The expiry-during-I/O and cancellation-during-I/O regressions separately failed before their final ownership/cancellation assertions and passed afterward.
- Related regression run: `node --test tests/renewable-worker-leases.test.js tests/hardening-adversarial.test.js tests/production-readiness.test.js tests/autonomous-engine.test.js tests/orchestrator-runtime-hardening.test.js` passed 62 tests before the final expiry assertion was added.
- Final focused run: `node --test tests/renewable-worker-leases.test.js tests/orchestrator-runtime-hardening.test.js` passed all 24 tests, including ten new lease and artifact cases.
- `npm run lint` passed with 89 JavaScript files, 13 JSON files, and zero critical/high scanner findings. `git diff --check` passed.

Tests use local temporary workspaces and dummy execution only. The separate-process commit test pauses publication while another process contends for the same task lock, then verifies that a displaced owner cannot overwrite the committed artifact. No live model or Docker deployment was used for this patch.

## Combined orchestration qualification

The normal coordinator integration test displaces a task owner during execution, observes its combined cancellation signal, preserves the replacement lease, and rejects the stale artifact. The integrated suite contains 11 lease tests and passed all 211 framework tests with test-file concurrency capped at four. The cap retains all tests and assertions and avoids oversubscribing subprocess/HTTP startup fixtures. Full PR CI remains required before merging.
