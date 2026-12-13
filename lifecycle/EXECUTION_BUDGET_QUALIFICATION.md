# Durable execution limits

## Patch contract

This change prevents controller restarts or missing projections from recreating task attempts, provider spending allowance, rework cycles, or run time. It changes `engine/runtime/task-runner.js`, `engine/observability/metrics-collector.js`, and `engine/orchestrator/pipeline-manager.js`, and adds `engine/persistence/execution-budget-store.js` and focused regression tests. Provider transport dispatch classification and renewable worker leases integrate through the existing coordinator, in separate changes.

The journal is controller-owned execution authority. `metrics.json` and task snapshots are projections. Their absence does not grant a new allowance. Legacy workspaces that have metrics without this authority are rejected; there is no implicit zeroing or automatic adoption of unauthenticated legacy counters. Preserve the original workspace and reconcile its history before an explicit, reviewed migration or a separately authorized new run.

## State and crash ordering

The authority consists of `execution-budget.jsonl`, `execution-budget.key`, and `execution-budget-anchor.json` under the controller state directory. Every complete record contains the execution state, a sequence number, a previous-record hash and HMAC authentication. The key is created with owner-only permissions. A durable authenticated anchor detects missing acknowledged records.

The controller flushes a journal append before advancing the anchor and then writes the projection. A crash after the append can conservatively consume an attempt or spending reservation even if its caller never received an acknowledgement. A crash before the projection is written cannot erase the journaled charge. Recovery accepts a complete authenticated append beyond an older anchor, and discards only an incomplete trailing append after validating all acknowledged records. Missing keys, anchors, committed records, or altered authenticated records stop execution.

Task attempts are claimed before invoking implementation work. The same task and execution epoch cannot exceed its recorded attempt count after restart or task snapshot loss. Completed tasks have authenticated input/output/definition metadata; reuse requires matching files and restores the fenced task projection. A controller-side governance wait that occurs before implementation retains an audit record without consuming an implementation attempt. An interrupted execution consumes its claim conservatively; it is never silently refunded as unused work.

Successful completion authority and the task projection are published inside the worker's synchronous ownership guard when available. Tests and provider waits remain outside that critical section. A stale worker must not publish a reusable completion.

Once that completion is durably recorded, a caught projection or telemetry write failure throws `TASK_COMMIT_RECOVERY_REQUIRED`. It unwinds the worker batch rather than requesting another implementation attempt or verification rework cycle. A subsequent resume reconstructs the task from the authenticated completion if its definition, inputs and outputs still match.

## Limit semantics

- `taskRetries` defaults to **1**: at most two implementation attempts for each task in an authorized epoch. Admitted stage dispatches use the same attempt limit. A fresh epoch must match the authoritative deployment/verification rework counters.
- `maxReworkCycles` defaults to **1 per kind**. Verification and deployment each have their own limit, so a run may consume up to two rework cycles at that default. A repeated claim for the same transition does not increment counters again.
- `wallClockMs` defaults to **1,800,000 ms**. It is an absolute deadline fixed at first successful run admission. Downtime and approval waits count toward it. Resume does not extend it. A completed run can still be inspected after expiry, but it cannot perform additional autonomous execution.
- Token and estimated USD limits remain fixed on resume. Unknown dispatched usage remains reserved until reconciled; known usage remains charged after projection loss.
- Cost admission uses integer picodollars. Charges/reservations round upward, limits round downward, and display numbers do not determine admission. Extremely small nonzero charges therefore cannot disappear through six-decimal rounding.

The run manifest records the execution-budget protocol version. If the authority files are all removed while that admitted-run marker remains, execution fails closed instead of initializing a new allowance.

## Verification evidence

The initial red run was:

```text
node --test tests/execution-budget-durability.test.js
tests 6; pass 0; fail 6; exit 1
```

It reproduced lost spending after metrics deletion, lost usage after a real child exited before projection publication, reset retries after a real child died on its final attempt, absent durable deadline/rework APIs, and sub-microdollar cap bypass.

After implementation and additional boundary coverage:

```text
node --test tests/execution-budget-durability.test.js
tests 12; pass 12; fail 0; skipped 0; exit 0
```

The tests include child exits after journal commit/before projection, after journal commit/before anchor advancement, during the final task attempt, and after stage dispatch claims. They also cover missing authority, torn tails, committed truncation, tampering, pinned policy/deadline, idempotent rework claims, cost precision, and reconstruction of a completed task without another execution.

Related checks executed in the isolated change worktree:

```text
node --test tests/execution-budget-durability.test.js tests/workflow-control.test.js
tests 22; pass 22; fail 0; skipped 0; exit 0

node --test tests/workflow-control.test.js tests/provider-evidence-durability.test.js tests/orchestration-durability.test.js tests/production-readiness.test.js
tests 41; pass 41; fail 0; skipped 0; exit 0

node --test tests/workflow-contract.test.js tests/autonomous-engine.test.js tests/execution-budget-durability.test.js
tests 31; pass 31; fail 0; skipped 0; exit 0

npm run lint
Lint OK: 90 JS files, 13 JSON files, 0 critical/high security findings.
```

The 31-test run preceded the twelfth new completion-reconstruction regression. Counts describe those exact commands at their execution time; they are not a claim of full integrated CI qualification. No paid provider, Docker deployment, host power-loss, or Windows run was executed for this patch locally.

A subsequent peer-review regression injected a caught `EIO` separately into the completed-task projection and success telemetry. Before the follow-up fix, both cases regenerated already completed work: the focused test reported 0 passed / 3 failed, including the parent test. After the typed recovery boundary, the complete `tests/execution-budget-durability.test.js` suite reported **15 passed, 0 failed, 0 skipped**, exit 0. Both failure cases execute the implementation exactly once, preserve one claimed attempt, and recover through authenticated replay.

## Operational limits

The local-only journal and anchor protect the current controller's recorded history. They do not detect replacement of the entire controller directory, key and anchor with an internally consistent older backup. The [independent budget checkpoint](EXTERNAL_BUDGET_CHECKPOINT.md) adds an operator-provisioned HTTPS witness, fresh signed lookups and durable compare-and-set acknowledgement before execution authority returns. Production callers must require that checkpoint. Witnessed histories cannot silently downgrade when configuration disappears. Keep the authority together in protected backups and do not manually truncate or rotate its journal. The witness must be retained in a separate rollback/backup trust domain; a local test service does not qualify that operational independence.

Linux journal and anchor ordering includes directory fsync. Windows does not expose the same directory-fsync operation through the Node filesystem API; the child-process crash tests do not establish host-power-loss guarantees. The journal stores complete state per mutation for the bounded single-host profile; large-scale compaction and distributed scheduling require their own qualified protocols.
