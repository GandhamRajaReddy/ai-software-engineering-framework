# Qualify the actual editor-to-product workflow

The default user journey is unchanged: open the product, initialize with `init --editor`, and give the native coding agent `AI_ENTRYPOINT.md` plus a concrete problem. Qualification measures whether that journey works in the actual client, with its actual tools and permissions.

## Distinguish the evidence

| Evidence | What it establishes |
| --- | --- |
| Framework unit/integration tests | Tested coordinator, installer, parser, and failure-handling behavior. |
| Installed specimen replay | The distributable CLI can take a pre-existing product through the stages, execute real checks, and reject invalid delivery. No model generates new code during the replay. |
| Native-editor trial | An identified editor/client session builds or modifies a product from its predeclared problem and retains real verification. |
| External deployment trial | The observed artifact is deployed to a separately identified host, its behavior is checked, and recovery is exercised. |

Do not substitute one row for another. A local ChatGPT coding-tool session is not a Codex, Claude Code, Antigravity, or Copilot client qualification. Token/cost fields stay unavailable unless the client supplies observed telemetry; they must not be guessed or recorded as zero.

## First retained specimen

The [workshop problem](../benchmarks/editor-campaign/workshops-problem.md) declares eight requirements before implementation. The [specimen](../examples/editor-workshops/) is a bounded static directory with real filters, search, details, deep links, keyboard behavior, and an allowlisted HTTP runtime. Its [local record](../benchmarks/editor-campaign/workshops-report.md) preserves successful commands and browser prerequisites that blocked the local trial.

Run its installed-package replay from the framework checkout:

```bash
npm ci
npm ci --prefix examples/editor-workshops
# Install the project's pinned browser through the normal Playwright mechanism.
cd examples/editor-workshops
npx --no-install playwright install --with-deps chromium
cd ../..
npm run test:editor-product
```

The runner packs and SHA-256 hashes ASEF, installs it in a fresh temporary directory, initializes a separate product with preserved instructions, follows the public editor CLI, and copies the pre-existing specimen at implementation. It runs actual build, Node TAP, Playwright, axe-core, and npm-audit checks. It maps the predeclared requirements to executed case IDs, records delivery, intentionally changes built output, proves delivery is invalidated, then rebuilds and rechecks within the original rework allowance. This intentional fault is identified separately from accidental product failures.

Results, failed commands, retained observations, tool reports, stage artifacts, and the package digest are written to `editor-qualification-results/<trial-id>/` even when a check fails. Each invocation creates a fresh timestamp/UUID directory so a retry preserves earlier failed trials and their evidence. CI retains those files as a workflow artifact for 30 days. Copy results to durable project evidence storage before artifact expiry when a long-lived qualification record is required. The runner never deploys externally, invokes a paid provider, or creates production-controller authority.

## Native-editor campaign protocol

1. Predeclare the case, problem, requirement IDs, acceptance expectations, permitted stack, hosting scope, time/rework limits, and evaluation procedure. Keep the denominator of all selected trials.
2. Pin the ASEF package/snapshot digest. Record the actual editor and version, model identity if exposed, tool availability, session start, and human interventions. Keep secrets and private customer data out of public trial records.
3. Start with a fresh product or an explicitly identified existing application. Attach its entry point and submit the original problem. Retain the transcript or an appropriately redacted session log through the client's supported export mechanism.
4. Let the native agent perform requirements, design, implementation, verification, and repairs. Preserve its original goal and failed attempts. Do not quietly replace the task with an easier one or hand-code corrections without recording intervention.
5. Exercise browser journeys, accessible states, security assertions, and production build output. Inspect the actual assertions and report files. Schema-valid reports alone cannot establish semantic completeness.
6. Interrupt a session and resume from recorded state. Verify that task progress, outstanding failures, and rework limits remain intact.
7. Deploy only when a specific destination and authorized access are available. Record actual URL/release identity, health and business behavior, rollback/recovery outcome, and an explicit `not-performed` or blocked result otherwise.
8. Record `passed`, `failed`, `blocked`, or `not-run` for every trial. Separate first-attempt success, bounded-repair success, and human-assisted success. Report all outcomes and available usage/time data.

Start with the workshop/static case in each client. Expand into existing-app changes, REST APIs, authentication, database-backed applications and SaaS only with the corresponding report adapters, realistic acceptance contracts, credentials, data safety and operational prerequisites. Those case families are a roadmap, not qualifications inherited from the skill catalog.

## One editor architecture

