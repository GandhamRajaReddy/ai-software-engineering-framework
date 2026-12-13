# Executable requirement traceability

## Supported boundary

`node-cli-acceptance-v1` provides executable traceability for Node command-line behavior on the current Linux, single-host controller. An operator defines each requirement, acceptance case, stable test ID, command arguments, stdin and exact expected exit code/stdout/stderr. The controller executes every case in the pinned Docker runner and applies Node's strict assertions to the observations. Application output never supplies test IDs, coverage claims or pass/fail status.

The chain is:

| Element | Authority and binding |
| --- | --- |
| Requirement ID and meaning | External operator-owned contract; its requirement IDs must exactly match the current requirements document. |
| Acceptance case | Unique `AC-…` identifier mapped to one requirement. Every requirement has at least one mandatory case. |
| Test ID | Unique `TEST-…` identifier for the controller's concrete assertion over one CLI invocation. |
| Actual execution | A distinct runner execution ID, complete exit/output observation and exact command for every case, once each. |
| Evidence | Controller-created report and receipt binding the source tree, copied input snapshot, contract, pinned image, reporter and attempt. |
| Current authority | External signature and private latest-attempt state, checked again when evidence is read. |

This adapter does not establish semantic trust in builder-written test names, TAP output, `@covers` comments or source strings. Generic Node test-framework, Python, Java, Go, module-import and additional HTTP traceability adapters remain unqualified. Unsupported profiles and report formats fail closed. Existing `node --test` verification remains a separate unit-test check; it does not establish requirement coverage by itself.

The existing `node-http-single-host-v1` production contract, HTTP acceptance probes, artifact-scoped operator approval and release gates retain their separate authority. CLI traceability cannot authorize deployment or replace those probes.

## Operator contract

Use a dedicated controller-owned directory outside the product workspace. The directory must have no group/other permissions, and its JSON contract must be a private regular file owned by the controller. Symlinked authority paths, overlapping directories and hard-linked files are refused. Use the canonical, absolute workspace path in the document.

For example, a product `greet.cjs` that prints `hello Ada` followed by a newline can have this contract:

```json
{
  "version": 1,
  "profile": "node-cli-acceptance-v1",
  "workspace": "/absolute/product-workspace",
  "requirements": [
    {
      "id": "REQ-001",
      "description": "Greet the person supplied as the first argument."
    }
  ],
  "cases": [
    {
      "id": "AC-GREETING",
      "requirementId": "REQ-001",
      "testId": "TEST-GREETING",
      "entrypoint": "greet.cjs",
      "args": ["Ada"],
      "stdin": "",
      "expected": {
        "exitCode": 0,
        "stdout": "hello Ada\n",
        "stderr": ""
      }
    }
  ]
}
```

The current `01_requirements_spec.md` or `01_requirements.md` must declare exactly `REQ-001` for this example. A document with additional or omitted IDs cannot pass. Repeated references to an ID in prose are allowed, but contract definitions, case IDs and test IDs must be unique. Every case is mandatory; skip/todo fields and unknown contract fields are rejected.

The controller runs `node /workspace/greet.cjs Ada` using a shell-free argument array. Entrypoints must be canonical relative `.js`, `.cjs` or `.mjs` paths. Dependencies are limited to the trusted image and source snapshot; the isolated runner does not install packages or allow networking. Expected stdout and stderr are exact UTF-8 text, including whitespace. Exit codes 0–123 can be asserted; timeout/container-reserved exits cannot count as successful execution.

The limits are 40 cases, 32 arguments per case, 64 KiB for each input/output observation, 30 seconds per case and 120 seconds for the acceptance attempt. Over-limit output, interruption, missing entrypoints, unexecuted cases and incomplete results cannot produce coverage.

## Public API

```javascript
const { IndependentVerifier } = require('./engine/verification/independent-verifier');

const verifier = new IndependentVerifier('/absolute/product-workspace', {
  runnerImage: process.env.ASEF_RUNNER_IMAGE
});
const result = await verifier.verifyProject({
  testCommand: 'node --test',
  requireRequirementCoverage: true,
  traceabilityContractPath: '/absolute/private-controller/traceability.json'
});
```

Supplying a contract makes executable coverage mandatory. `requireRequirementCoverage: true` without a contract fails closed, including when no formal requirement IDs were declared. Acceptance has no host-execution fallback and no injected-executor option. A verifier using an injected/fixture unit-test executor quarantines the resulting acceptance receipt as mock evidence; a runner identity string cannot confer the genuine isolated-runner capability.

