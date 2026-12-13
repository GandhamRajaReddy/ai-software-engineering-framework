# Independent execution-budget checkpoint

## Scope and patch contract

The local budget journal authenticates its contents and detects incomplete restoration. Restoring an internally consistent old journal, key and anchor together requires an independent reference to detect. This patch adds a remote monotonic witness to `ExecutionBudgetStore`, passes its options through `MetricsCollector`, and provides a small operator-managed HTTPS witness. It does not deploy or provision a remote service automatically.

The witness records a controller identity, an authority-key fingerprint, a generation and a history hash. A committed allowance change must be acknowledged by the witness before the controller API returns successfully. Every authority read and admission makes a fresh authenticated lookup. Restoring an old complete local authority while retaining the current witness blocks subsequent dispatch and resume.

Unwitnessed local fixtures remain supported only when their caller does not require a witness. The production caller must set `requireBudgetCheckpoint: true`. Once an authority contains a witness policy, omitting configuration or setting that flag to false cannot downgrade it. Existing local authority is never silently enrolled into a new witness.

Changed implementation paths are `engine/persistence/execution-budget-store.js`, `engine/observability/metrics-collector.js`, and the `checkpoint-*`/`execution-budget-checkpoint.js` modules in `engine/persistence/`. Dedicated regression coverage is in `tests/execution-budget-checkpoint.test.js`. Production profile admission and qualification protocol integration are separate caller changes.

## Trust boundary

The operator must retain the witness in an independently administered storage and backup domain, outside every controller/product backup or restore operation. A directory elsewhere on the same host is not evidence of off-host independence. HTTPS authenticates the service endpoint; signed receipts authenticate the witness key. Neither mechanism proves where that service stores its state.

The reference service's signed file detects corruption and use of the wrong signing key. Its file lock and compare-and-set protect cooperating service processes on one host. They do **not** make that file intrinsically resistant to restoration by its own administrator. Production use therefore requires independently enforced retention/rollback protection and audited recovery for the witness state. This patch does not claim a KMS, hardware-counter, consensus, or managed-database guarantee that it has not implemented.

If an operator rolls back both the controller and the witness to matching old states while retaining the signing key, a fresh signed response can be indistinguishable from an original response at that point in history. The protocol cannot detect that coordinated rollback. Compromise of the witness signing key or of a controller authorized to submit arbitrary new history is also outside this backup-rollback guarantee.

Deleting witness state causes startup or requests to fail. Restarting the service does not recreate state. The controller API has no create, reprovision, reset, delete, or rollback operation. The operator CLI refuses to initialize an existing state path/key or reprovision an existing controller ID. Deleting state and issuing fresh operator commands is a trust-domain reset, not automatic recovery, and must never be used to reset an existing run's allowance.

## Wire protocol and identity

The HTTPS endpoint is `POST /v1/checkpoint`, with JSON and a controller-specific bearer credential. Protocol version 1 supports `lookup` and `cas`. A controller must already have been provisioned by the operator. The virgin head is:

```json
{"authorityId":null,"generation":-1,"historyHash":null}
```

Each committed head contains a SHA-256 fingerprint of the local authority key, the journal sequence and its authenticated record hash. A CAS carries complete `expected` and `next` heads. It may advance exactly one generation, and it may not change an already bound authority fingerprint. The witness changes state only when the current head equals `expected`. Repeating the identical `next` head after a lost response is idempotent. An older duplicate after further progress returns the current head and the client rejects it.

Every request contains a new cryptographically random 256-bit nonce. An Ed25519 receipt signs the protocol version, witness public-key identity, controller identity, nonce, canonical request digest and current head. The canonical request digest covers the operation and both expected/next heads. The client verifies every field and the pinned Ed25519 signature. No previously stored receipt or local receipt cache substitutes for a lookup. A captured valid response cannot satisfy a new nonce.

The genesis journal state and admitted run pin this public policy:

```json
{
  "version": 1,
  "mode": "remote-monotonic",
  "endpoint": "https://witness.example.net/v1/checkpoint",
  "controllerId": "controller-project-17",
  "witnessId": "SHA256_OF_ED25519_SPKI",
  "transport": "https",
  "tlsCaFingerprint": null
}
```

The controller ID, endpoint, pinned signing key, transport policy and custom CA identity cannot change during that authority's history. The credential itself is not written into journal state, run manifests or receipts. Service credential maintenance must preserve the monotonic controller binding. The reference CLI deliberately has no reset or rotation shortcut; operators must review any required credential/signing-key migration.

## Commit ordering and crash behavior

The local authority lock serializes local readers and writers. The witness has its own independent compare-and-set lock; a clone at another controller path cannot rely on the first controller's local lock.

1. Read and authenticate the complete local journal and anchor. Check the pinned witness policy.
2. Fetch a new signed witness head. Reject a different authority identity, a witness ahead of the local journal, or a differing history hash at the witness generation.
3. If the witness is behind a complete authenticated local tail, publish each next record by CAS in order. Do not run the caller's new mutation until this recovery completes.
4. Calculate the requested state transition and append its complete authenticated journal record. Flush the file and directory.
5. Atomically replace the local authenticated anchor, flush its file, and flush the directory.
6. Submit CAS from the previously verified witness head to the new record. The service atomically writes its signed state, flushes the file and directory, then signs the response.
7. Verify the fresh receipt matches the exact proposed head. Only then return success; projection writes and provider execution follow their existing boundaries.