The project bridges for Codex, Claude Code, Antigravity and GitHub Copilot all refer to the same entry point, lifecycle, skill registry and CLI. Specialist personas are responsibilities the native agent may follow; they are not a claim that independent processes or reviewers were spawned.

The competing IDE-host MCP proposals in PR #7 and PR #8 are superseded by the native-editor direction. Their branches/diffs preserve useful future ideas: bounded transports, synchronous request expiry, lease-scoped submissions, explicit production denial, and honest unmetered usage. Any future adapter must use one reviewed protocol, reject expired/stale submissions before acceptance, validate configuration paths, and pass a real client startup/assignment canary. It must not create a third competing lifecycle or require another model API for ordinary editor use.

### Consolidated in-process handoff

The integration of the two historical IDE branches keeps one optional work queue in
`engine/runtime/ide-agent-bridge.js`. A trusted host can call
`createEditorBatch(projectDir, { host, timeoutMs, signal })` for the current stage 4
batch. Consume `bridge.nextWork()`, reply through `submitWork` or `failWork` with
the supplied work ID and lease token, and await `completion`. Call `close` on
disconnect. The queue bounds pending work and rejects expired and duplicate
replies. Leases are in-memory and do not survive process exit. Use the normal
editor context to resume. The coordinator must inspect the joined files and
checkpoint results separately. No MCP server, host configuration writes, new
controller backend or release authority is enabled by this integration.

## Supervisor verification of dynamic journeys

For Linux disposable v2 trials, a **trusted external supervisor** may require a separate Ed25519 verdict. Load `engine/verification/dynamic-acceptance.js` from an independently pinned installation outside the product. Keep the product and coding agent away from the verifier account, trusted interpreter and signing keys. Freeze the source and dist tree for the entire review. Provision the disposable application and a private mode-0700 fixture directory outside the product, with the read-only observer's mode-0600 .env.asef-test as described in [the workflow](EDITOR_WORKFLOW.md). Only reviewed v2 journeys are supported. Browser-only requirements need another verifier.

The relying process pins the public key and the protected contract before issuing a challenge. A separate verifier process takes the challenge over a trusted channel and uses a dedicated Ed25519 private KeyObject. Do not pass key bytes through the CLI or load either key from product state.

```js
// Relying process
const pending = issueReview({ projectDir, reviewerFile }, pinnedPublicKey);
// Send only pending.challenge. Keep pending.consume in this process.

// Verifier process, using its own trusted paths and key
const envelope = runReview({ projectDir, reviewerFile, fixtureDir, python, privateKey, challenge });

// Relying process, once the signed envelope arrives
const verified = pending.consume(envelope);
```

Use an absolute trusted Python executable. Both processes read the same immutable inputs. The probe reads the contract via stdin and never reads the editor workflow or product tests. It checks the committed state, other owner, migrations, fresh reads and loaded script identities. The signed result binds the challenge nonce, source, dist manifest, reviewer and probe digests, ordered case IDs, operations and report digest. Refuse errors and issue a new challenge after a five-minute expiry or supervisor restart. A successful consume is single-use. Keep the signed result in supervisor storage.

Challenge version 2 requires a signed `reports` object with fixed-schema
`journey` and `runtime` results. The digest is SHA-256 over the UTF-8 bytes
of `JSON.stringify(verdict.reports)`. Preserve field order during transport.
The consumer independently checks the report digest, timestamps, migration
baseline, case order, operations, access denials, persistence assertions and
script hashes against its own inputs. Keep the clocks within one second of
each other. Upgrade both endpoints together and obtain a fresh challenge.
Older digest-only verdicts cannot satisfy this contract. The evidence records
test identities and outcomes, with no raw API bodies or database rows.

The installed replay runs this path against a real fixture with an ephemeral key and checks negative controls. The retained public key is for inspecting that trial only. A local replay does not prove independent human authorship, OS isolation between accounts, full server image identity or production authority. The standalone controller never accepts this verdict as operator approval.

## Local Django service graph (ASEF-105)

On a disposable Linux host with Docker Compose v2, Python 3.12, Node 22 or 24 and
the repository dependencies, run the same protected v2 replay as CI from the checkout.

```bash
python -m pip install -r tests/dynamic/requirements.txt
python -m playwright install chromium
/usr/bin/python3 tests/dynamic/review.py
```

