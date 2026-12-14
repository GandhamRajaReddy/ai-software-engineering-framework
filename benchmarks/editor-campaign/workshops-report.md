# Workshop specimen qualification record

Date: 14 December 2026. Framework baseline: `220e99e`; the first CI replay below
qualifies revision `1326504`. Product: `examples/editor-workshops`.

## What this trial establishes

One native coding-tool session implemented the predeclared workshop directory
using the existing frontend-design and webapp-testing guidance. The source,
meaningful unit/runtime/security assertions, browser test cases, and accessibility
runner are retained. This is an agent-built specimen, not a measured sample of
arbitrary generated products.

Execution surface: **ChatGPT coding-tool session**. Review: **self-review**.
Antigravity, Codex, Claude Code, and GitHub Copilot sessions were **not run**.
External deployment was **not performed**. A subsequent installed-CLI replay of
this committed product exercises orchestration and verification; it is not a new
live generation trial and must not be counted as an additional generated product.

## Predeclared acceptance

The [problem and acceptance matrix](workshops-problem.md) was written before
product implementation. It identifies REQ-001 through REQ-008, nine Node cases,
and eight browser cases repeated at desktop and mobile viewports. Actual tests
retain the declared IDs in their names. The application intentionally omits
booking, accounts, payment, email, and external integrations.

## Local attempts and outcomes

| Attempt | Command or action | Observed outcome |
| --- | --- | --- |
| Planned red test | `npm test` before implementing the source modules | Failed because `src/events.js` did not yet exist. This was the intentional test-first baseline, not a successful product run. |
| Implementation build | `npm run build` | Passed; four public files written to `dist/`. |
| Functional and HTTP verification | `npm test` | 9 passed, 0 failed, 0 skipped. Includes filtering, content, public build inventory, private-path/traversal rejection, security headers, health, HEAD, 404 and 405 behavior. |
| First browser attempt | `npm run test:e2e` | All 16 cases failed before browser startup. `/usr/bin/chromium` was a wrapper whose `/usr/lib/chromium/chromium` target did not exist; exit 127. No browser behavior was verified. |
| First axe attempt | `npm run test:a11y` | Failed at the same Chromium startup boundary; no axe page result was produced. |
| Browser dependency repair | Pinned Playwright `install chromium` | Download failed with HTTP 403 `Site Unavailable` from `cdn.playwright.dev`. No alternate proxy or restriction bypass was attempted. |
| Dependency audit | `npm audit --json` | Passed, 0 reported advisories across 5 dependency entries. This is dependency advisory evidence only. |
| Configuration correction | Prefer installed Playwright Chromium; consider system wrapper only with its underlying binary present | Prevents selecting a broken wrapper solely because the wrapper file exists. Browser behavior remains unverified locally. |

The first browser failure report is retained in the local
`test-results/history/browser-attempt-1.json`. The complete latest reports belong
under `test-results/`; they are generated evidence, not application source or
public deployment assets. CI must retain its own reports for the exact revision.

## Current local decision

**Build and nine Node acceptance cases passed. Browser and accessibility
qualification are blocked by the missing executable and restricted download.**
No passing browser screenshot, axe result, external release, or complete
website-verification status is claimed from this local attempt.

The required CI journey will run the actual pinned Playwright browser and axe
checks on its runner. Its real results and failures must be inspected before any
stronger merged-revision claim. Do not substitute the presence of these test
files or protocol fixtures for successful execution.

## First actual CI replay

The installed specimen job on revision
`1326504fe99f87af9973497c213b2f7daa797cfe` passed in
[CI run 49341438392](https://github.com/GandhamRajaReddy/ai-software-engineering-framework/actions/runs/49341438392/job/151837520545).
Its logs, complete retained observations, requirement mappings, reports and
desktop/mobile screenshots were inspected. This supplies browser evidence from
that runner; it does not relabel the blocked local attempt as passing.

| Observation | Initial delivery | Rebuild and re-verification |
| --- | --- | --- |
| Public build manifest | 4 files | 4 files |
| Node functional/HTTP/security assertions | 9 passed | 9 passed |
| Playwright browser cases | 16 passed: 8 desktop, 8 mobile | 16 passed |
| axe rule results | 144 passed across 4 rendered states; 0 violations | 144 passed; 0 violations |
| npm dependency audit | Passed; 0 reported advisories | Passed; 0 reported advisories |
| Requirement coverage | All 8 predeclared IDs map to executed functional/browser cases | All 8 retained |

The first delivery was followed by an intentional mutation of `dist/index.html`.
Status became `REWORK_REQUIRED`. After reopening implementation, rebuilding and
rerunning every check, the final state was `DELIVERY_RECORDED`, with one consumed
rework cycle and the original objective intact. This is the planned adversarial
test, not an unreported generation failure. Automated axe results do not replace
manual assistive-technology review or establish complete accessibility compliance.

The evidence archive is workflow artifact `16784946352`, with SHA-256
`11e989c5d4753599f1ca64bd344e75a178c8723ef245068d5107edb8a9aff712`.
The installed ASEF package SHA-256 was
`e8a252dce67d2ca0313b22fe088afbc9612e5b9c63f30794ffaf548ab3300aad`;
the observed product source hash was
`1c5c1030b600338a627e4d873b046fae3ea5c01b7339a8436868fa260d16abb9`.
These identify this historical run, not later framework archives. The workflow
artifact has 30-day retention; the source, procedure and result summary remain
versioned here.

Rendered screenshot review found readable desktop/mobile layouts without visible
overlap or horizontal clipping in the captured states. This was assistant review
of the CI screenshots, not independent human design approval. Native-editor client
generation and an externally hosted release still have no qualification result.

The same revision's Windows framework job failed; the successful specimen job
alone did not authorize merging. Later source changes require fresh full CI.

## Focused source review

- Public assets are explicitly allowlisted, and the build excludes framework,
  Git, test, dependency, and credential files.
- The server rejects unsupported methods and encoded/private/traversal paths,
  checks regular-file identity, and adds security headers to success and error
  responses. It serves loopback by default.
- User search text is inserted with `textContent`; event data is local and fixed.
- Native dialog semantics, explicit labels, focus return, and keyboard tests are
  implemented, but local browser execution could not establish their behavior.
- There are no fake booking or integration success states. Dependency packages
  are development-only and pinned in the lockfile.
- UI source and code review were performed by the implementing agent. Rendered
  visual inspection was blocked by the unavailable browser. Independent human
  or vendor-editor review was not available in this specimen.

## Reproduction

```bash
cd examples/editor-workshops
npm ci --ignore-scripts
npm run build
npm test
node node_modules/@playwright/test/cli.js install chromium
npm run test:e2e
npm run test:a11y
npm audit --json
```

The benchmark's installed-CLI driver, when run, must label itself as deterministic
replay of this source and keep the trial denominator at one agent-built product.
Native browser generation, multiple product families, assistive-technology
review, public TLS/ingress, monitoring, and actual hosted recovery remain outside
this local record.