| Interruption or restoration | Result before more work can proceed |
| --- | --- |
| Before the journal append | No new allowance has been acknowledged or consumed |
| Complete journal append before anchor update | Authenticated complete append is retained; recovery advances the witness conservatively |
| Local anchor durable before CAS | New execution remains blocked; recovery publishes the complete local record |
| Witness commit durable but response lost | Caller receives failure; a later fresh lookup recognizes the exact committed head without charging again |
| Same expected generation submitted by competing clones | At most one differing next head succeeds; the losing divergent local history remains blocked |
| Old complete controller journal/key/anchor restored | Current witness is ahead or diverges; dispatch/resume fail closed |
| Every controller authority file deleted | Bound witness refuses a replacement authority; initialization fails |
| Old or foreign authority-key pair restored | Remote authority fingerprint or local enrollment policy fails |
| Witness/configuration/credential missing or unavailable | No fallback, automatic reprovision or successful allowance grant |
| Captured, altered or wrong-controller receipt supplied | Signature, nonce, request digest or identity validation fails |

An unacknowledged change can consume an allowance conservatively. Recovery does not refund an uncertain operation merely because the caller did not receive success. A CAS conflict requires recovering the winning complete local history; arbitrarily choosing a lower head or discarding a losing tail is not supported. A torn restore is checked against the witness before any trailing bytes are discarded, so an old restored anchor cannot cause potentially committed evidence to be erased during a failed recovery.

## Operator setup

Run these commands only in the independent witness environment. The directories and credentials below are examples. Use the service account and filesystem permissions appropriate to that environment. Supply a valid TLS certificate/key for the witness hostname; the reference service supports a private CA through the controller's `caFile` setting.

```sh
umask 077
mkdir -p /etc/asef-witness /var/lib/asef-witness
openssl rand -hex 32 > /etc/asef-witness/controller-project-17.token

node /opt/asef/engine/persistence/checkpoint-witness-cli.js init \
  --state-dir /var/lib/asef-witness/state \
  --signing-key /etc/asef-witness/signing.pem

node /opt/asef/engine/persistence/checkpoint-witness-cli.js provision \
  --state-dir /var/lib/asef-witness/state \
  --signing-key /etc/asef-witness/signing.pem \
  --controller-id controller-project-17 \
  --token-file /etc/asef-witness/controller-project-17.token

node /opt/asef/engine/persistence/checkpoint-witness-cli.js serve \
  --state-dir /var/lib/asef-witness/state \
  --signing-key /etc/asef-witness/signing.pem \
  --host 0.0.0.0 --port 8443 \
  --tls-key /etc/asef-witness/tls-key.pem \
  --tls-cert /etc/asef-witness/tls-chain.pem
```

`init` requires a nonexistent state directory and signing-key path. It generates an owner-readable Ed25519 key and prints only its public key and identity. Keep the state directory and private key protected and recover them according to the independent retention policy. `provision` creates one immutable controller binding with a virgin head; it refuses an existing identity. `serve` requires existing authenticated state and does not provision on request.

Copy the controller's bearer credential through the operator's protected secret-distribution mechanism. Never put the token value on a command line. On the controller, place a configuration file and token outside the project/controller backup root. Both must be regular files with exactly one filesystem link and no final-path symlink, owned by the current controller service UID and inaccessible to group/other users (for example, mode `0600` or `0400`). Install their owner explicitly when the operator and service account differ. Paths resolving into the backup root and hardlinked aliases of private files are rejected too:

```json
{
  "version": 1,
  "endpoint": "https://witness.example.net/v1/checkpoint",
  "controllerId": "controller-project-17",
  "witnessPublicKey": "-----BEGIN PUBLIC KEY-----\nPUBLIC_KEY_FROM_INIT\n-----END PUBLIC KEY-----\n",
  "authTokenFile": "/etc/asef/controller-project-17.token",
  "timeoutMs": 1000
}
```

Set `ASEF_BUDGET_CHECKPOINT_CONFIG=/etc/asef/controller-project-17.json`. For a private TLS CA, also set `caFile` in that JSON to an external absolute certificate path. The exact CA contents are pinned in the run policy. Public TLS still uses normal hostname and certificate validation. Custom CA files may be publicly readable but must not be group/world writable or final-path symlinks. Files are checked through an opened descriptor, capped at 64 KiB, and rejected if the observed file identity changes while opening. No insecure TLS switch or redirect following is available.

UID/private-mode enforcement applies to the Linux/POSIX production host. Node's Windows mode/uid fields do not establish ACL ownership, so Windows operators remain responsible for equivalent restrictive ACLs. Portable Windows control-plane test results do not qualify Windows as a production host and must not be presented as Windows ACL assurance.

