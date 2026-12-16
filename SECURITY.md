# Security policy

## Report a suspected vulnerability

Contact the repository maintainer, **Gandham Raja Reddy**, at
**gandhamrajareddy2@gmail.com** with a minimal reproduction, affected commit or
package digest, affected execution mode, impact, and any proposed mitigation.
The maintainer's GitHub account is
[@GandhamRajaReddy](https://github.com/GandhamRajaReddy).

Keep sensitive exploit details and credentials out of public issues. Redact logs
before sharing them. If this repository's Security tab offers private vulnerability
reporting, that channel can also be used; this document does not assert that the
repository setting is enabled. Email is the documented contact independently of
that setting.

The maintainer and reporter should agree on validation, remediation, and public
disclosure after assessing the report. This project has no guaranteed response
time, security-response SLA, or published support commitment for historical
revisions. Include the exact affected revision so the report can be reproduced.

## Security boundaries

Native editor mode executes trusted development commands using the editor's host
permissions. Its observations and requirement mappings are development evidence.
They do not establish isolated execution, independent release approval, or a
qualified deployment. Keep application development workspaces separate from
standalone controller authority and operator private keys.

The standalone controller has a separately bounded production profile and its
own capability, isolation, acceptance, budget, signing, and recovery controls.
Use [the production runbook](lifecycle/06_DEPLOYMENT.md) for that boundary. A
successful framework CI run does not qualify every generated application.

## Repository checks and their limits

`npm run lint` and `node scripts/runtime-security-scan.js` use the same static
pattern gate across the runtime, CLI, skills, guidance, operational code, and
workflow configuration. Dependency directories are outside this source scan;
dependency review and package/image analysis are separate controls. Pattern
checks cannot prove the absence of authorization defects, runtime vulnerabilities,
or supply-chain compromise.

The only reviewed pattern exceptions are three self-matches in
`cli/skillspector-scanner.js`. Each binds the exact file, rule, line, whole-file
SHA-256, and line SHA-256 in `scripts/security-scan-exceptions.json`. Digests
normalize CRLF to LF for Windows checkouts. Missing, stale, extra, relocated, or
broadened exceptions block the shared gate. Changes to scanner definitions or
this policy require source review; do not regenerate approvals blindly.

Action dependencies use full commit SHAs. Dependabot proposes weekly updates for
Actions, npm, Python requirements, and reference-container definitions. Updates
must receive the same review and applicable CI qualification as other changes.

## Retired manifest identities

Manifest key retirement takes precedence over registration, explicit trust lists
and environment configuration. On a retirement error, remove the affected
identity from every trust store, provision a fresh operator-controlled Ed25519
key and independently revalidate the source and evidence before signing again.
Review prior manifests and any separate service that accepted the same identity.
An updated verifier cannot revoke keys on older installations or other systems.
