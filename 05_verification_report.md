# Live qualification and controller verification

Date: 13 December 2026. Base revision: `034a6aa0d0a4711f2600c3e005eec68835ec083e`.

This change adds an opt-in, exact-package live-model qualification command and closes concrete controller, provider-accounting and verification gaps. The supported release profile remains `node-http-single-host-v1`. A live-provider result is not established by these local fixture tests.

## Fresh local verification

Executed against the combined implementation on Node v24.24.0:

| Command | Observed result |
|---|---|
| `npm test` | 177 passed, 0 failed, 0 cancelled, 0 skipped; about 39 seconds. |
| `npm run lint` | 88 JavaScript files and 13 JSON files; zero critical/high configured static matches. |
| `npm run test:package` | Exit 0; clean pack/install, help/version, installed `qualify --help`, diagnostic doctor, init and repeated init. |
| `npm test --prefix examples/saas-url-shortener` | 9 passed, 0 failed, 0 skipped. |
| `node bin/asef.js scan-skill skills/` | 57 files; zero critical/high/medium configured matches. |
| `node bin/asef.js scan-skill engine/` | 32 files; zero critical/high/medium configured matches. |
| `node bin/asef.js scan-skill benchmarks/` | 4 files; zero critical/high/medium configured matches. |
| `git diff --check` | Exit 0. |

The full framework output ended with:

```text
tests 177
pass 177
fail 0
cancelled 0
skipped 0
todo 0
```

The starting revision was also independently checked before editing: 141 framework tests passed, and lint passed. The increase is regression and qualification coverage, not a measurement of generated-product reliability.

## What the tests establish

- Recovery projects progress and obligations from verified events instead of trusting an ahead snapshot. Malformed ownership fails closed, and displaced controllers cannot append further work.
- Live process locks remain exclusive. A forced two-process stale-reaper race cannot remove a newly acquired live owner's lock. A killed reaper recovers through its own claim, and process-local reentry verifies the on-disk owner. The forced-race test also rejected an unsafe-unlink mutation made only in a temporary copy outside the repository.
- Provider responses must contain complete, consistent usage. Missing or unsupported accounting remains uncertain and reserved; an empty/refused/truncated/simulated response cannot qualify. Provider request IDs survive sanitized failures, and caller cancellation retains a total deadline.
- The independent static scan includes root runtime files and `.cjs`/`.mjs` sources even when `tests/` exists. Authenticated SECURITY_SCAN evidence records its exact scope and becomes stale after source changes.
- Qualification verifies the archive hash, installs offline without lifecycle scripts or model credentials, admits only protocol-v1 packages, and invokes the installed CLI with explicit bounds. It joins every invocation to traces, pricing and aggregate usage, retains failure history, and rejects missing or mismatched evidence. Fixture runs always remain fixtures.
- Trial reports cannot be overwritten by repeated/competing runs. Collection preserves the original trial and rejects changed packages, images, generation history and contracts, as well as cancellation or an exhausted deadline.

The live-qualification tests perform a real offline npm pack/install. Their generation and runtime transports are explicitly injected fixtures. The provider tests use mocked HTTP transport. These tests do not invoke a paid API or establish real model output quality.

## CI qualification

Use the pull request checks for the exact resulting revision. Existing jobs cover Linux/Windows framework execution, Node 22/24 package qualification, Docker test isolation, installed production CLI trust/recovery, FastAPI production/PostgreSQL, and SwiftLink browser/PostgreSQL behavior.

The installed production integration journey still uses a deterministic provider transport fixture. It now additionally calls the qualification evidence collector against actual Docker image/container state, independent acceptance, authenticated test/security records and the approved running route. This closes the integration gap between the qualifier's unit fixtures and real controller output; it is still not live-provider evidence.

The Required Production Qualification aggregate must fail for any applicable failure, cancellation or unexpected skip. Dependency Security Review must execute on a pull request. Its skip on a main-branch push does not establish dependency review. `.github/rulesets/main.json` is an importable configuration; only applying and verifying it in GitHub enables protection.

## Boundaries and negative evidence

This workspace has no Docker executable or provider API credentials. Docker integration, Windows execution and Node 22 must therefore be observed in CI; live generation needs a separately configured operator-approved trial. No paid model run, external production deployment, database-backed generated product, runtime-secret profile or distributed scheduler was qualified here.

`node bin/asef.js gate-check .` was also executed. It exited 1 at 15/100 because this framework checkout is not a generated product with product requirements, fresh registered product tests and a release manifest; its broad scan also reports three critical configured pattern matches. The requested runtime/skill/benchmark scans above passed. The local gate checker is diagnostic and cannot attest an approved deployed artifact. No production readiness claim is inferred from its score or from unit test counts.

The filesystem coordinator requires a local filesystem with atomic hard-link support. Ambiguous lock ownership and more than 16 consecutive interrupted lock-recovery generations fail closed for operator inspection. This is not distributed SQL scheduling.

See `lifecycle/LIVE_MODEL_QUALIFICATION.md` for a budgeted canary and preserved evidence, `lifecycle/06_DEPLOYMENT.md` for independent approval and recovery, and `lifecycle/GITHUB_GOVERNANCE.md` for the repository settings.
