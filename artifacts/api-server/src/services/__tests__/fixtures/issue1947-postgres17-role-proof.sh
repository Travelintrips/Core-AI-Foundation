#!/usr/bin/env bash
# Issue #1947 CST-DEV disposable PG17 role QA: not part of CI/deploy.
# Must run ONLY on an authorized local Docker host with locally cached image.
# This script NEVER opens ports, networks or accesses existing containers.
set -euo pipefail
if [[ "$(printenv ALLOW_ISSUE1947_PG17_ROLE_QA || true)" != "1" ]]; then
  echo "BLOCKED: explicit ALLOW_ISSUE1947_PG17_ROLE_QA=1 required"
  exit 2
fi
D="$(cd "$(dirname "$0")" && pwd)"
BASE="$D/issue1947-postgres17-disposable.sql"
EXT="$D/issue1947-postgres17-leastprivilege.sql"
[[ -f "$BASE" && -f "$EXT" ]] || { echo "BLOCKED: fixture SQL missing"; exit 2; }
grep -Fq DISPOSABLE_ONLY_NO_NETWORK_REQUIRED "$BASE"
grep -Fq DISPOSABLE_ONLY_NO_NETWORK_REQUIRED "$EXT"
IMAGE=mirror.gcr.io/library/postgres:17-alpine
docker image inspect "$IMAGE" >/dev/null 2>&1 || { echo "BLOCKED: cached image absent"; exit 2; }
C="cst-issue1947-pg17-role-proof-$$"
cleanup(){ docker stop --time 5 "$C" >/dev/null 2>&1 || true; }
trap cleanup EXIT
docker run --rm -d --name "$C" --network none --read-only \
  --tmpfs /var/lib/postgresql/data:rw,nosuid,size=160m \
  --tmpfs /var/run/postgresql:rw,nosuid,size=16m \
  --tmpfs /tmp:rw,nosuid,size=32m \
  --memory=384m --cpus=1 --pids-limit=128 --log-driver=none \
  -e POSTGRES_HOST_AUTH_METHOD=trust -e POSTGRES_DB=qa_issue1947 \
  "$IMAGE" -c listen_addresses='' >/dev/null
for _ in $(seq 1 18); do
  if docker exec "$C" pg_isready -U postgres -d qa_issue1947 -h /var/run/postgresql >/dev/null 2>&1; then break; fi
  sleep 1
