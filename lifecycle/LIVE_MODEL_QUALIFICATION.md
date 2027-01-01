# Live model qualification

`asef qualify` runs one bounded trial of the installed software factory. It identifies the exact npm archive, invokes a real configured provider through `asef create`, retains invocation and failure evidence, and checks independently accepted image evidence. Successful generation stops at the existing operator approval boundary. A separate collection step observes an approved running release.

This command creates the means to qualify live generation. Its presence, passing unit tests, and deterministic provider fixtures do not prove that a real model has generated a successful product. Report an actual live trial only after reviewing its evidence.

## Supported trial

Use `node-http-single-host-v1`: a stateless Node HTTP service built with Node's built-in modules, deployed on one Linux Docker host. Use a disposable staging environment for the first trial. The generated application has no database, external package installation, runtime secrets, or outbound API dependencies. Ingress, TLS, and host supervision remain operator responsibilities.

Start with a clear problem such as: “Build a stateless Node HTTP greeting API. GET / returns hello, GET /healthz returns JSON {status:ok}, and GET /readyz returns JSON {ready:true}. No database or external dependencies.” Express exact response bytes, status codes and boundary cases in the operator-owned release contract.

The natural-language problem and acceptance contract are both inputs. ASEF does not infer independent approval of a contract from the model's own output. Review requirement meanings, HTTP cases, runtime file allowlist, operator public keys and environment before starting.

## Prerequisites

