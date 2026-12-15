#!/usr/bin/env bash
set -euo pipefail

sha="$(git rev-parse HEAD)"
version="$(node -p 'require("./package.json").version')"
if [[ "$GITHUB_REF" != "refs/tags/v$version" || "$GITHUB_SHA" != "$sha" ]]; then
  echo 'The release tag must match package.json and the checked-out commit.' >&2
  exit 1
fi

qualified_main_run() {
  gh api --method GET "repos/$GITHUB_REPOSITORY/actions/workflows/$1/runs" \
    -f branch=main -f event=push -f head_sha="$sha" -F per_page=1 \
    | jq -r --arg sha "$sha" '.workflow_runs[0] | select(.head_sha == $sha and .event == "push" and
        .head_branch == "main" and .status == "completed" and .conclusion == "success") | .id'
}

ci_run="$(qualified_main_run ci.yml)"
package_run="$(qualified_main_run release-gate.yml)"
if [[ -z "$ci_run" || -z "$package_run" ]]; then
  echo 'The exact tagged commit needs successful CI and package push runs on main.' >&2
  exit 1
fi

qualification="$(gh api --paginate "repos/$GITHUB_REPOSITORY/actions/runs/$ci_run/jobs?filter=latest&per_page=100" \
  --jq '.jobs[] | select(.name == "Required Production Qualification" and .conclusion == "success") | .id')"
if [[ -z "$qualification" ]]; then
  echo 'The protected-main CI run is missing successful Required Production Qualification.' >&2
  exit 1
fi

archive_name="framework-package-$sha-node-$NODE_VERSION"
# Failed downloads can include the temporary signed URL in CLI output.
if ! gh run download "$package_run" --repo "$GITHUB_REPOSITORY" \
  --name "$archive_name" --dir "$RUNNER_TEMP/asef-qualified-main" >/dev/null 2>&1; then
  printf 'Could not download %s from package run %s. Check artifact retention and runner access.\n' \
    "$archive_name" "$package_run" >&2
  exit 1
fi
printf 'Retrieved revision %s from CI run %s and package run %s.\n' "$sha" "$ci_run" "$package_run"
