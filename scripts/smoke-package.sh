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
sha256sum "$archive"

if [[ "${1:-}" == "--production" ]]; then
  cd "$repo_dir"
  ASEF_INSTALLED_CLI="$asef" node --test tests/production-release.integration.js
fi
