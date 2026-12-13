# Working in the ASEF repository

This repository contains the AI Software Engineering Framework, not the user's generated application.

## Framework maintenance

- When asked to change ASEF, work on the requested framework code or documentation. Inspect the applicable modules, package scripts, and tests before editing.
- Preserve existing release and authority boundaries. Keep editor observations separate from authenticated controller evidence. Mock or deterministic fixtures cannot establish live-model qualification.
- Use focused regression tests for behavior changes and the applicable repository checks before claiming success. Documentation-only changes need a manual consistency/link review; they do not justify manufacturing product-verification evidence.
- Keep instructions and runnable examples synchronized with the CLI. Do not claim a platform integration was exercised unless it was actually run in that platform.

## Building a separate product

When the user asks ASEF to build a website or application, read `AI_ENTRYPOINT.md`. Establish the target product workspace and initialize it with `init <target> --editor`. If only this framework repository is open and no product target is known, ask for or establish an explicitly authorized separate target; do not turn this repository into the product.

In a product workspace, the native coding agent drives the lifecycle using the installed framework snapshot, selected skills, and editor state. It should continue through implementation and verification within the user's request, preserving handoffs and reporting real blockers. The standalone controller is a separate execution mode with separate prerequisites.