The installed graph under `engine/qualification/django` is limited to the trusted
cart and booking fixture. It downloads pinned runtime wheels for the host platform
(use Linux x86-64 with the same Python minor as the image). The offline Docker build
receives only the Dockerfile, requirements, wheels, fixture server and built React bundle.
The supervisor performs migrations and seeds disposable users. The web container
runs as UID 65534 with a read-only root, a restricted application role and no database
admin secret. PostgreSQL and HTTP use random loopback host ports. The observer
uses a separate read-only role.

The trial checks health, role privileges, anonymous denial and exact bundle bytes,
exercises negative and successful journeys, restarts the same web image, then checks
persisted state through API and browser reads. The exit trap removes the Compose
project and checks for leftover containers, volumes and networks. On interruption
inspect `docker compose ls -a` for the exact trial project before cleanup.
Inspect `editor-qualification-results/cart-*.json` for status, attempts and
`restartedWebImage` (local Docker image ID, null for the legacy host trial).
Only trust a successful exit and completed record together. Replays use synthetic
credentials, a test WSGI server and fault flags. They grant no hosted deployment,
backup recovery or production approval.

Parallel observers may briefly see both names while the file lock publishes
its owner atomically. Preflight waits up to 20 five-millisecond intervals for
that two-link state to clear. Persistent links still block observation. Inspect
the owner and running checks before attempting recovery. Never remove a live lock.

### Database recovery and duplicate booking drill (ASEF-109)

The v2 replay holds a PostgreSQL row lock while two authenticated requests from
the same owner attempt the same reservation. It must observe both requests waiting
in PostgreSQL before releasing the lock. Exactly one response must succeed and
the other must report conflict. A serial test cannot satisfy this condition.

The supervisor streams a custom-format dump into memory and restores it into
a fresh database on the disposable server. It compares booking and cart rows,
both users, sessions, migration history and selected role grants. It applies and
reverses an additive column migration on the restored database and repeats the
checks. Only an archive hash, contention count, response codes and verification
flags enter the retained recovery record. The dump contains test sessions and
must never be uploaded. The subsequent signed journey starts from a reset fixture.

The same run also starts a second PostgreSQL cluster in a separate Compose
project with its own volume, network and administrator secret. The supervisor
compares PostgreSQL system identifiers and recreates the two grant targets as
NOLOGIN roles. It requires pg_restore to reject a truncated archive without
leaving public tables, then restores the complete archive and compares the
same rows and grants. Both `freshCluster` and `truncatedRejected` must be true
in the retained record. The exit trap checks cleanup of both projects.

These checks run on one Docker host without a cloud account or domain.
They do not exercise application login on the recovery cluster, credential
rotation or traffic cutover. Cross-host recovery, competing rental intervals,
off-site backups and measured production recovery objectives require separate trials.

## Supervised HTTPS staging (ASEF-106, experimental)

Use only a separately authorized, disposable deployment of the Django profile.
The verifier mutates real test data. A trusted operator must pin the canonical DNS
origin, deployment ID, immutable image digest and distinct Ed25519 host and review
keys outside the product. Configure network egress to that origin only. Supply
synthetic sessions on that host, a trusted TLS chain for Node and Playwright, and
a protected loopback tunnel to the read-only observer database on the same
deployment. Never give the product the host signing key or trust its self-report.

```js
// Both parties independently pin the same staging configuration.
const staging = { origin, image, rollout, hostKey }
const pending = issueReview({ projectDir, reviewerFile, staging }, publicKey)
// On the protected verifier, after receiving the challenge
const envelope = await runStagingReview({
  projectDir, reviewerFile, fixtureDir, python, privateKey, staging,
  challenge: pending.challenge
})
// On the relying side
const observed = pending.consume(envelope)
```

The independent host agent handles GET at
`/.well-known/asef-runtime?nonce=<64 lowercase hex>`. Inspect the actual serving
image, health and rollout, and resolve source and build hashes from verified build
provenance. Refuse unknown mappings. Return HTTP 200 with only the 128 lowercase
hex characters of the Ed25519 signature over UTF-8 JSON.stringify of these
ordered fields. The host fingerprint is SHA-256 of the DER SPKI in lowercase hex.

```js
({ schemaVersion: 1, purpose: 'asef-serving-host', nonce,
   origin, image, rollout, host, source, build, healthy: true })
```

The verifier checks different nonces before and after the reviewed browser, API
and database operations. The relying process verifies both signatures. For a
rollback drill restore the prior deployment under a fresh rollout ID, provision
clean test accounts and repeat with the prior pinned inputs and a fresh challenge.
Retain both verdicts and the operator recovery log. The editor static observer
cannot assert this state. Production approval stays separate. CI covers a local
TLS agent and disposable journeys separately. No public host, external rollback
or provider integration is qualified by these tests.

