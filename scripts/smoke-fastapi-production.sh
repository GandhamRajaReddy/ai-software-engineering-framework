#!/usr/bin/env bash
set -euo pipefail

image=${1:?Supply the built FastAPI image}
prefix="asef-fastapi-smoke-$$"
database="$prefix-db"
application="$prefix-app"
cleanup() {
  docker rm -f "$application" "$database" >/dev/null 2>&1 || true
  docker network rm "$prefix" >/dev/null 2>&1 || true
}
trap cleanup EXIT

export POSTGRES_PASSWORD="$(openssl rand -hex 24)"
export JWT_SECRET="$(openssl rand -hex 32)"
app_password="$(openssl rand -hex 24)"
docker network create "$prefix" >/dev/null
docker run -d --name "$database" --network "$prefix" -e POSTGRES_PASSWORD \
  -e POSTGRES_DB=testdb postgres:16-alpine >/dev/null
ready=0
for attempt in {1..30}; do
  if docker exec "$database" pg_isready -h 127.0.0.1 -U postgres -d testdb >/dev/null 2>&1; then
    ready=1
    break
  fi
  sleep 1
done
test "$ready" = 1

export DATABASE_URL="postgresql+asyncpg://postgres:$POSTGRES_PASSWORD@$database:5432/testdb"
docker run --rm --network "$prefix" --entrypoint alembic -e DATABASE_URL "$image" upgrade head
docker exec -i "$database" psql -X -q -v ON_ERROR_STOP=1 -U postgres -d testdb <<SQL
CREATE ROLE asef_app LOGIN PASSWORD '$app_password' NOSUPERUSER NOBYPASSRLS;
GRANT CONNECT ON DATABASE testdb TO asef_app;
GRANT USAGE ON SCHEMA public TO asef_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO asef_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO asef_app;
SQL

export DATABASE_URL="postgresql+asyncpg://asef_app:$app_password@$database:5432/testdb"
docker run -d --name "$application" --network "$prefix" -p 127.0.0.1::8000 \
  -e ENVIRONMENT=production -e DATABASE_URL -e JWT_SECRET "$image" >/dev/null
address="$(docker port "$application" 8000/tcp)"
curl -fsS --max-time 3 --retry 12 --retry-delay 1 --retry-all-errors "http://$address/healthz"
curl -fsS --max-time 3 "http://$address/readyz"
printf '\nProduction FastAPI container passed with PostgreSQL and a non-bypass application role.\n'
