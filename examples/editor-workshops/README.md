# Northside workshop directory

A small, complete static directory built as one ASEF editor-workflow specimen.
All six workshops and venues are fictional. The application has no accounts,
booking, payments, email delivery, external API calls, or runtime secrets.

## Run

Node.js 22 or newer is required. From this directory:

```bash
npm ci --ignore-scripts
npm run build
npm start
```

Open `http://127.0.0.1:4317`. The server binds to loopback by default; configure
`HOST` and `PORT` explicitly for an authorized hosting environment.

## Verify

```bash
npm test
node node_modules/@playwright/test/cli.js install chromium
npm run test:e2e
npm run test:a11y
npm audit --json
```

The Node suite emits TAP. Playwright writes `test-results/browser.json` and tests
both 1280px desktop and 375px mobile viewports. The axe script writes complete
results for desktop, mobile, dialog, and empty states to `test-results/axe.json`.
Browser reports contain actual Playwright case IDs and REQ-tagged titles.

The tooling prefers Playwright's installed Chromium. Set
`PLAYWRIGHT_CHROMIUM_EXECUTABLE` to an explicitly managed browser if appropriate.
A Debian system wrapper is considered only if its underlying binary exists.
Unavailable browsers or downloads are reported as failures, never converted into
passing browser or accessibility results. Automated axe checks complement the
keyboard assertions; they do not establish assistive-technology compatibility.

## Deployment handoff

`npm run build` copies exactly four public assets into `dist/`. A static host can
publish only that directory, with the security headers configured equivalently
to `server.mjs`. For a Node host, deploy `server.mjs` plus `dist/`; runtime npm
dependencies are unnecessary. Keep `.asef/`, `.git/`, source, tests, development
dependencies, and private configuration outside the published file set.

The provided server allows only the built HTML, CSS, and JavaScript routes. It
returns explicit 404/405 responses, exposes `/healthz`, and sends a restrictive
CSP, anti-framing, MIME, referrer, and permissions policy. Put a real deployment
behind the hosting platform's TLS and service supervision, then verify the same
user journeys at the actual destination. Retain the previous public bundle and
server together for rollback; this product has no database migration.

No external deployment was performed for the initial specimen. See the
[predeclared problem](../../benchmarks/editor-campaign/workshops-problem.md) and
[qualification record](../../benchmarks/editor-campaign/workshops-report.md).