## Native batch deadlines (ASEF-110)

The timeout for `dispatchEditorBatch` covers the entire batch from input
preparation after the initial snapshot through final source validation. It
defaults to five minutes and accepts 1 to 900000 milliseconds. Serial tasks
share the same budget. At expiry the coordinator signals cancellation and
rejects late output, including synchronous results returned before the timer
can fire. A task never handed to an adapter is recorded as `not-started`
without usage. Check the batch outcome before using any individual result.

Adapters must stop their own subprocesses on cancellation. The coordinator
cannot interrupt synchronous JavaScript while it holds the event loop.

## Native usage measurements (ASEF-112)

A trusted native adapter can report one measured invocation per task using the
third argument of `run(payload, signal, report)` in `dispatchEditorBatch`.
Call `report({ client, invocationId, inputTokens, outputTokens, costMicrosUsd })`
before returning or throwing. Use an opaque unique ID from the client and
the campaign client identifiers. Counters are nonnegative safe integers.
Omit unavailable counters. Omit the call entirely if telemetry is unavailable.
Never substitute estimates. An explicit measured zero is valid.

For a context packet outside dispatch, use `meterContextPacket(packet)` from
`engine/editor/context-packet.js`, call its optional `report` once and keep
`finish()` in the trial record even after errors. The packet digest covers
pretty JSON plus a newline. Dispatch measures compact JSON before handing off.
These byte counts exclude subsequent client reads, tools and conversation text.

Use `summarizeUsage(records)` from `engine/editor/native-usage.js` across
comparable attempts. Duplicate client invocation hashes fail. Any missing
measurement makes the corresponding total null. Records retain hashes, byte
counts, client ID and available counters without prompts, source or raw request
IDs. A client report cannot settle controller budgets or establish client
identity. No savings claim follows without matched real trials and unchanged
acceptance outcomes.

The separate clean-room benchmark waits for the HTTP probe server to close
before releasing the temporary project. Shutdown escalates after one second
and fails after five seconds if close remains unobserved. A successful HTTP
response alone cannot complete this benchmark while the server is still running.

## Repeatable native campaign (ASEF-107)

Run `node benchmarks/editor-campaign/trials.js <archive-sha256> [attempts.json]`
from the framework checkout. Preserve the first manifest and its campaign digest
before any generation. The inventory fixes three fresh trials for each of four
clients across workshops, AgriMart and equipment reservations. Each has a
120-minute budget and at most three repairs. Interrupt and resume the third trial
in each group. Treat the workshop document as a brief for a fresh implementation.
Do not give clients the existing specimen, test answers or prior implementation.

From an independent supervisor import `executeTrial({ archive, id, directory, start })`
from the same module. Supply an immutable package, a private durable directory
outside products and a trusted client adapter. The adapter receives the problem,
trial constraints, package hash and campaign digest plus a separate AbortSignal.
It must verify the installed package, create a fresh project, attach AI_ENTRYPOINT.md,
enforce the deadline, preserve redacted logs and use the actual editor. On a planned
interruption resume within this same adapter call. Keep the full attempt record in
reviewer storage. The helper writes an exclusive start record and a minimized
outcome. A start without an outcome is an interrupted failure requiring review.
Preserve the start file, record that failure in the inventory and never reuse its ID.

The adapter returns status (passed, failed or blocked), repairs, interventions,
log digest and optional native usage records. Include SHA-256 digests of the client
version record, session, source, acceptance, security and build for any pass
(fields clientVersion, session, source, acceptance, security and build). Supply
interruption and resume digests for interrupted trials, staging and rollback
for dynamic trials, failures for repairs and interventionLog for assisted runs.
After all clients have stopped, rebuild the inventory in a fresh process with
`node benchmarks/editor-campaign/trials.js <archive-sha256> --records <directory>`.
Use the same private supervisor directory and original campaign inputs.
Outcomes retain the allowlisted evidence digests and numeric usage records
needed for revalidation. The reader checks reservation binding and rejects
repeated sessions, logs or invocation receipts across trials. A reservation
without an outcome counts as a failed interruption. A thrown client error
also counts as a failure. Missing usage stays unknown. Neither case releases
the slot for reuse. Older minimized outcomes cannot reconstruct lost hashes.
For legacy runs use the original supervisor records with the attempts file.

The inventory input is an array of these records with id, campaign and elapsedMs.
Retain the exact underlying artifacts and check their contents and signatures
independently. Hash formatting cannot establish provenance. Report every missing
trial as unrun. Never promote an inventory or fixture result to a live-client claim.

