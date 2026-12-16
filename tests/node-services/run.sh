#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
private=$(mktemp -d)
mongo=
postgres=
cleanup() {
  local status=$?
  for container in "$mongo" "$postgres"; do
    if [[ -n "$container" ]]; then docker rm -fv "$container" >/dev/null || status=1; fi
  done
  rm -rf -- "$private"
  exit "$status"
}
trap cleanup EXIT
results="$PWD/../../editor-qualification-results"
mkdir -p "$results" "$private/tests/node-services" "$private/engine/qualification"
cp ../../engine/qualification/cart-runtime.js "$private/engine/qualification/"
cp package*.json tsconfig.json server.ts cart.tsx replay.mjs "$private/tests/node-services/"
cd "$private/tests/node-services"
npm ci --ignore-scripts --no-fund --no-audit
npm audit --audit-level=high
npm run build
npx --no-install playwright install chromium
openssl rand -hex 32 > "$private/mongo"
openssl rand -hex 32 > "$private/pg"
# Containers read their own file as a non-root user. The parent is private.
chmod 444 "$private/mongo" "$private/pg"
mongo=$(docker run -d -p 127.0.0.1::27017 -v "$private/mongo:/run/secret:ro" \
  -e MONGO_INITDB_ROOT_USERNAME=fixture -e MONGO_INITDB_ROOT_PASSWORD_FILE=/run/secret \
  mongo:8.0@sha256:409c6c0c62512e19f2b24460e17d5114ed147d555ef4b782d72c902cb816c81c)
postgres=$(docker run -d -p 127.0.0.1::5432 -v "$private/pg:/run/secret:ro" \
  -e POSTGRES_PASSWORD_FILE=/run/secret -e POSTGRES_DB=asef_test \
  postgres:16-alpine@sha256:38fc304aa5b136f221507ef048367b45c83eb46f171b72bb944de128966a79d6)
for i in {1..60}; do
  if docker exec "$postgres" pg_isready -h 127.0.0.1 -U postgres >/dev/null &&
     docker exec "$mongo" mongosh --quiet --eval 'quit(db.adminCommand({ping: 1}).ok ? 0 : 1)' >/dev/null 2>&1 &&
     docker exec "$mongo" grep -q mongod /proc/1/comm; then break; fi
  sleep 1
done
port=$(docker port "$mongo" 27017/tcp)
MONGO_SECRET="$private/mongo" node replay.mjs mongo "${port##*:}" >"$results/mern.json"
port=$(docker port "$postgres" 5432/tcp)
PG_SECRET="$private/pg" node replay.mjs postgres "${port##*:}" >"$results/ts-pg.json"
