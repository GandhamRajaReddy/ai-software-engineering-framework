# Supported CLI workflows and legacy migration

ASEF has two execution modes with separate state and evidence. Choose the mode
that matches who performs the engineering work.

## Native coding editor

Use this mode when Codex, Claude Code, Antigravity, or GitHub Copilot performs the
work through its existing model session and permitted project tools:

```bash
node /path/to/asef/bin/asef.js init . --editor
node .asef/framework/bin/asef.js editor start --dir . --problem-file problem.md
node .asef/framework/bin/asef.js editor context --dir .
```

Attach the product's root `AI_ENTRYPOINT.md` and supply the actual requirements.
Resume with `editor status` and `editor context`; record progress with
`editor checkpoint` and use `editor reopen` for bounded rework. See the
[complete editor procedure](EDITOR_WORKFLOW.md).

## Standalone controller

`asef create` starts the separately operated controller in a new or empty product
workspace. Its provider, runner, budget, and deployment prerequisites still
apply. Manage a retained run with:

```bash
asef controller status --dir /path/to/run
asef controller pause --dir /path/to/run
asef controller resume --dir /path/to/run
```

`controller approve` and `controller reconcile-usage` retain the existing
standalone approval and uncertain-usage operations. Production release approval
and rollback remain under `asef deploy` and the [production runbook](06_DEPLOYMENT.md).

The aliases `pipeline status|resume|pause|approve|reconcile-usage` and their
`orchestrate` equivalents remain for existing standalone scripts. They issue
migration guidance and route to the same standalone controller; they cannot
adopt an editor workflow. `pipeline auto-run` remains an alias for `create`.
Use the canonical command names in new documentation and scripts.

## Retired template-stage operations

The following public operations now return an error without changing the
workspace:

- `pipeline start`
- `pipeline advance` / `pipeline next`
- `pipeline rollback`
- `pipeline execute` / `pipeline run-stage`
- `pipeline images` / `pipeline generate-images`
- The same operations through the `orchestrate` alias.

The former template-stage engine accepted document presence as stage progress.
It also created default scope and stack assumptions. Those behaviors cannot
establish implemented requirements, successful verification, or deployment, so
the supported public CLI no longer invokes that engine.

There is no automatic conversion of its state into editor or standalone
authority. Preserve any old `.asef` directory and generated documents. Review
the original requirements and actual application source. Initialize editor mode
in a separate development workspace containing the reviewed application code,
or start a separate standalone run with its explicit prerequisites. Do not copy
legacy progress flags into new completion records.

## Damaged or interrupted state

`controller status` requires an existing verified creation journal and a valid
snapshot. It does not create a fresh pipeline when either is missing or malformed,
and it does not update the dashboard. Its output identifies the snapshot time
and latest journal event because a snapshot can lag after interruption.

Preserve the entire authority directory before recovery. `controller resume`
uses the standalone controller's existing journal recovery, ownership, budget,
and release checks. A legacy snapshot without controller provenance is not a
resumable standalone run. Editor state uses the separate editor resume procedure.
