# Structured production capability admission

`node-http-single-host-v1` admits only a completely reviewed, explicitly declared
stateless Node.js HTTP product on one Linux host. The catalog is packaged at
[`contracts/production_profiles/node-http-single-host-v1.json`](../contracts/production_profiles/node-http-single-host-v1.json).
The declaration schema is packaged at
[`contracts/production_capability_declaration_schema.json`](../contracts/production_capability_declaration_schema.json).

The profile supports synchronous HTTP responses, allowlisted immutable static
assets, and computation using the current request and packaged data. Database
access, durable storage, mutable state between requests, background jobs, runtime
secrets, credential authentication, outbound network access, distributed
coordination, third-party runtime dependencies, non-Node application runtimes and
non-Linux production hosts are unsupported. Ephemeral `/tmp` is a runtime limit,
not a promise that application state will survive a request or restart.

## Authority and unknown requirements

The operator-owned `contract.json` must contain `capabilityDeclaration` using the
packaged schema. Every catalog capability has an explicit requested state:

| Requested state | Meaning | Admission |
| --- | --- | --- |
| `required` | The reviewed product needs this capability. | Only if the profile supports it and an approved requirement maps to it. |
| `not-required` | The operator has reviewed the entire problem and requirements and explicitly excludes this capability. | Accepted unless planner findings contradict the exclusion. |
| `unknown` | The need has not been resolved. | Blocked before provider dispatch. |

Profile and admission assessments use the separate states `supported`,
`unsupported`, and `unknown`. Missing declarations, missing keys, an unclassified
requirement, an empty requirement mapping, unknown keys, stale digests or a
changed problem statement block admission. No missing value becomes
`not-required`, and no model response can approve an unknown requirement.

`complete: true` is the operator's explicit claim that the declaration covers
the full problem, including implicit operational behavior. Every approved
requirement ID must map to at least one required catalog capability; every
required capability must appear in at least one requirement mapping. The
`unclassified-capability` entry must remain `unknown` or `required` while the
operator cannot express a need using this catalog. Either state blocks this
profile. Do not classify a storage feature as an HTTP feature just because its
interface uses HTTP.

`reviewedBy` references an operator entry in the release contract. It is review
metadata, not proof of that person's identity or a cryptographic signature.
The independent Ed25519 release approval still authenticates the operator's
decision and binds the complete release contract, including this declaration.
Controller ownership and separation from generated product files remain
necessary; the declaration is never generated or rewritten by the model.

Requirements planning extracts conservative capability observations from the
original statement and approved requirement meanings. Observations can veto
admission, including recognized indirect state requests such as remembering
visitor choices between visits or preserving uploads across deployments. The
existing natural-language blocker is retained as an additional veto. These
checks are deliberately incomplete. An unmatched capability remains unknown in
planner output; absence of a keyword is never evidence that a capability is not
required. Neither regexes nor model extraction provide complete semantic
classification of arbitrary prose. The complete operator declaration supplies
that reviewed coverage.

## Constructing the declaration

First review the exact problem statement and requirement meanings outside the
generated workspace. Store the exact statement in `capabilityDeclaration` and
use the same text for `asef create --problem`. Whitespace and newlines are part
of the pin. An explicit empty or changed statement is rejected. Direct
deployment uses the approved statement already inside the contract rather than
trusting a generated requirements document to redefine it.

Use the exact installed controller package to compute pins. From its package
directory, this command reports the schema/profile pins and hashes the supplied
problem statement and the contract's complete requirements array:

```bash
node - /secure/reviewed-problem.txt /secure/controller/contract.json <<'NODE'
const fs = require('node:fs');
const crypto = require('node:crypto');
const {
  PROFILE, PROFILE_DIGEST, CAPABILITY_SCHEMA_DIGEST, digestCapabilities
} = require('./engine/planning/production-capability-admission');
const problemStatement = fs.readFileSync(process.argv[2], 'utf8');
const contract = JSON.parse(fs.readFileSync(process.argv[3], 'utf8'));
console.log(JSON.stringify({
  profile: PROFILE,
  profileDigest: PROFILE_DIGEST,
  schemaDigest: CAPABILITY_SCHEMA_DIGEST,
  problemStatement,
  problemStatementDigest: crypto.createHash('sha256').update(problemStatement).digest('hex'),
  requirementsDigest: digestCapabilities(contract.requirements)
}, null, 2));
NODE
```

This command computes identity pins only. It does not infer, approve or fill the
capability map. Profile, schema, declaration and requirement digests use SHA-256
over canonical JSON with object keys sorted recursively and array order
preserved. The problem statement digest uses its raw UTF-8 bytes.

