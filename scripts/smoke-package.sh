#!/usr/bin/env bash
set -euo pipefail

repo_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
scratch_dir="$(mktemp -d)"
trap 'rm -rf -- "$scratch_dir"' EXIT
export npm_config_cache="$scratch_dir/npm-cache"

cd "$repo_dir"
archive="$(npm pack --silent --pack-destination "$scratch_dir")"
cd "$scratch_dir"
npm install --ignore-scripts --no-audit --no-fund "./$archive"
asef="$scratch_dir/node_modules/.bin/asef"

"$asef" --help
"$asef" version
"$asef" qualify --help
"$asef" editor --help
if "$asef" doctor; then
  printf 'Runner prerequisites are available.\n'
else
  test "$?" -eq 1
  test "${1:-}" != "--production"
fi
"$asef" init ./project
test -s project/AI_ENTRYPOINT.md
test -s project/contracts/task_definition_schema.json
test -s project/skills/backend-testing/SKILL.md
"$asef" init ./project
"$asef" init './editor project' --editor
test -s 'editor project/.asef/framework/engine/editor/workflow.js'
test -s 'editor project/.asef/framework/engine/editor/observations.js'
test -s 'editor project/AGENTS.md'
test -s 'editor project/CLAUDE.md'
test -s 'editor project/GEMINI.md'
node './editor project/.asef/framework/bin/asef.js' init './editor project' --editor
node './editor project/.asef/framework/bin/asef.js' editor start --dir './editor project' --problem 'Build a static greeting page with no backend.'
node './editor project/.asef/framework/bin/asef.js' editor context --dir './editor project'
node './editor project/.asef/framework/bin/asef.js' editor status --dir './editor project'
test ! -e 'editor project/.asef/pipeline-state.json'
test ! -e 'editor project/.asef/evidence-registry.json'
sha256sum "$archive"

if [[ "${1:-}" == "--production" ]]; then
  cd "$repo_dir"
  ASEF_INSTALLED_CLI="$asef" node --test tests/production-release.integration.js
  cd "$scratch_dir"
fi

if [[ -n "${ASEF_PACKAGE_EVIDENCE_DIR:-}" ]]; then
  mkdir -p -- "$ASEF_PACKAGE_EVIDENCE_DIR"
  cp -- "$archive" "$ASEF_PACKAGE_EVIDENCE_DIR/"
  sha256sum "$archive" > "$ASEF_PACKAGE_EVIDENCE_DIR/SHA256SUMS"
fi