Library callers can pass the same object or its external absolute configuration-file path as `budgetCheckpoint` and set `requireBudgetCheckpoint: true`. `MetricsCollector.readAuthority(projectDir, options)` accepts the same options. `configuredCheckpoint(projectDir, options)` constructs a client and exposes `.policy` without writing any local authority; `.lookup()` performs a read-only preflight against the preprovisioned controller. Neither preflight step binds or consumes the virgin head, and the controller directory need not exist yet.

## Synchronous transport and watchdogs

Existing budget APIs are synchronous. The adapter starts a fixed Node helper with `shell: false`, a clean environment, a bounded stdin message, a 16 KiB response cap, and a hard subprocess deadline. Credentials travel on stdin, not argv or logs. The helper accepts only its configured endpoint, verifies HTTPS normally, and does not follow redirects. The default network deadline is 1,000 ms; configuration allows 100–10,000 ms with an additional bounded subprocess startup/termination allowance.

The child process prevents asynchronous HTTP from changing the budget transaction contract; it does not make synchronous waiting nonblocking. One operation can perform several fresh lookups and a commit. Production worker leases must accommodate these synchronous critical sections, and the ownership guard must recheck its fence before side effects. A witness outage stops authority operations; it must not become an excuse to extend a lease or release an uncertain charge.

Use `assertRunDeadline()` for cheap deadline observation. It compares the original scalar deadline from a previously verified load or successful commit without a network request. It does not authorize dispatch or spending and does not replace `assertRunActive()`, `read()`, claims, reservations or commits. Normal authority operations always require their fresh checkpoint check.

The provider-dispatch callback rechecks local pipeline control, local worker ownership, cancellation and this original deadline after the final durable dispatch acknowledgement. It performs no new remote read in that final interval. A synchronous witness wait can prevent timer callbacks from firing, so an abort signal alone is insufficient. If the deadline or lease expired while the commit waited, transport is blocked and the dispatched reservation remains conservatively uncertain; it is not refunded or recreated.

Cleartext HTTP exists only for explicitly requested loopback tests. It cannot satisfy `requireBudgetCheckpoint: true`; even a supplied `allowInsecureLoopback` option is rejected by strict admission. The regression/installed-CLI fixture instead uses a real separate HTTPS service and an ephemeral test CA.

## Restore and migration procedure

Restore the complete latest controller authority that matches the independent witness. Keep existing witness state intact throughout. If the controller is behind, locate the winning complete history; do not roll the witness back to the backup. If the controller has an authenticated forward unacknowledged tail, normal recovery may finish publishing that tail conservatively. Missing/incomplete authority and divergent forks require operator investigation.

There is no automatic migration for legacy local-only runs, no automatic authority-key rotation, and no endpoint/controller identity rebinding. Preserve the original history, reconcile known and uncertain provider usage, and complete a reviewed migration or explicitly authorize a separate new run with its own controller identity. Creating a new identity is not continuation of the old run and must not be used to evade its consumed limits.

## Verification evidence and limits

The initial red run of `node --test tests/execution-budget-checkpoint.test.js` reported **3 failed, 0 passed, exit 1**: the strict requirement was absent and the usable independent witness service did not exist.

The first implemented pass with `tests/execution-budget-durability.test.js` reported **18 passed, 0 failed, 0 skipped, exit 0**. The expanded command `node --test tests/execution-budget-checkpoint.test.js tests/execution-budget-durability.test.js tests/renewable-worker-leases.test.js` reported **37 passed, 0 failed, 0 skipped, exit 0**. It adds actual controller exits around each persistence boundary, a witness process crash after its durable CAS, fresh receipt replay and identity failures, multi-process CAS competition, strict TLS/configuration checks and watchdog isolation. The final integrated command/count belongs in the central verification report.

Follow-up review added permission/ownership/link rejection, preservation of a witness-ahead torn tail, and actual HTTPS redirect, oversized-response and timeout cases. The follow-up command `node --test tests/execution-budget-checkpoint.test.js tests/execution-budget-durability.test.js` reported **29 passed, 0 failed, 0 skipped, exit 0**. Permission/symlink, hardlink and torn-tail regressions were each observed failing before their fixes. After the final single-link condition, the targeted configuration, torn-tail and HTTPS transport tests reported **3 passed, 0 failed, 0 skipped, exit 0**. `npm run lint` reported **100 JS files, 13 JSON files, 0 critical/high security findings**. These are local component results; integrated CI and platform counts belong in the central report.

The tests start the actual reference service in a separate local process, generate temporary credentials and a real ephemeral TLS certificate, retain its state outside the controller directory, and restore a full old controller authority. They demonstrate local protocol/crash behavior, not an externally operated deployment. OpenSSL is required to create the test TLS material; the fixture also resolves the Git-for-Windows executable when it is not on PATH.

No paid provider, external witness deployment, Docker deployment, host power-loss qualification, or independently protected storage deployment was performed for this component. Windows lacks the same directory-fsync operation through Node; passing process-crash tests there does not establish identical host-power-loss durability. The reference state store is intended for a bounded, single-host witness and requires separate qualification before clustered/shared-filesystem operation.