The normal workflow and `asef verify` accept `--traceability-contract /absolute/private-controller/traceability.json`. The contract option is also available as `traceabilityContractPath` in orchestration settings. Admission binds the contract digest so a resumed workflow cannot silently change its acceptance definition.

Use the two-argument form exactly once. Missing, empty, duplicate or inline `--traceability-contract=...` arguments are rejected before workspace initialization, verification or gate evaluation. A malformed acceptance argument cannot silently select ordinary unit-test verification. `--host-fixture` cannot execute an acceptance contract.

The dedicated functions in `engine/verification/requirement-traceability.js` are:

| Function | Result |
| --- | --- |
| `loadTraceabilityContract(projectDir, contractPath)` | Read-only contract validation and canonical contract digest for admission. |
| `declaredRequirementIds(projectDir)` | Current structured IDs from the requirements document. |
| `executeRequirementTraceability(projectDir, { contractPath, runnerImage, requiredRequirementIds, abortSignal, isMock })` | Executes the bounded adapter and returns `passed`, `coverage`, `reasons`, and `evidenceRecord`. |
| `getRequirementTraceabilityEvidence(projectDir, { contractPath, runnerImage, requiredRequirementIds })` | Verifies the current report, external receipt and attempt authority; returns `valid`, `coverage`, `record`, and failure reasons. |

The explicit ID list is optional for these dedicated functions; its default is the current requirements document. `validateTraceabilityReport` is a pure validation primitive for controller tests. Its result alone is not release authority: callers evaluating persisted evidence must use `getRequirementTraceabilityEvidence` so they also check the latest attempt, source freshness and registry envelope.

## Evidence and recovery

On first execution, the controller creates `.traceability-evidence.key` alongside the external contract with 32 random bytes and mode `0600`. Neither that key, the contract, the latest-attempt state nor the project `.asef` directory is mounted into the product container. The normal isolated-runner boundary remains non-root, read-only, networkless and resource-limited, with disposable writable runtime data. Private input files such as `.env`, credentials and key files are omitted from the snapshot.

`REQUIREMENT_TRACEABILITY` evidence is separate from `TEST_EXECUTION`. Its nested receipt uses the external key, so calling the project-local `recordEvidence` API with fabricated coverage or modifying a report and re-signing its local registry envelope cannot mint acceptance. Readback verifies the entire controller report digest and recomputes all case assertions. It rejects missing, duplicate, invented or skipped tests, stale source/snapshot/contract/image bindings, mock receipts, unknown reporters and receipts older than one hour.

Before execution, the controller durably writes `<contract-path>.latest.json` as a signed running attempt. It commits a passing or failed result only after recording evidence. A failed retry, cancellation, crash or missing registry write therefore cannot fall back to an earlier passing attempt. A subsequent real execution is the recovery path. Do not manually remove a latest-attempt record to recover a passing state. The authority lock uses the existing single-host dead-owner recovery; concurrent attempts for the same contract fail closed.

Workflow resume derives its acceptance obligation from the original persisted run policy and checks the latest authority again whenever it considers reusing Stage 5, including immediately before packaging. Fresh unit-test evidence cannot substitute for an expired, missing or superseded acceptance receipt. Resume requeues verification or blocks within the original run limits; it does not replace the contract or restore a spending allowance.

Keep the contract, external key and latest-attempt state together in protected controller backups. The trusted host/operator can still replace that entire authority with an internally consistent earlier backup. Detecting rollback of the complete authority requires an independent monotonic witness and is outside this single-host profile. The adapter proves the operator's explicit observable CLI assertions; it cannot prove that those assertions fully describe the intended product.

## Verification and qualification

`node --test tests/requirement-traceability.test.js` covers the report validator, file authority restrictions, exact mappings, stdout forgery, missing/duplicate/skipped IDs, fresh binding checks, mock quarantine, external-signature verification, attempt fencing and equal-timestamp registry selection.

`tests/traceability-resume.test.js` checks persisted-policy freshness and public resume decisions with explicitly signed authority fixtures. `tests/cli-traceability-arguments.test.js` exercises the public CLI and proves malformed contract arguments cannot execute ordinary verification or initialize a product workspace. Neither unit suite substitutes for real isolated acceptance execution.

`tests/requirement-traceability.integration.js` requires real Docker and `ASEF_RUNNER_IMAGE` set to a trusted locally installed Node image by digest. It exercises the verifier API with actual CLI executions, stdin, an expected nonzero application exit, the isolation/secret boundary, forged stdout, skipped builder tests and rollback after an aborted retry. The integration suite deliberately fails when Docker is unavailable; unit fixtures do not substitute for this qualification.
