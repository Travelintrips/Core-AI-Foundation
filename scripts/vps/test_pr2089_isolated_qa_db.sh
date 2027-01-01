#!/usr/bin/env bash
# QA-only regression with an existing image's dependencies; source is mounted
# read-only. This is not deployment or a real provider/receipt test.
set -euo pipefail
umask 077
cd "$(dirname "$0")/../.."
root="$PWD"
image="${1:?Provide the verified local DEV candidate image tag}"
# No pulls; no access to operational networks, DBs, host ports or volumes.
docker image inspect "$image" >/dev/null
docker image inspect postgres:17-alpine >/dev/null
work="$(mktemp -d /tmp/cst-pr2089-qa-db.XXXXXXXX)"
pg="cst-pr2089-qa-db-${work##*.}"
cleanup() {
  docker rm -f "$pg" >/dev/null 2>&1 || true
  rm -rf -- "$work"
}
trap cleanup EXIT
openssl rand -hex 32 > "$work/admin-password"
openssl rand -hex 32 > "$work/runtime-password"
{
  printf '%s\n' 'APP_ENV=development' 'NODE_ENV=development' 'AI_DEV_BACKGROUND_RUNTIME_ENABLED=false' 'CST_DEV_QA_DATABASE_MODE=isolated-qa' 'PG_POOL_MAX=1'
  printf 'CST_DEV_QA_DATABASE_URL=postgresql://cst_qa_pr2089_runtime:%s@127.0.0.1:5432/cst_qa_pr2089\n' "$(cat "$work/runtime-password")"
} > "$work/qa.env"
docker run --pull never -d --name "$pg" --network none --memory 256m --cpus 0.5 --pids-limit 80 \
  --tmpfs /var/lib/postgresql/data:rw,nosuid,size=128m \
  --mount "type=bind,src=$work/admin-password,dst=/run/qa-admin-password,readonly" \
  -e POSTGRES_PASSWORD_FILE=/run/qa-admin-password -e POSTGRES_USER=cst_qa_owner -e POSTGRES_DB=cst_qa_pr2089 \
  postgres:17-alpine -c listen_addresses=127.0.0.1 -c max_connections=10 >/dev/null
for attempt in $(seq 1 45); do
  if docker exec "$pg" pg_isready -h 127.0.0.1 -U cst_qa_owner -d cst_qa_pr2089 >/dev/null 2>&1; then break; fi
  sleep 1
done
docker exec "$pg" pg_isready -h 127.0.0.1 -U cst_qa_owner -d cst_qa_pr2089 >/dev/null
test "$(docker inspect "$pg" --format '{{.HostConfig.NetworkMode}}')" = none
{
  printf "CREATE ROLE cst_qa_pr2089_runtime LOGIN NOINHERIT NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION PASSWORD '%s';\n" "$(cat "$work/runtime-password")"
  cat <<'SQL'
REVOKE ALL ON DATABASE cst_qa_pr2089 FROM PUBLIC;
GRANT CONNECT ON DATABASE cst_qa_pr2089 TO cst_qa_pr2089_runtime;
CREATE SCHEMA ai_platform;
REVOKE ALL ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA ai_platform TO cst_qa_pr2089_runtime;
ALTER DATABASE cst_qa_pr2089 SET cst.qa_scope TO 'cst_qa_pr2089';
SQL
} | docker exec -i "$pg" psql -X -q -U cst_qa_owner -d cst_qa_pr2089 -v ON_ERROR_STOP=1 >/dev/null
cat > "$work/check.mts" <<'TS'
import assert from "node:assert/strict";
import { pool } from "./src/index.ts";
const shouldReject = process.argv[2] === "reject";
try {
  if (shouldReject) {
    await assert.rejects(() => pool.query("SELECT 1"), /CST_DEV_QA_DATABASE_SESSION_IDENTITY_DENIED/);
    console.log("QA_SESSION_IDENTITY_NEGATIVE_PASS");
  } else {
    const r = await pool.query("SELECT current_database() AS database, current_user AS role");
    assert.deepEqual(r.rows, [{database:"cst_qa_pr2089",role:"cst_qa_pr2089_runtime"}]);
    console.log("QA_SESSION_IDENTITY_POSITIVE_PASS");
  }
} finally {
  await pool.end();
}
TS
run_check() {
  docker run --pull never --rm --network "container:$pg" --memory 512m --cpus 0.75 --pids-limit 100 \
    --cap-drop ALL --security-opt no-new-privileges --env-file "$work/qa.env" \
    --mount "type=bind,src=$root/lib/db/src/env.ts,dst=/app/lib/db/src/env.ts,readonly" \
    --mount "type=bind,src=$root/lib/db/src/index.ts,dst=/app/lib/db/src/index.ts,readonly" \
    --mount "type=bind,src=$root/lib/db/src/isolatedQaDatabase.ts,dst=/app/lib/db/src/isolatedQaDatabase.ts,readonly" \
    --mount "type=bind,src=$work/check.mts,dst=/app/lib/db/qa-session-check.mts,readonly" \
    --entrypoint /app/scripts/node_modules/.bin/tsx "$image" /app/lib/db/qa-session-check.mts "$1"
}
run_check accept
docker exec "$pg" psql -X -q -U cst_qa_owner -d cst_qa_pr2089 -v ON_ERROR_STOP=1 \
  -c "ALTER DATABASE cst_qa_pr2089 RESET cst.qa_scope;"
run_check reject
docker exec "$pg" psql -X -q -U cst_qa_owner -d cst_qa_pr2089 -v ON_ERROR_STOP=1 \
  -c "ALTER DATABASE cst_qa_pr2089 SET cst.qa_scope TO 'cst_qa_pr2089'; ALTER ROLE cst_qa_pr2089_runtime BYPASSRLS;"
run_check reject
echo "ISOLATED_PG17_REGRESSION_PASS network=none dedicated_role=true live_data=false provider_request=false"
