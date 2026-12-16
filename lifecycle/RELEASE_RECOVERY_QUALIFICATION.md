# Release recovery qualification

## Patch record

**Patch:** healthy destination recovery and release-lock fencing  
**Baseline:** `e90c62878145f64a527a26a6af1d4333490b431d`  
**Scope:** `node-http-single-host-v1`, one trusted Linux Docker host  
**Date:** 13 December 2026

The original rollback path required the outgoing release to pass staged and routed
acceptance before checking the requested destination. An application that became
unhealthy after successful promotion could therefore block both rollback and a
repair release. The lock broker was observed only during acquisition, allowing a
suspended callback to continue after its broker had exited.

The changes cover `engine/deployment/production-release.js`, qualification
collection/admission, and their recovery/integration tests. Independent operator
signing, image binding, contract verification and authenticated controller state
remain mandatory.

## Release and recovery behavior

- Manual rollback authenticates and freshly verifies the requested retained
  runtime before switching. Two runtimes of the same immutable image are distinct
  destinations; a matching image digest alone cannot satisfy rollback.
- After interrupted container recreation, rollback resolves that same requested
  container/image from the reconciled authenticated state and uses its updated ID.
- Recovery checks the committed release and, if necessary, the previous approved
  release. Only a destination that passes staged and routed acceptance is reported
  as restored. The previous unhealthy version remains retained until normal
  release cleanup can safely retire it.
- When no retained destination passes, the route is explicitly unavailable and
  authenticated state records the failed checks. Status reports a failure. A new
  independently qualified and approved repair is permitted to replace the failed
  release.
- A build or candidate acceptance failure before traffic switching preserves the
  healthy current route. A durable cutover phase distinguishes this case from an
  interrupted switch whose route must be reconciled.
- Container recreation records an intent before Docker starts it. Recovery may
  adopt a replacement ID only for the retained approved image, expected container
  and network, original container ID and this controller's ownership label. This
  establishes identity, not health; the destination still needs acceptance checks.
- Pending recreation of a retained outgoing runtime is reconciled even when a
  different healthy release becomes active, so a resolved outage does not leave
  an unfinishable status transition.

## Additive authenticated state

| Field | Shape and meaning |
|---|---|
| `promotion.cutoverStarted` | `false` while preparing; persisted `true` before changing the route |
| `rollback.cutoverStarted` | The same durable phase for manual rollback |
| `restoration` | `null` or `{requestedAt, cutoverStarted}` while selecting/restoring a retained destination |
| `runtimeRecoveries` | Array of `{container, artifactDigest, network, previousContainerId}`; empty when reconciled |
| `unavailable` | `null` or `{checkedAt, failures: [{artifactDigest, reason}]}` when all retained destinations fail |

Legacy transition intents without a phase are treated as uncertain cutovers.
Successful promotion/recovery clears unavailable and restoration state; confirmed
stop clears these fields and recreation intents. Evidence collectors must not
claim a fully qualified running release while restoration, unavailable state or
nonempty recreation intents remain.

## Lock loss and cleanup boundary

Each release operation has an async ownership scope and cancellation signal.
Broker exit aborts cancellable Docker commands and HTTP probes. State writes,
audit records, route changes and Docker command dispatch check that ownership is
still valid. Completion checks ownership again, and the controller awaits its
callback instead of abandoning it behind a promise race.

Docker commands already accepted by the daemon can outlive an interrupted client.
This does not establish transactional Docker fencing or automatic recovery. The
recorded build, candidate, recreation and transition intents allow the next
authorized controller to reconcile uncertain outcomes. Run `asef deploy recover`
under the same controller contract, inspect `asef deploy status`, and preserve
failed evidence. A recovery failure remains a failure; do not edit authenticated
state to force a success. Supervisor installation remains an operator concern.

