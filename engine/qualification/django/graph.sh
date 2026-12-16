# Source in a fresh disposable fixture root only. The caller owns the EXIT trap.
graph_start() {
  local template=$1 lock=$2 port
  mkdir -m 700 .data/graph
  mkdir .data/graph/{build,private} .data/flags
  chmod 755 .data/flags
  cp "$template/compose.yaml" .data/graph/
  cp "$template/Dockerfile" server.py dist/app.js .data/graph/build/
  grep -E '^(asgiref|django|psycopg|sqlparse|typing-extensions)' "$lock" >.data/graph/build/requirements.txt
  python -m pip download --disable-pip-version-check --only-binary=:all: --no-deps -q \
    -d .data/graph/build/wheels -r .data/graph/build/requirements.txt
  python - <<'PY'
from pathlib import Path
import secrets
for name in ('admin', 'application', 'signing'):
    file = Path('.data/graph/private') / name
    file.write_text(secrets.token_hex(32))
    file.chmod(0o444)  # Bind-mounted for non-root containers under a private parent.
PY
  graph_name="asef-$(python -c 'import secrets; print(secrets.token_hex(12))')"
  graph=(docker compose --env-file /dev/null -p "$graph_name" -f "$PWD/.data/graph/compose.yaml")
  "${graph[@]}" build --no-cache web
  "${graph[@]}" up -d --wait --wait-timeout 90 db
  db=$("${graph[@]}" ps -q db)
  port=$("${graph[@]}" port db 5432)
  ASEF_PROVISION=1 DB_PORT="${port##*:}" python server.py
  "${graph[@]}" up -d --no-build --wait --wait-timeout 90 web
  graph_image=$(docker inspect -f '{{.Image}}' "$("${graph[@]}" ps -q web)")
  graph_check
}

graph_check() {
  local web port
  port=$("${graph[@]}" port web 8080)
  sed -i "s/^HTTP_PORT=.*/HTTP_PORT=${port##*:}/" .env.asef-test
  web=$("${graph[@]}" ps -q web)
  [[ $(docker inspect -f '{{.Image}}' "$web") == "$graph_image" ]]
  [[ $(docker inspect -f '{{.State.Health.Status}}' "$web") == healthy ]]
  [[ $(docker exec "$web" id -u) == 65534 ]]
  docker exec "$web" test ! -e /run/secrets/admin
  local restricted
  restricted=$(docker exec "$db" psql -U postgres -d asef_test -At -v ON_ERROR_STOP=1 -c "
    SELECT NOT (rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls)
      AND NOT has_schema_privilege(rolname, 'public', 'CREATE')
      AND NOT has_table_privilege(rolname, 'auth_user', 'UPDATE')
      AND NOT has_table_privilege(rolname, 'django_session', 'INSERT')
      AND has_table_privilege(rolname, 'cart', 'UPDATE')
    FROM pg_roles WHERE rolname = 'asef_web'")
  [[ "$restricted" == t ]]
  python - <<'PY'
from pathlib import Path
from urllib.request import urlopen
from urllib.error import HTTPError
settings = dict(line.split('=', 1) for line in Path('.env.asef-test').read_text().splitlines())
origin = 'http://127.0.0.1:' + settings['HTTP_PORT']
if urlopen(origin + '/app.js', timeout=4).read() != Path('dist/app.js').read_bytes():
    raise RuntimeError('served build mismatch')
try:
    urlopen(origin + '/api/cart/', timeout=4)
except HTTPError as error:
    if error.code not in (401, 403):
        raise
else:
    raise RuntimeError('missing authentication')
PY
}

graph_restart() {
  "${graph[@]}" restart web
  "${graph[@]}" up -d --no-build --wait --wait-timeout 90 web
  graph_check
  printf '%s\n' "$graph_image" >.data/graph-image
  echo "Restarted and verified $graph_image"
}

graph_stop() {
  "${graph[@]}" down --volumes --rmi local --timeout 4 || return 1
  local resource remaining options
  for resource in container volume network; do
    options=-q
    if [[ "$resource" == container ]]; then options=-aq; fi
    remaining=$(docker "$resource" ls "$options" --filter "label=com.docker.compose.project=$graph_name") || return 1
    [[ -z "$remaining" ]] || return 1
  done
}