1. Follow [the production runbook](06_DEPLOYMENT.md#single-host-production-release) to create a private controller directory, distinct evidence/approval secrets, and an approved `contract.json` outside an empty product workspace. The contract's project ID must equal that workspace's directory name.
2. Keep operator private signing keys on the signing machine. The qualification command does not need them and never generates or copies them.
3. Install Node 22 or newer, npm, Docker and `flock` on the Linux controller. Pull the trusted runner and runtime images by digest before running the trial. The controller needs access to that local Docker daemon.
4. Configure only the chosen provider's credential in the controller environment: `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, `GROQ_API_KEY`, or `OPENROUTER_API_KEY`. Use the provider's exact response model identifier, not a moving alias that resolves to an unapproved model. Never put credentials in the config or problem statement. For a keyless local Ollama trial, use the explicit loopback endpoint and pinned model catalog digest described in [LOCAL_MODEL_INFERENCE.md](LOCAL_MODEL_INFERENCE.md); zero API rates are required and cloud fallback is disabled.
5. Review the exact problem and requirement capabilities using [structured admission](PRODUCTION_CAPABILITY_ADMISSION.md). The release contract must contain a complete `capabilityDeclaration`; its problem statement must equal the trial text exactly.
6. Provision a fresh controller ID at an independently retained HTTPS witness using [the checkpoint runbook](EXTERNAL_BUDGET_CHECKPOINT.md). Keep the client configuration, token and optional CA outside the product and release-controller directories. The initial head must be unused; a fresh trial never resets an existing identity.
7. Prepare a local npm archive of the reviewed ASEF revision. For a checkout, `npm pack --pack-destination /secure/asef-artifacts` creates the archive. Compute its SHA-256 with `sha256sum /secure/asef-artifacts/<archive>.tgz` and retain the build/review record. A `sourceCommit` in the trial config is an operator assertion; the archive digest is the artifact the command actually verifies.

The installer runs offline with lifecycle scripts disabled and without provider credentials. The trial subprocess receives the selected credential (none for Ollama), pinned model/rate card, local-model policy when applicable, controller directory, image configuration and external checkpoint configuration path. The npm installer receives neither the provider credential nor the checkpoint configuration path. It excludes unrelated provider credentials, Node preload hooks and mock/fault-injection settings. `NODE_OPTIONS` and `NODE_PATH` in the invoking environment are rejected rather than silently qualifying injected code. Remove global `ASEF_EVENT_HMAC_KEY` and `ASEF_EVIDENCE_HMAC_KEY` overrides for this isolated trial so the child and collector use the same trial-owned evidence configuration. The private controller evidence key still authenticates release and qualification records.

The installed archive must declare ASEF qualification protocol version 3. This version requires durable execution budgets, attempt limits, structured production capability admission and an independently checkpointed budget authority. Older archives are rejected before the model credential is passed to their CLI; a matching package name or version number alone is insufficient. The local Ollama configuration also requires local inference protocol v1. The qualification command passes a task retry limit (default 1) and the remaining trial wall-clock allowance to the installed CLI. Its persisted deadline includes downtime and approval waits and cannot be extended by restarting the controller.

## Trial configuration

Keep the JSON config outside the product workspace. Use distinct absolute paths for product, controller and qualification output. The output directory and independently provisioned checkpoint controller ID must be fresh for a new trial. The qualification report pins the checkpoint policy and configuration-file SHA-256; changing either invalidates collection. Token bytes are never recorded in that report. Replace all placeholders and `null` rates below before using it; invalid configuration fails before a provider request.

```json
{
  "schemaVersion": 1,
  "packageTarball": "/secure/asef-artifacts/reviewed-asef.tgz",
  "packageSha256": "<SHA-256 of the reviewed archive>",
  "workspace": "/srv/asef-trials/greeting-001",
  "controllerDir": "/srv/asef-controllers/greeting-001",
  "outputDir": "/srv/asef-evidence/greeting-001",
  "budgetCheckpointConfig": "/etc/asef/canary-001-checkpoint.json",
  "runnerImage": "node@sha256:<trusted locally installed image digest>",
  "problemStatement": "Build a stateless Node HTTP greeting API matching the approved health, readiness, and greeting requirements. No database or external dependencies.",
  "provider": {
    "provider": "openai",
    "model": "<exact provider model identifier>",
    "pricing": {
      "version": "operator-verified-rate-card-2026-12-13",
      "provider": "openai",
      "model": "<same exact model identifier>",
      "inputUsdPerMillion": null,
      "outputUsdPerMillion": null
    }
  },
  "budgets": {
    "tokenBudget": 200000,
    "costBudgetUsd": 5,
    "maxReworkCycles": 1,
    "taskRetries": 1,
    "requestTimeoutMs": 120000,
    "wallClockMs": 1800000
  }
}
```

The numeric budgets above are an example operator limit, not a price estimate or a promised success rate. Enter current rates for the selected provider/model. A zero rate represents an explicit operator assertion that the category is free. Costs in ASEF are estimates; provider billing records determine actual charges. Cached/reasoning tokens are accounted where the adapter can reconcile them. Unsupported separately priced token categories or missing usage prevent qualification and retain the uncertain reservation.

The token and estimated cost limits apply cumulatively to the single trial, including failed attempts and rework. The request timeout applies to each provider operation. The wall-clock allowance is persisted as an absolute deadline for the installed run, including controller downtime and approval waits. `taskRetries` allows that many additional attempts per task and durable rework epoch; `maxReworkCycles` bounds verification and deployment rework separately. Both counters survive cache deletion and process restart. A new output directory does not give permission to discard failed trials from a reliability report or exceed the operator's total campaign budget.

## Run and inspect

```bash
asef qualify --config /secure/qualification-greeting-001.json --preflight
asef qualify --config /secure/qualification-greeting-001.json
```

`--preflight` checks the reviewed capability declaration and performs a fresh signed lookup at the preprovisioned witness, then checks local prerequisites without installing the archive, invoking a model or creating trial files. For Ollama, it also checks the local catalog digest without sending prompts. Witness configuration or service failure is a blocking failure. The default run installs the approved archive into the evidence directory and calls its actual CLI. It writes a controller-authenticated `qualification.json` and records package metadata, installed-file digest, config/contract hashes, invocation IDs, request/completion IDs, model, token usage, estimated cost, attempts, rework, elapsed time, verification records, and accepted image identity. Failed trial evidence is retained. Inspect the report's exact status and issues; an approval-pending candidate is not a deployed release.

Qualification requires fresh authenticated tests from the pinned isolated runner and a source security scan, together with every approved HTTP case passing against the exact immutable candidate image. It rejects unresolved usage, mock responses, missing trace linkage, a different model, changed source or contract, missing evidence and mismatched image identity. The static scanner detects configured patterns; it is not a complete vulnerability analysis or a proof of no bugs.

If a provider request times out after dispatch, billing can be unknown. ASEF retains its reservation. Review the provider's usage records and use the normal `pipeline reconcile-usage` operation where appropriate. An operator-entered accounting adjustment is not automatically upgraded into provider-reported live qualification evidence.

## Independent approval and collection

The successful candidate report exports a public approval request. Review its environment, image ID, acceptance contract digest and operator identity. Follow the [offline signing and submission procedure](06_DEPLOYMENT.md#single-host-production-release), using the exact installed trial package for subsequent controller operations. Its CLI is under:

```text
<outputDir>/install/node_modules/@gandhamrajareddy/ai-software-engineering-framework/bin/asef.js
```

Do not sign using controller HMAC keys or supply another person's name as identity. Transfer the operator-signed token back outside the product workspace, submit approval, then resume the pipeline using the same controller and runner settings, including `ASEF_BUDGET_CHECKPOINT_CONFIG` pointing at the original private witness configuration. The ordinary controller performs pre-cutover acceptance, cutover and post-cutover verification with automatic rollback on a failed check.

After promotion:

```bash
asef qualify --config /secure/qualification-greeting-001.json --collect
```

Collection verifies the original report, installed package, generation history and acceptance identity, then observes the approved image and repeats the approved route probes. It writes a separate collection report; it does not replace the original attempt or send new model requests. A changed image or extra model generation requires a new, explicitly identified trial rather than silently reclassifying the old result.

Preserve the output, controller evidence, operator approval, exact npm archive and image. Stop disposable staging deployments with the installed CLI's `deploy stop` after collecting results. A completed generation trial does not install a recovery daemon; explicitly install and rehearse the [operator-managed supervisor](OPERATIONS_SUPERVISION.md).

## Measuring reliability

Start with one real canary and review its complete attempt history. Then repeat the same procedure on a small, declared set of distinct stateless problems: greeting/path parameters, numeric conversion with invalid inputs, bounded JSON validation, Unicode echo, pagination over fixed in-memory data, and HTML escaping. Each problem needs its own reviewed requirements and boundary cases within this profile.

Publish the full denominator: attempted trials, first-pass success, success after bounded rework, blocked/failed trials, operator interventions, token usage, estimated cost, elapsed time and failure categories. Keep failure records. Specify an overall campaign budget before multiple trials. Broad reliability claims require repeated observed results; neither one successful canary nor a deterministic fixture proves arbitrary software generation.