done
P(){ docker exec "$C" psql -U postgres -d qa_issue1947 -h /var/run/postgresql -Atq -v ON_ERROR_STOP=1 -c "$1"; }
meta="$(docker inspect "$C" --format '{{.HostConfig.NetworkMode}}|{{json .HostConfig.PortBindings}}')"
[[ "$meta" == "none|{}" ]] || { echo "BLOCKED: network or port isolation failed"; exit 2; }
[[ "$(P "SELECT current_database()||'|'||(inet_server_addr() IS NULL)::text;")" == 'qa_issue1947|true' ]] || {
  echo "BLOCKED: incorrect PG database/socket"; exit 2;
}
docker exec -i "$C" psql -U postgres -d qa_issue1947 -h /var/run/postgresql -v ON_ERROR_STOP=1 -q -f - < "$BASE"
docker exec -i "$C" psql -U postgres -d qa_issue1947 -h /var/run/postgresql -v ON_ERROR_STOP=1 -q -f - < "$EXT"
pass=0;fail=0
check(){
  if [[ "$2" == "$3" ]]; then echo "PASS $1"; pass=$((pass+1))
  else echo "FAIL $1 expected=$3 actual=$2"; fail=$((fail+1)); fi
}
v="$(P "SELECT current_database();")";check correct_disposable_database "$v" qa_issue1947
v="$(P "SELECT count(*) FROM pg_roles WHERE rolname IN ('qa_issue1947_signer','qa_issue1947_caller') AND NOT rolcanlogin AND NOT rolsuper AND NOT rolbypassrls;")";check both_roles_no_login_or_bypass "$v" 2
v="$(P "SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='qa_issue1947' AND c.relkind='r' AND c.relrowsecurity AND c.relforcerowsecurity;")";check both_tables_force_rls "$v" 2
v="$(P "SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='qa_issue1947' AND p.prosecdef AND pg_get_userbyid(p.proowner)='qa_issue1947_signer';")";check functions_owned_by_scoped_signer "$v" 2
v="$(P "SELECT count(*) FROM pg_policies WHERE schemaname='qa_issue1947' AND 'qa_issue1947_signer'=ANY(roles);")";check four_signer_rls_policies "$v" 4
v="$(P "SELECT (has_table_privilege('qa_issue1947_caller','qa_issue1947.nonces','SELECT'))::int || ':' || (has_table_privilege('qa_issue1947_caller','qa_issue1947.nonces','INSERT'))::int || ':' || (has_table_privilege('qa_issue1947_caller','qa_issue1947.nonces','UPDATE'))::int;")";check caller_no_nonce_table_privileges "$v" 0:0:0
v="$(P "SELECT (has_table_privilege('qa_issue1947_caller','qa_issue1947.intent_events','SELECT'))::int || ':' || (has_table_privilege('qa_issue1947_caller','qa_issue1947.intent_events','INSERT'))::int;")";check caller_no_audit_table_privileges "$v" 0:0
v="$(P "SET ROLE qa_issue1947_caller; SELECT current_user;")";check scoped_caller_session "$v" qa_issue1947_caller
v="$(P "SET ROLE qa_issue1947_caller; SELECT qa_issue1947.issue_nonce('issue1947-role-proof',1001,repeat('a',64),repeat('b',64),repeat('c',64),clock_timestamp()+interval '60 seconds');")";check caller_issue_via_narrow_definer "$v" ISSUED
v="$(P "SET ROLE qa_issue1947_caller; SELECT qa_issue1947.consume_nonce('issue1947-role-proof',1001,repeat('a',64),repeat('b',64),repeat('c',64),false,0);")";check caller_capture_only_intent "$v" DRAFT_INTENT_CAPTURED
v="$(P "SET ROLE qa_issue1947_caller; SELECT qa_issue1947.consume_nonce('issue1947-role-proof',1001,repeat('a',64),repeat('b',64),repeat('c',64),false,0);")";check caller_replay_denied "$v" EXPIRED_OR_REPLAYED
v="$(P "SELECT action FROM qa_issue1947.intent_events WHERE review_id='issue1947-role-proof';")";check never_real_approval "$v" DRAFT_INTENT_ONLY
set +e
e="$(P "SET ROLE qa_issue1947_caller; UPDATE qa_issue1947.nonces SET state='PENDING' WHERE review_id='issue1947-role-proof';" 2>&1)"
rc=$?
set -e
if [[ "$rc" -ne 0 ]] && grep -q 'permission denied' <<<"$e"; then check caller_direct_update_denied yes yes
else check caller_direct_update_denied no yes; fi
set +e
e="$(P "SET ROLE qa_issue1947_caller; INSERT INTO qa_issue1947.intent_events(review_id,nonce_sha256,owner_id) VALUES('issue1947-untrusted',repeat('a',64),1001);" 2>&1)"
rc=$?
set -e
if [[ "$rc" -ne 0 ]] && grep -q 'permission denied' <<<"$e"; then check caller_direct_audit_insert_denied yes yes
else check caller_direct_audit_insert_denied no yes; fi
set +e
e="$(P "SET ROLE qa_issue1947_caller; SELECT qa_issue1947.issue_nonce('issue1947-wrong-owner',2002,repeat('d',64),repeat('b',64),repeat('c',64),clock_timestamp()+interval '60 seconds');" 2>&1)"
rc=$?
set -e
if [[ "$rc" -ne 0 ]] && grep -Eq 'row-level security|permission denied' <<<"$e"; then check signer_rls_rejects_wrong_owner yes yes
else check signer_rls_rejects_wrong_owner no yes; fi
echo "CST_DEV_DISPOSABLE_PG17_ROLE_QA: PASS=$pass FAIL=$fail TEST_ONLY=true OWNER_APPROVAL=false RELEASE=NO_GO"
[[ "$fail" -eq 0 ]]