The following map is appropriate only for a reviewed greeting service whose
single approved requirement is to respond to health and greeting HTTP
requests. Copying it into a different product contract does not establish that
the product is stateless. Replace the digest placeholders with the command's
values and use the exact reviewed statement. The remaining release fields
(runtime image, source allowlist, operators and HTTP acceptance cases) follow
the [single-host release contract](06_DEPLOYMENT.md#single-host-production-release).

```json
{
  "capabilityDeclaration": {
    "schemaVersion": 1,
    "schemaDigest": "<installed-schema-sha256>",
    "profile": "node-http-single-host-v1",
    "profileDigest": "<installed-profile-sha256>",
    "problemStatement": "Build a stateless Node.js HTTP greeting API without a database.",
    "problemStatementDigest": "<exact-statement-sha256>",
    "requirementsDigest": "<complete-requirements-array-sha256>",
    "complete": true,
    "reviewedBy": "release-operator",
    "capabilities": {
      "http-request-response": "required",
      "static-assets": "not-required",
      "stateless-computation": "not-required",
      "database": "not-required",
      "durable-storage": "not-required",
      "cross-request-state": "not-required",
      "background-work": "not-required",
      "runtime-secrets": "not-required",
      "credential-authentication": "not-required",
      "outbound-network": "not-required",
      "distributed-coordination": "not-required",
      "third-party-runtime-dependencies": "not-required",
      "non-node-runtime": "not-required",
      "non-linux-platform": "not-required",
      "unclassified-capability": "not-required"
    },
    "requirementCapabilities": {
      "REQ-001": ["http-request-response"]
    }
  }
}
```

Validate the completed contract without spending provider tokens:

```bash
node - /secure/reviewed-problem.txt /secure/controller/contract.json <<'NODE'
const fs = require('node:fs');
const { assertProductionCapabilities } = require('./engine/planning/production-capability-admission');
const result = assertProductionCapabilities({
  problemStatement: fs.readFileSync(process.argv[2], 'utf8'),
  contract: JSON.parse(fs.readFileSync(process.argv[3], 'utf8'))
});
console.log(JSON.stringify(result, null, 2));
NODE
```

Passing capability admission is one gate, not evidence that the generated
behavior, isolated runtime or release acceptance has passed. Readiness and
business cases still have to run independently against the candidate image.

## Controller binding and migrations

The capability declaration, schema and profile digests are part of planning
hard constraints and protected prompt provenance. Prompts carry the reviewed
declaration and tell specialists to stop on a contradiction. A generated plan
cannot revise the declaration, approve a new capability, or make a missing
declaration valid. The production entry points must revalidate before provider
dispatch and direct deployment, compare the original problem on create and
resume, and retain the same digests in the execution profile and independent
candidate acceptance. The full release contract digest also binds the
declaration to operator approval.

Pin the admission implementation and both JSON files in the controller policy
digest. A catalog or schema change invalidates the old declaration pins. A
controller behavior change invalidates cached candidate acceptance through the
policy digest. Do not update a digest in saved state or evidence to make old
work appear newly qualified.

Existing contracts without this declaration are deliberately rejected. There
is no automatic conversion from prose or from a legacy regex-only approval.
For an active controller, first use its original installed ASEF version and
unchanged contract to stop and decommission the release. Preserve its old
contract, authenticated state, public operator trust and approval evidence as
a restricted audit backup. Configure a fresh private controller directory,
review the full problem and requirements, explicitly complete every capability
entry and requirement mapping, and qualify and obtain independent approval
again with the new package. Plan any interruption before this boundary.

Use the same review/requalification boundary for changes to the problem,
requirement meanings, catalog/schema pins or operator trust. A blocked request
needs an operator decision or another qualified profile; deleting the observed
requirement, filling unknown entries with `not-required`, editing the generated
plan or refreshing evidence digests is not a migration.

## Patch contract and focused verification

The change adds a machine-readable capability catalog and declaration schema,
a deterministic admission module, planner extraction and contradiction checks,
hard constraint bindings, and protected prompt provenance. It leaves the
general verification, persistence and deployment mechanisms to their existing
owners. Core capability checks use Node built-in modules.

Red command: `node --test tests/production-capability-admission.test.js`.
Before implementation it failed with `MODULE_NOT_FOUND` for the new admission
module (exit 1). After implementation the dedicated suite exercises valid
greeting admission; missing/unknown/unsupported declarations; stale schema,
profile, problem and requirement digests; missing and contradictory mappings;
indirect persistence and cross-request state; unsupported platform, framework,
network, scheduling and distribution; explicit negations; hard-constraint and
prompt bindings; and honest fixture construction.

A follow-up regression verifies that an admitted operator exclusion overrides
general feature heuristics: words in "No authentication" cannot add an
authentication requirement. The targeted red run failed with `true !== false`;
`node --test tests/production-capability-admission.test.js tests/stack-evaluator.test.js`
then passed with `tests 14`, `pass 14`, `fail 0`, exit 0.

Green command: `node --test tests/production-capability-admission.test.js tests/stack-evaluator.test.js tests/autonomous-engine.test.js`.
The recorded run completed with `tests 23`, `pass 23`, `fail 0`, exit 0.

The test helper requires an explicit complete capability map and explicit
per-requirement intent. It computes only deterministic version and identity
pins and never supplies a default `not-required` value. These fixtures test
admission rules; they do not constitute production-model or live-deployment
qualification evidence. Public-path no-dispatch, resume and acceptance binding
tests complement this focused suite at the controller boundary.
