# Workshop specimen qualification record

Date: 14 December 2026. Framework baseline: `220e99e` with the current unmerged
editor-assurance implementation. Product: `examples/editor-workshops`.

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
