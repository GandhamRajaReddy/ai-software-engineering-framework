#!/usr/bin/env bash
set -euo pipefail
baseline=$(realpath "$1")
candidate=$(realpath "$2")
scratch=$(mktemp -d)
trap 'rm -rf -- "$scratch"' EXIT
cd "$scratch"
echo "abb0cdb7e2656511cd6c1c63776538f63dc9b501202cb75f2a47010e2de3e6d3  $baseline" | sha256sum -c -
export npm_config_cache="$scratch/cache"
npm install --prefix previous --offline --ignore-scripts --no-audit --no-fund "$baseline"
npm install --prefix candidate --offline --ignore-scripts --no-audit --no-fund "$candidate"
previous="$scratch/previous/node_modules/.bin/asef"
current="$scratch/candidate/node_modules/.bin/asef"
"$previous" init original --editor >/dev/null
"$previous" editor start --dir original --problem 'Static guide' >/dev/null
cp -a original rehearsal
snapshot() { (cd "$1" && find . -type f -print0 | sort -z | xargs -0 sha256sum); }
snapshot original >prior.sha
if "$current" init rehearsal --editor >result 2>&1; then
  echo 'An unreviewed upgrade replaced the previous pin.' >&2
  exit 1
fi
grep -Eq "different framework digest|a required snapshot file is missing" result
snapshot rehearsal | cmp prior.sha -
"$current" init replacement --editor >/dev/null
"$current" editor start --dir replacement --problem 'Static guide' >/dev/null
"$current" editor status --dir replacement >/dev/null
"$previous" editor status --dir original >/dev/null
snapshot original | cmp prior.sha -
echo 'Verified upgrade refusal, parallel fresh install and return to original workflow.'
