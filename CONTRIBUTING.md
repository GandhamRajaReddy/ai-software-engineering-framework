# Contributing to ASEF

## Work from the current framework

Read [AGENTS.md](AGENTS.md) before framework changes. Open a branch from the current
`main`, describe the concrete problem, and keep the change focused. Inspect
existing work before editing it. Build example or generated products in separate
directories; do not replace framework source with an application.

Native editor integrations should be lightweight bridges into `AI_ENTRYPOINT.md`
and the shared editor CLI. Keep one lifecycle, skill registry, task model, and
verification contract. Preserve the independent standalone-controller trust
boundary.

## Implementation and verification

Use Node.js 22 or newer and install the locked root dependencies with `npm ci`.
Add focused regressions for behavior changes. Run the tests that exercise the
changed behavior, then the applicable repository qualification:

```bash
npm run lint
npm test
npm run test:package
```

The package smoke command requires Bash. Docker isolation and production recovery
tests require the documented Docker/Linux prerequisites. Do not claim those
checks were run locally when they were only observed in CI. Record blocked or
skipped checks explicitly. Documentation-only edits need a consistency and link
review; they do not justify inventing application-test evidence.

In a pull request, explain why the change is needed, resulting behavior, actual
verification, known limitations, and compatibility or recovery implications.
Never include secrets, paid-provider credentials, operator private keys, or real
customer data in fixtures or logs.

## Security and dependencies

Use [SECURITY.md](SECURITY.md) for vulnerability reports. Keep GitHub Actions pinned
to reviewed full commit SHAs and preserve their documented major versions unless
an upgrade is part of the change. Review Dependabot proposals and their release
notes; no automated dependency merge is configured by this repository policy.

`node scripts/runtime-security-scan.js` runs the same source gate used by CI and
lint. Scanner definition self-matches have exact, reviewed exceptions. Review
the source and regression tests before changing those exceptions. A new unsafe
match elsewhere must remain visible to the gate.

## Merge and release

Use pull requests and the repository's active required checks. Do not disable a
required check or bypass a failed regression to obtain a green result. Request
independent review for authority, persistence, isolation, signing, and release
changes when a second maintainer is available; label self-review accurately.
Ownership and review responsibilities are described in [OWNERSHIP.md](OWNERSHIP.md).

A merged change is not automatically a published release. A release proposal
should identify its commit, package version, archive digest, qualification runs,
release notes, supported scope, and rollback instructions. Creating a version tag,
GitHub Release, or package publication is a separate authorized action after
qualification; these instructions do not publish one.
