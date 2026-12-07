#!/usr/bin/env bash
# CST-DEV #1947: opt-in local-only HTTP -> PG17 23-case QA.
# NEVER run on active databases. Only disposable network-none Docker DB.
# ALLOW_ISSUE1947_HTTP_PG17_QA=1 bash issue1947-http-pg17-23cases.sh
set -euo pipefail
if [[ ! -v ALLOW_ISSUE1947_HTTP_PG17_QA ]]; then
  echo "BLOCKED: explicit ALLOW_ISSUE1947_HTTP_PG17_QA=1 required"
  exit 2
fi
if [[ "$ALLOW_ISSUE1947_HTTP_PG17_QA" != "1" ]]; then
  echo "BLOCKED: explicit ALLOW_ISSUE1947_HTTP_PG17_QA=1 required"
  exit 2
fi
HERE="$(cd "$(dirname "$0")" && pwd)"
SERVICES="$(cd "$HERE/../.." && pwd)"
if [[ -v ISSUE1947_QA_SERVICES_DIR ]]; then
  if [[ -n "$ISSUE1947_QA_SERVICES_DIR" ]]; then
    SERVICES="$ISSUE1947_QA_SERVICES_DIR"
  fi
fi
IMAGE="mirror.gcr.io/library/postgres:17-alpine"
NODE_MODULE="/opt/cst-vps-dev-release/source/node_modules/.pnpm/jsonwebtoken@9.0.3/node_modules/jsonwebtoken"
PG_MODULE="/opt/cst-vps-dev-release/source/node_modules/.pnpm/pg@8.22.0/node_modules/pg"
for tool in docker node openssl git;do
  command -v "$tool" >/dev/null 2>&1 || { echo "BLOCKED: test tool missing";exit 2; }
done
docker image inspect "$IMAGE" >/dev/null 2>&1 || { echo "BLOCKED: locally cached PG image absent, refusing pull";exit 2; }
[[ -d "$NODE_MODULE" && -d "$PG_MODULE" ]] || { echo "BLOCKED: local Node package unavailable";exit 2; }
WORK="$(mktemp -d /tmp/cst-issue1947-http23-code-XXXXXX)"
SOCKET="$(mktemp -d /tmp/cst-issue1947-http23-socket-XXXXXX)"
C="cst-issue1947-http23-$$"
cleanup(){
  docker stop --time 5 "$C" >/dev/null 2>&1 || true
  rm -rf -- "$WORK" "$SOCKET"
}
trap cleanup EXIT
chown 70:70 "$SOCKET"
chmod 0700 "$SOCKET"
copy_checked(){
  local src="$1" dest="$2" expected="$3"
  [[ -f "$src" ]] || { echo "BLOCKED: missing source";exit 2; }
  local actual; actual="$(git hash-object -- "$src")"
  [[ "$actual" == "$expected" ]] || {
    echo "BLOCKED: SHA-1 Git source mismatch for $(basename "$src")";exit 2;
  }
  cp -- "$src" "$WORK/$dest"
}
copy_checked "$SERVICES/engineeringReviewOwnerHttpAdapterDraft.ts" http.ts 8b81da1981738460c327ca032c3b10348faaaf5a
copy_checked "$SERVICES/engineeringReviewTrustedOwnerBoundaryDraft.ts" trust.ts 1ef86d6dc674f58d163ff7dffc37b9b6e8b452fe
copy_checked "$SERVICES/engineeringReviewOwnerSessionVerifierDraft.ts" session.ts 5302b79dcea38a23cdb28dde1f04bb0151b5849c
copy_checked "$SERVICES/engineeringReviewOwnerAtomicIntentDraft.ts" atomic.ts 6d1471bb3258f9e90d69efe4094d1535ffe1b112
copy_checked "$SERVICES/engineeringReviewOwnerDraftPreflight.ts" preflight.ts fda33c509da41dae46f705d0947c8ce782ec0415
copy_checked "$SERVICES/engineeringReviewOwnerPg17DisposableAdapter.ts" pgadapter.ts b242ef957100be8991bcf4a1746bbea308252466
copy_checked "$HERE/issue1947-postgres17-disposable.sql" base.sql a5836214132f0d356bd8d2d3b23c6f89d83dbfeb
copy_checked "$HERE/issue1947-postgres17-leastprivilege.sql" roles.sql 14844dc357cf222e5b65a69ecefc580b0ccb12a3
cp -- "$HERE/issue1947-http-pg17-23cases.mjs" "$WORK/run.mjs"
# Build TEMPORARY Node22-native module imports in scratch; originals unchanged.
(
cd "$WORK"
node --input-type=module <<'JS'
import fs from "node:fs";
const names=["http","trust","session","atomic","preflight","pgadapter"];
const refs={
  engineeringReviewOwnerHttpAdapterDraft:"http",
  engineeringReviewTrustedOwnerBoundaryDraft:"trust",
  engineeringReviewOwnerSessionVerifierDraft:"session",
  engineeringReviewOwnerAtomicIntentDraft:"atomic",
  engineeringReviewOwnerDraftPreflight:"preflight",
  engineeringReviewOwnerPg17DisposableAdapter:"pgadapter",
};
for(const name of names){
  let code=fs.readFileSync(name+".ts","utf8");
  for(const [before,after] of Object.entries(refs)){
    code=code.replaceAll("./"+before+".js","./"+after+"-run.ts");
  }
  fs.writeFileSync(name+"-run.ts",code);
}
JS
mkdir -p node_modules
ln -s "$NODE_MODULE" node_modules/jsonwebtoken
)
docker run -d --rm --name "$C" --network none --read-only \
  -v "$SOCKET":/var/run/postgresql:rw \
  --tmpfs /var/lib/postgresql/data:rw,nosuid,size=160m \
  --tmpfs /tmp:rw,nosuid,size=32m \
  --memory=384m --cpus=1 --pids-limit=128 --log-driver=none \
  -e POSTGRES_HOST_AUTH_METHOD=trust -e POSTGRES_DB=qa_issue1947 \
  "$IMAGE" -c listen_addresses='' >/dev/null