Linux route publication flushes the temporary file, atomically renames it and
syncs the parent directory. Windows unit fixtures use a writable renamed-file
handle because directory flushing is not supported there. Actual flush errors
remain fatal. This fixture portability path does not enable the public production
constructor on Windows or establish Windows power-loss durability. The separate
local-process staging adapter allows up to two 30-second Windows identity
observations after CI exposed slow PowerShell startup; exact process identity,
readiness and fail-closed shutdown remain required.

## Qualification evidence

The live qualification collector rejects pending promotion, rollback, stop,
restoration and runtime recreation, as well as an unavailable release. Fresh-trial
admission rejects those same unresolved states. An authenticated pending record is
evidence of unfinished work, not evidence of a qualified running service.

The installed Docker journey also deletes the disposable metrics projection
before collection. The collector reads the authenticated budget authority without
recreating that cache, while retaining provider history, actual artifact identity,
independent acceptance and the operator-signed release scope. The generation
transport remains an explicitly deterministic fixture, not a live provider.

## Verification record

The initial focused recovery run failed on the new unhealthy-release and lock
cases before implementation: 13 passed, 9 failed. The pre-existing operator and
recovery controls continue to be exercised alongside the new regressions.

```bash
node --test tests/production-recovery.test.js tests/production-approval.test.js tests/operator-identity.test.js
```

Local Linux / Node 24 result: **44 passed, zero failed/cancelled/skipped**. The
recovery fixtures execute real state authentication, Ed25519 decisions and public
transition code; their Docker and HTTP boundaries are deterministic fixtures.

```bash
node --test --test-name-pattern='native release lock loss' tests/production-release.integration.js
```

Local result: **1 passed, zero failed/cancelled/skipped**. This uses actual Linux
`flock`, deliberately loses its own broker pipe and proves a fresh controller can
proceed while the stale callback cannot mutate route, state or audit history.

The integrated local suite, including durable budgets and renewable worker
ownership, passed **231/231** on Node v24.24.0 with zero failures, cancellations or
skips (43.9 seconds). `npm run lint` exited zero: **92 JavaScript files, 13 JSON
files**, zero configured critical/high findings. Clean package installation and
public CLI smoke passed. The configured static scans reported zero critical,
high or medium matches across **57 skill files, 33 engine files and 4 benchmark
files**. `git diff --check` also exited zero. Exact-head Windows, Node 22/24 and
Docker CI remain required before merging the resulting pull request.

## Docker qualification still required

The installed-CLI test in `tests/production-release.integration.js` now degrades
an already promoted V2, rolls back to healthy V1, qualifies an approved repair
when both retained releases are unhealthy, and checks that a failed cutover with
no healthy fallback leaves HTTP 503 without an artifact success header. Existing
controller-interruption, Docker restart, artifact retention and shutdown checks
remain in that same test.

```bash
npm run test:production
```

Docker was unavailable in the local implementation environment, so those new
Docker cases have been added for the existing CI gate and are **not claimed as
executed locally**. Real-provider generation and external production deployment
are separate qualifications.

### Linux broker crash regression

The Linux production host requires util-linux `flock --no-fork`. The broker
replaces itself with the pipe reader so its observed PID holds the lock
without descendants inheriting the descriptor. Test with
`node --test tests/production-recovery.test.js` on Linux.

Two controllers use separate lock processes and the same authenticated store.
The test denies a competing release during promotion, kills the broker before
cutover, recovers the prior release, and resumes the stale callback. A retry
may verify the route again. The authorized candidate must have exactly one
activation record and the same runtime identity on retry. Docker and routing
are simulated in this test. The result covers a single local filesystem and
observed broker exit. It does not establish distributed consensus or cancellation
of operations already accepted by a remote daemon.

The separate installed-package integration in `npm run test:production`
runs on a disposable Docker host with the pinned runner image. During a real
route switch it starts a competing CLI process against the same controller
directory. That process must explicitly report lock contention before the
original process is killed. Recovery must restore the old artifact over HTTP.
A new promotion and retry must produce one authenticated activation for the
approved replacement and preserve its container identity. Only the dedicated
CI runner opts into restarting its own Docker daemon.
