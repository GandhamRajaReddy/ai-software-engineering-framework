# Production trust and orchestration verification

Date: 13 December 2026. Base revision: `0bc6bef006a17c1982f10e260bb32a5fed7975f7`.

This change connects the bounded Node production profile to independent operator credentials, recoverable deployment transitions, and durable orchestration rework. It does not qualify every stack or promise bug-free generated products.

## Local executable evidence

Executed against the combined implementation on Node v24.24.0:

| Command | Observed result |
|---|---|
| `npm test` | 133 passed, 0 failed, 0 cancelled, 0 skipped; approximately 40 seconds of test execution. |
| `npm run lint` | 80 JavaScript files, 12 JSON files; zero critical/high configured pattern matches. |
| `npm run test:package` | Exit 0; clean pack/install, public CLI help/version/doctor, init and repeated init. Doctor's unconfigured-runner exit is intentionally accepted by this nonproduction smoke command. |
| `npm test --prefix examples/saas-url-shortener` | 9 passed, 0 failed, 0 skipped. |
| `node bin/asef.js scan-skill skills/` | 57 files; zero configured critical/high/medium matches. |
| `node bin/asef.js scan-skill engine/` | 31 files; zero configured critical/high/medium matches. |
| `node bin/asef.js scan-skill benchmarks/` | 4 files; zero configured critical/high/medium matches. |

The framework test output ended with:

```text
tests 133
pass 133
fail 0
cancelled 0
skipped 0
todo 0
```

The new security and recovery suites exercise real Ed25519 signatures, approval-store replay protection, authenticated state and the public controller methods. Local Docker/container/network boundaries are deterministic doubles. The Windows identity regression invokes a controlled subprocess adapter locally; the actual Windows process behavior is qualified by GitHub Actions.

## CI qualification for the reviewed revision

Use the pull request's checks for results tied to its exact commit. `.github/workflows/ci.yml` contains a dedicated **Production Release Trust & Recovery** job, independent of test-worker isolation. It runs the packed/installed CLI against Docker, including rejection, independent approval, gateway reconstruction, a controller killed after route switching, rollback, confirmed stop and retired-image cleanup. Docker daemon restart is explicitly enabled only on that disposable CI job host.

The second production integration test exercises public orchestrator generation and approval/resume with a deterministic provider callback. It is not a live paid-model run, and it is not an installed `asef create` subprocess test. Node 22/24 package qualification, Windows framework tests, FastAPI production/PostgreSQL checks, SwiftLink browser and PostgreSQL replica checks remain separate jobs.

The **Required Production Qualification** aggregate fails if any applicable job fails, is cancelled or is unexpectedly skipped. Repository administrators should require that check plus `package (22)` and `package (24)` through branch protection or a ruleset. Adding the workflow does not itself enforce repository settings.

## Release boundary and negative evidence

The production profile remains `node-http-single-host-v1`: stateless Node built-ins on a single trusted Linux Docker host, with operator-defined HTTP acceptance and an externally held operator signing key. Live-model quality, external production deployment, ingress/TLS, database-backed generated products, runtime secret injection and distributed scheduling are outside this qualification.

`node bin/asef.js gate-check .` was also executed against the framework repository and correctly did not authorize a product release. It exited 1 with a diagnostic score of 15/100: the framework checkout has no generated product requirement/release documents, project-local Gate 5/6 do not authorize production, and scanning the scanner's own rule definitions produces three self-matches. Those self-matches are rule text, not executed payloads. The configured runtime scans above are the relevant local static checks; neither result substitutes for independent product acceptance.

## Migration

The new controller intentionally rejects legacy unsigned release state and name-only operator contracts. Follow `lifecycle/06_DEPLOYMENT.md` before upgrading an active controller or changing its operator trust map. Retain original evidence and decommission with the original installed version and unchanged contract before fresh qualification. Approval request/token transfer files must stay outside the product workspace so they do not mutate its qualified source hash.