ready=0
for _ in $(seq 1 20);do
  if docker exec "$C" pg_isready -U postgres -d qa_issue1947 -h /var/run/postgresql >/dev/null 2>&1;then
    ready=1;break
  fi
  sleep 1
done
[[ "$ready" == 1 ]] || { echo "FAIL: isolated PG17 did not become ready";exit 2; }
[[ "$(docker inspect "$C" --format '{{.HostConfig.NetworkMode}}|{{json .HostConfig.PortBindings}}')" == 'none|{}' ]] || {
  echo "BLOCKED: network or port isolation mismatch";exit 2;
}
db_state="$(docker exec "$C" psql -U postgres -d qa_issue1947 -h /var/run/postgresql -Atqc "SELECT current_database()||'|'||(inet_server_addr() IS NULL)::text")"
[[ "$db_state" == 'qa_issue1947|true' ]] || { echo "BLOCKED: DB/socket identity mismatch";exit 2; }
docker exec -i "$C" psql -U postgres -d qa_issue1947 -h /var/run/postgresql -q -v ON_ERROR_STOP=1 -f - < "$WORK/base.sql"
docker exec -i "$C" psql -U postgres -d qa_issue1947 -h /var/run/postgresql -q -v ON_ERROR_STOP=1 -f - < "$WORK/roles.sql"
QA_PASSWORD="$(openssl rand -hex 32)"
printf "SET password_encryption='scram-sha-256';ALTER ROLE qa_issue1947_caller LOGIN PASSWORD '%s';\n" "$QA_PASSWORD" |
 docker exec -i "$C" psql -U postgres -d qa_issue1947 -h /var/run/postgresql -q -v ON_ERROR_STOP=1 >/dev/null
docker exec -u postgres "$C" sh -c \
 '(echo "local qa_issue1947 qa_issue1947_caller scram-sha-256"; cat "$PGDATA/pg_hba.conf") > "$PGDATA/pg_hba.new" && chmod 600 "$PGDATA/pg_hba.new" && mv "$PGDATA/pg_hba.new" "$PGDATA/pg_hba.conf" && pg_ctl -D "$PGDATA" reload >/dev/null'
rule_count="$(docker exec "$C" psql -U postgres -d qa_issue1947 -h /var/run/postgresql -Atqc "SELECT count(*) FROM pg_hba_file_rules WHERE auth_method='scram-sha-256' AND 'qa_issue1947_caller'=ANY(user_name) AND 'qa_issue1947'=ANY(database)")"
[[ "$rule_count" == 1 ]] || { echo "BLOCKED: isolated SCRAM policy not active";exit 2; }
echo "ISSUE1947_23_CASE_REAL_HTTP_PG17_START; NETWORK=none; DB=qa_issue1947"
ISSUE1947_QA_DB_PASSWORD="$QA_PASSWORD" ISSUE1947_QA_SOCKET_DIR="$SOCKET" \
  node --experimental-strip-types "$WORK/run.mjs"
unset QA_PASSWORD
echo "ISSUE1947_23_CASE_REAL_HTTP_PG17_DONE; OWNER_APPROVAL=false; LIVE_DEV_DB=false; PROD_DB=false; RELEASE=NO_GO"
