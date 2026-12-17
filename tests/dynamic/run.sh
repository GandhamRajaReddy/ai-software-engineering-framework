#!/usr/bin/env bash
set -euo pipefail
if [[ -n ${ASEF_PACKAGE_ARCHIVE_DIR:-} ]]; then ASEF_PACKAGE_ARCHIVE_DIR=$(realpath "$ASEF_PACKAGE_ARCHIVE_DIR"); fi
root=$(cd "$(dirname "$0")/../.." && pwd)
trial=$(mktemp -d)
server=
db=
cleanup() {
  local status=$?
  if [[ -n ${server:-} ]]; then kill "$server" 2>/dev/null || true; wait "$server" || true; fi
  if [[ -n ${graph_name:-} ]]; then graph_stop || status=1
  elif [[ -n ${db:-} ]]; then docker stop -t 2 "$db" >/dev/null || status=1; fi
  node "$root/tests/dynamic/retain.js" "$status" || status=1
  rm -rf "$trial"
  exit "$status"
}
trap cleanup EXIT
cd "$trial"
mkdir .data
cp "$root"/tests/dynamic/{server.py,cart.jsx,test_cart.py,cart.spec.js} .
mkdir .data/tooling
if [[ -n ${ASEF_PACKAGE_ARCHIVE_DIR:-} ]]; then
  archive_dir=$(realpath "$ASEF_PACKAGE_ARCHIVE_DIR")
  (cd "$archive_dir" && sha256sum --check SHA256SUMS)
  archives=("$archive_dir"/*.tgz)
  [[ ${#archives[@]} -eq 1 ]]
  archive=${archives[0]}
else
  name=$(cd "$root" && npm pack --silent --pack-destination "$trial/.data")
  archive="$trial/.data/$name"
fi
npm install --prefix .data/tooling --offline --no-audit --no-fund --ignore-scripts "$archive"
.data/tooling/node_modules/.bin/asef init . --editor >/dev/null
cli=(node .asef/framework/bin/asef.js editor)
"${cli[@]}" start --acceptance-contract "${ASEF_BOOKING_REVIEW:-$root/tests/dynamic/reviewer.json}" --problem "Add to cart using Django and PostgreSQL" >/dev/null
cp "$root/tests/dynamic/architecture.json" .asef/editor/artifacts/
npm install --no-audit --no-fund react@19.3.1 react-dom@19.3.1 esbuild@0.28.2 @playwright/test@1.66.0 axe-core@4.14.1
node "$root/tests/dynamic/checkpoints.js" plan
check() {
  local kind=$1 format=$2 report=$3
  shift 3
  "${cli[@]}" check --host-observation --kind "$kind" --report-format "$format" --report "$report" -- "$@" >".data/$format.json" || {
    node -e 'const r=require("./.data/"+process.argv[1]+".json"); console.error(r.reportRequest,r.inputChanged,r.report?.summary?.cases?.filter(c=>c.status!=="passed").map(c=>c.id), r.reportError, r.error, r.exitCode, r.report?.summary?.globalFailure)' "$format"
    exit 1
  }
}
check build build-files dist npx --no-install esbuild cart.jsx --bundle --minify --outfile=dist/app.js
if [[ -n ${ASEF_BOOKING_REVIEW:-} ]]; then
  source .asef/framework/engine/qualification/django/graph.sh
  graph_start .asef/framework/engine/qualification/django "$root/tests/dynamic/requirements.txt"
else
  mkdir .data/flags
  POSTGRES_PASSWORD=$(python -c 'import secrets; print(secrets.token_hex(32))')
  db=$(POSTGRES_PASSWORD="$POSTGRES_PASSWORD" docker run --rm -d -e POSTGRES_PASSWORD -e POSTGRES_DB=asef_test -p 127.0.0.1::5432 postgres:16-alpine)
  port=$(docker port "$db" 5432/tcp | head -1)
  for i in {1..60}; do
    if docker exec "$db" pg_isready -h 127.0.0.1 -U postgres >/dev/null; then break; fi
    sleep 1
  done
  DB_PORT="${port##*:}" POSTGRES_PASSWORD="$POSTGRES_PASSWORD" python server.py &
  server=$!
  unset POSTGRES_PASSWORD
  for i in {1..30}; do
    if [[ -s .env.asef-test ]]; then break; fi
    kill -0 "$server"
    sleep 1
  done
fi
probe=("${cli[@]}" check --host-observation --kind browser --report-format postgres-journey-json -- python -I .asef/framework/engine/editor/postgres_journey.py)
reset_booking() {
  if [[ -n ${ASEF_BOOKING_REVIEW:-} ]]; then
    docker exec "$db" psql -U postgres -d asef_test -v ON_ERROR_STOP=1 -c "UPDATE booking SET state='open' WHERE state='reserved'; UPDATE inventory SET stock=1; DELETE FROM receipt" >/dev/null
  fi
}
if [[ -n ${ASEF_BOOKING_REVIEW:-} ]]; then
  graph_recovery
  reset_booking
  touch .data/flags/rollback
  node "$root/tests/dynamic/independent.js" "$(command -v python)" broken
  if "${probe[@]}" >.data/rollback.json; then echo 'Rolled-back transaction accepted'; exit 1; fi
  node -e "const r=require('./.data/rollback.json'); if(r.exitCode!==1 || !require('fs').readFileSync(r.stderrPath,'utf8').includes('TransitionMismatch')) throw Error('unexpected rollback failure')"
  rm .data/flags/rollback
  touch .data/flags/missing-receipt
  if "${probe[@]}" >.data/partial.json; then echo 'Partial reservation accepted'; exit 1; fi
  node -e "const r=require('./.data/partial.json'); if(r.exitCode!==1 || !require('fs').readFileSync(r.stderrPath,'utf8').includes('RelatedRowsMismatch')) throw Error('unexpected partial reservation failure')"
  rm .data/flags/missing-receipt
  reset_booking
  echo 'Rejected a committed reservation without a receipt.'
  node "$root/tests/dynamic/independent.js" "$(command -v python)"
  reset_booking
  docker exec "$db" psql -U postgres -d asef_test -v ON_ERROR_STOP=1 -c 'UPDATE cart SET quantity=0 WHERE quantity=1' >/dev/null
  echo 'Rejected a success response after database rollback.'
fi
for defect in write-on-load boolean-count; do
  touch ".data/flags/$defect"
  if "${probe[@]}" >.data/defect.json; then echo "Accepted $defect"; exit 1; fi
  node -e "const r=require('./.data/defect.json'); const expected=process.argv[1]==='write-on-load'?'PersistenceMismatch':'QuantityMismatch'; if(r.exitCode!==1 || !require('fs').readFileSync(r.stderrPath,'utf8').includes(expected)) throw Error('unexpected failure for '+process.argv[1])" "$defect"
  rm ".data/flags/$defect"
  reset_booking
  docker exec "$db" psql -U postgres -d asef_test -v ON_ERROR_STOP=1 -c 'UPDATE cart SET quantity=0 WHERE quantity=1' >/dev/null
  echo "Rejected $defect."
done
touch .data/flags/ui-only
if "${probe[@]}" >.data/ui.json; then echo 'Frontend-only cart accepted'; exit 1; fi
node -e "const r=require('./.data/ui.json'); if(r.exitCode!==1 || !require('fs').readFileSync(r.stderrPath,'utf8').includes('TimeoutError')) throw Error('unexpected UI failure')"
rm .data/flags/ui-only
reset_booking
echo 'Rejected a state-only button without an API request.'
touch .data/flags/fake
if "${probe[@]}" >.data/failed.json; then echo 'Fake persistence accepted'; exit 1; fi
node -e "const r=require('./.data/failed.json'); if(r.exitCode!==1 || !require('fs').readFileSync(r.stderrPath,'utf8').includes('PersistenceMismatch')) throw Error('unexpected failure')"
rm .data/flags/fake
reset_booking
touch .data/flags/wrong-owner
if "${probe[@]}" >.data/wrong.json; then echo 'Wrong owner accepted'; exit 1; fi
node -e "const r=require('./.data/wrong.json'); if(r.exitCode!==1 || !require('fs').readFileSync(r.stderrPath,'utf8').includes('OwnershipMismatch')) throw Error('unexpected ownership failure')"
rm .data/flags/wrong-owner
reset_booking
echo 'Rejected a write to the other buyer.'
# Re-establish the known fixture after the intentionally incorrect mutation.
docker exec "$db" psql -U postgres -d asef_test -v ON_ERROR_STOP=1 -c 'UPDATE cart SET quantity=91 WHERE quantity=92' >/dev/null
"${probe[@]}" >.data/passed.json || { cat .data/passed.json; exit 1; }
node -e "const r=require('./.data/passed.json'); if(!r.passed || !r.report.summary.cases.some(c=>c.id==='postgres:REQ-001')) throw Error('missing evidence')"
echo 'Rejected simulated write and verified persisted authenticated cart in a fresh browser context.'

if [[ -n ${graph_name:-} ]]; then graph_restart; fi
check test django-runtime-json stdout python -I .asef/framework/engine/editor/postgres_journey.py --runtime
mkdir -p test-results
check test junit-xml test-results/junit.xml python -m pytest -q --junitxml=test-results/junit.xml test_cart.py
check test pytest-json test-results/pytest.json python -m pytest -q --json-report --json-report-file=test-results/pytest.json test_cart.py &
api_pid=$!
check security npm-audit-json stdout npm audit --json &
npm_pid=$!
check security bandit-json stdout python -m bandit -q -f json server.py &
bandit_pid=$!
failed=0
for pid in "$api_pid" "$npm_pid" "$bandit_pid"; do
  wait "$pid" || failed=1
done
if ((failed)); then exit 1; fi
# Both browser passes own test-results, so execute them serially.
check browser playwright-json stdout npx --no-install playwright test cart.spec.js --reporter=json
check accessibility axe-json test-results/axe.json npx --no-install playwright test cart.spec.js --reporter=line
node "$root/tests/dynamic/checkpoints.js" .data/{build-files,passed,django-runtime-json,junit-xml,pytest-json,playwright-json,axe-json,npm-audit-json,bandit-json}.json
