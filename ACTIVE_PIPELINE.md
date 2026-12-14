# ASEF workflow state guide

This repository does not contain an active generated-product run. This file is a
static guide, not a statement that a website has completed any lifecycle stage.

## Native editor work

Open the actual application workspace and follow [AI_ENTRYPOINT.md](AI_ENTRYPOINT.md).
The coding agent uses its existing model session, the pinned framework, selected
skills, task dependencies, and recorded verification results.

Inspect progress from the application root:

```bash
node .asef/framework/bin/asef.js editor status --dir .
node .asef/framework/bin/asef.js editor context --dir .
```

Workflow state lives in `.asef/editor/workflow.json`, engineering artifacts in
`.asef/editor/artifacts/`, and recorded checks in `.asef/editor/observations/`.
See [the editor workflow](lifecycle/EDITOR_WORKFLOW.md).

## Standalone controller work

The separately operated standalone controller owns its journal, pipeline state,
provider budgets, execution permissions, and release controls. Inspect a retained
run using:

```bash
asef controller status --dir /path/to/standalone-run
```

Status does not initialize a run or reset a damaged snapshot. Recover an existing
run through the controller's journal-based resume procedure. Production release
operations retain their separately documented supported profile and approval
requirements. See [deployment](lifecycle/06_DEPLOYMENT.md) and
[CLI migration](lifecycle/CLI_MIGRATION.md).

The historical template-stage `pipeline start`, `advance`, and `rollback`
commands are retired. Existing artifacts remain useful inputs to review; their
presence does not prove implementation, passing tests, or a deployment.
