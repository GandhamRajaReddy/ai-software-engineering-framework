# Workshop directory: predeclared local specimen

Recorded before implementation on 14 December 2026. This is one bounded engineering
demonstration in a ChatGPT coding-tool session. It is not a trial in Antigravity,
Codex, Claude Code, or GitHub Copilot, and it has no external deployment.

Build a responsive community workshop directory using static HTML, CSS, browser
JavaScript, and Node.js built-ins. Use six fictional, clearly identified sample
events: two Art, two Food, and two Repair workshops. Do not add accounts, payment,
reservations, email delivery, external APIs, runtime secrets, or a fake success
message implying that a booking happened.

## Requirements and acceptance cases

| Requirement | Acceptance | Executable cases planned before implementation |
| --- | --- | --- |
| REQ-001 | Display six distinct events with title, category, date, time, venue, and descriptive content; identify sample content | TEST-001, BROWSER-001 |
| REQ-002 | All shows six events; Art, Food, and Repair each show exactly their two events | TEST-002, BROWSER-002 |
| REQ-003 | Trimmed case-insensitive search combines with the active category and searches useful event text | TEST-003, BROWSER-003 |
| REQ-004 | No matches gives an informative empty state; reset clears search and restores All and all six events | TEST-004, BROWSER-004 |
| REQ-005 | A keyboard-opened details dialog shows the chosen event; Escape closes it and returns focus to the opener | BROWSER-005 |
| REQ-006 | A valid event hash opens its details on initial page load; an unknown event reports unavailability without hiding the directory | BROWSER-006 |
| REQ-007 | Semantic landmarks, visible keyboard focus, accessible labels, and usable layouts at 375px and 1280px; axe WCAG A/AA checks run on directory and dialog | BROWSER-007, BROWSER-008, real axe reports |
| REQ-008 | Production build contains only public assets; HTTP serves allowlisted assets, explicit 404 and 405 responses, health JSON, and restrictive security headers; private paths/traversal never expose source | TEST-005 through TEST-009 |

## Design brief

The directory serves people finding practical activities in their neighborhood.
Use a calm blue-and-green community noticeboard with a bold two-line heading and
clear workshop illustrations. Keep action labels literal: "See workshop",
"Close details", and "Reset filters". Avoid registration controls entirely.

Color tokens: ink `#173d50`, secondary text `#465b62`, paper `#f2f7f4`, white
`#ffffff`, blue `#d8eaf0`, yellow `#efcc62`, deep teal `#155b61`. Use a readable
system sans stack with Trebuchet MS for headings, generous spacing, and strong
focus rings. Layout is a centered header, two-column introduction on desktop,
filter/search toolbar, then a three-column directory that becomes one column on
small screens. The event illustration occupies the visual emphasis; controls
and metadata remain quiet.

## Evidence boundaries

Run real Node tests, Playwright Test with Chromium, axe-core in the rendered DOM,
dependency audit, and production build. Keep failures and corrections in the
specimen report. All implementation and review in this trial are self-review.
Automated accessibility does not replace assistive-technology testing. Local
HTTP qualification does not establish public ingress, TLS, uptime, hosting
security, or multi-editor generation reliability.