## Asynchronous reference probe (ASEF-111)

Use a disposable Linux machine with Python 3.12 and redis-server on PATH.
In a separate virtual environment from the Django replay run

```bash
python -m pip install -r tests/services/requirements.txt
python -I tests/services/test_probe.py
python -I tests/services/replay.py
```

The harness starts Redis on a private Unix socket with no TCP listener, kills a
worker, observes a queued job during the outage and starts a replacement. A
local HTTP provider deliberately times out once. Celery retries and then receives
a duplicate delivery. The supervisor opens independent SQLite connections to
verify one effect and two completed deliveries. The realtime fixture rejects
two unauthorized reads and repeats the owner read on a new WebSocket.

CI retains the bounded counters in `async-services.json`. For a new product,
supply independent submit, queue, recovery, durable read and realtime adapters
to `engine/qualification/async_services.py`. The snapshot tuple counts timeouts,
completed deliveries and committed effects for one fresh key. A positive
submission response has no evidentiary weight. Exercise real provider-specific
authorization, broker restart, in-flight worker loss and distributed transaction
semantics separately. The registry lists this as a reference probe only.
Product profiles requiring these services still fail integrated admission.

### Disposable operational gates (ASEF-113)

The installed service drill measures 20 consecutive authenticated cart reads
before stopping the Compose web service. The nearest-rank p95 must be at most
1,500 ms and every response must show the persisted quantity. It verifies
anonymous denial and rejection of an authenticated POST without CSRF before
and after recovery. The probe must observe a refused or reset loopback connection
and write a local outage notification within 30 seconds of initiating shutdown.
It always attempts restoration. Within 120 seconds it must read the expected
quantity, recheck access control and acknowledge the recovery notification.
The surrounding graph verifies the same image and bundle and repeats browser checks.

CI retains the policy and millisecond samples in `operations-asef-*.json`.
The local notification sink checks file delivery only. These limits are CI
regression bounds. Define independent load, security, paging and rollback
requirements for any hosted profile and observe them on authorized infrastructure.
Never run the disposable stop adapter against a shared service.

## Node database reference probes (ASEF-115)

On a disposable Linux host with Node 22 or 24, Docker, OpenSSL and Chromium
dependencies run `bash tests/node-services/run.sh`. The pinned fixture builds a
strict TypeScript React client and Express service. It exercises MongoDB and
PostgreSQL separately using random loopback ports and disposable credentials.
Each run must reject a service that claims success without writing. The real
service must deny anonymous and cross-owner updates, increment only the buyer's
row and reload it through a new HTTP listener and browser context. An independent
database connection checks both records. The probe hashes the served script
against the local build. CI retains mern.json and ts-pg.json.

The restart rotates the synthetic session. The old cookie must fail both reads
and writes. A separate negative control rejects a reused cookie, then resets
the fixture before the passing trial.

Use fresh disposable databases only. A bootstrap account seeds each cart,
creates distinct application and observer logins and disconnects before replay.
PostgreSQL restricts the application to the buyer row and quantity updates.
MongoDB grants find and update on the cart collection, with owner checks in
the API. Both replays must reject observer writes and application deletes.
They also check PostgreSQL owner isolation and MongoDB collection boundaries.
The fixture runs in one trusted process that can still access bootstrap files.
This verifies database grants only. Separate OS identities, hosted secret
rotation, real sign-in, Next.js and native generation remain unverified. The
registry exposes both probes for discovery without enabling product admission.

### Spring reservation reference

The PostgreSQL CI job exercises `spring-reservation-v1` with Java 21, Maven,
Spring Boot and a disposable database. For local replay configure
`SPRING_DATASOURCE_URL`, `SPRING_DATASOURCE_USERNAME` and
`SPRING_DATASOURCE_PASSWORD` through isolated test environment injection.
Use a fresh database where the fixture can create and drop its own table.

```sh
marker=$(mktemp)
mvn -B -ntp -f tests/spring/pom.xml clean test &&
  python3 -I tests/spring/check.py "$marker"
```

Real loopback requests exercise anonymous denial, wrong-owner denial,
a committed reservation and duplicate rejection. JDBC checks both rows.
The Surefire reader requires fresh results for all three JUnit methods,
rejects skips, retries and contradictory counts, and emits case names and a
report digest. Keep the raw XML private as it includes system properties.
This controlled fixture grants no product admission, independent reviewer
signature, hosted identity or production qualification.
