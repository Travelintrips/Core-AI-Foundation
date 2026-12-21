#!/usr/bin/env bash
# New rollback-specific regression. Do not invoke on any existing or remote DB.
# The ephemeral service MUST be initialized with POSTGRES_USER=job08_fixture_bootstrap
# and POSTGRES_DB=job08_rollback_disposable (bootstrap superuser OID 10).
set -euo pipefail
: "${JOB08_ROLLBACK_DATABASE_URL:?new localhost disposable PostgreSQL 17 service required}"
: "${JOB08_DISPOSABLE_APPROVED:?must equal LOCAL_EPHEMERAL_ONLY}"
[[ "$JOB08_DISPOSABLE_APPROVED" == LOCAL_EPHEMERAL_ONLY ]]
python3 - "$JOB08_ROLLBACK_DATABASE_URL" <<'PY'
import sys
from urllib.parse import urlsplit
u=urlsplit(sys.argv[1])
if u.scheme not in ('postgresql','postgres') or u.hostname not in ('127.0.0.1','localhost','::1') or u.path!='/job08_rollback_disposable' or u.query or u.fragment or u.username!='job08_fixture_bootstrap':
    raise SystemExit('refusing non-local/non-disposable connection')
PY
cd -- "$(dirname -- "$0")"
psql_cmd=(psql "$JOB08_ROLLBACK_DATABASE_URL" -X -v ON_ERROR_STOP=1)
[[ "$("${psql_cmd[@]}" -Atc "select current_database() || ':' || current_user || ':' || (select oid::text from pg_roles where rolname=current_user) || ':' || (current_setting('server_version_num')::int/10000)::text")" == job08_rollback_disposable:job08_fixture_bootstrap:10:17 ]]
[[ "$("${psql_cmd[@]}" -Atc "select count(*) from pg_roles where rolname in ('postgres','aicore_dev_runtime','job08_dev_hub','job08_dev_worker','job08_dev_receiver','job08_fixture_consumer')")" == 0 ]]
[[ "$("${psql_cmd[@]}" -Atc "select count(*) from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname in ('public','job08_dev') and c.relkind in ('r','p')")" == 0 ]]
temp=$(mktemp -d)
trap 'rm -rf -- "$temp"' EXIT
migration=../migrations/job08-onejob-DEV-only.sql
rollback=../migrations/job08-onejob-DEV-only-rollback.sql
# Verify real reviewed source rejects the wrong database before any DDL.
for file in "$migration" "$rollback"; do
  if "${psql_cmd[@]}" -f "$file" >"$temp/guard.log" 2>&1; then
    echo "ERROR: real migration/rollback guard unexpectedly passed"; exit 1
  fi
  grep -F 'JOB08: DEV database identity/role mismatch' "$temp/guard.log"
done
# Build a nonsuperuser DBA analogous to actual Supabase postgres. All changes
# below occur only inside the freshly initialized disposable service.
"${psql_cmd[@]}" <<'SQL'
CREATE ROLE postgres NOLOGIN CREATEROLE NOSUPERUSER NOCREATEDB BYPASSRLS;
GRANT CREATE,CONNECT ON DATABASE job08_rollback_disposable TO postgres;
GRANT USAGE,CREATE ON SCHEMA public TO postgres;
SET ROLE postgres;
SET createrole_self_grant='';
SQL
dba_cmd=("${psql_cmd[@]}" -c "SET ROLE postgres; SET createrole_self_grant=''")
# Use existing shape definition for the synthetic tables only; no prior job or
# lifecycle fixture is executed.
"${dba_cmd[@]}" -f job08-disposable-setup.sql
# Replace exactly the fingerprint guard in TEMP copies; keep all reviewed DDL
# and rollback logic unchanged. Never apply transformed SQL to DEV.
python3 - "$migration" "$rollback" "$temp" <<'PY'
import pathlib,re,sys
guard="""DO $guard$
BEGIN
 IF current_database()<>'job08_rollback_disposable' OR current_user<>'postgres'
   OR session_user<>'job08_fixture_bootstrap' THEN
   RAISE EXCEPTION 'fixture identity mismatch';
 END IF;
END;
$guard$;"""
for src,name in zip(sys.argv[1:3],('migration.sql','rollback.sql')):
    s=pathlib.Path(src).read_text()
    x,n=re.subn(r'DO \$guard\$.*?\$guard\$;',lambda _:guard,s,count=1,flags=re.S)
    assert n==1
    pathlib.Path(sys.argv[3],name).write_text(x)
PY
"${dba_cmd[@]}" -f "$temp/migration.sql"
# Verify the real CREATEROLE-generated membership shape, not an artificial grant.
"${dba_cmd[@]}" -f - <<'SQL'
DO $assert$
BEGIN
  IF current_user <> 'postgres' OR (SELECT rolsuper FROM pg_roles WHERE rolname=current_user) THEN
    RAISE EXCEPTION 'fixture did not run as nonsuperuser postgres';
  END IF;
  IF (SELECT count(*) FROM pg_auth_members m JOIN pg_roles p ON p.oid=m.roleid
          JOIN pg_roles c ON c.oid=m.member
       WHERE p.rolname IN ('job08_dev_hub','job08_dev_worker','job08_dev_receiver')
         AND c.rolname='postgres' AND m.grantor=10
         AND m.admin_option AND NOT m.inherit_option AND NOT m.set_option) <> 3
  THEN RAISE EXCEPTION 'expected exact bootstrap creator ADMIN-only edges'; END IF;
  IF (SELECT count(*) FROM pg_auth_members m JOIN pg_roles p ON p.oid=m.roleid OR p.oid=m.member
        WHERE p.rolname IN ('job08_dev_hub','job08_dev_worker','job08_dev_receiver'))<>3
  THEN RAISE EXCEPTION 'unexpected initial isolated role memberships'; END IF;
  IF pg_has_role(current_user,'job08_dev_worker','USAGE')
     OR pg_has_role(current_user,'job08_dev_hub','USAGE')
     OR pg_has_role(current_user,'job08_dev_receiver','USAGE')
  THEN RAISE EXCEPTION 'creator edge unexpectedly inherits runtime privileges'; END IF;
  IF NOT has_function_privilege('job08_dev_hub','job08_dev.register(uuid,text,text,text,timestamptz)','EXECUTE')
     OR NOT has_function_privilege('job08_dev_worker','job08_dev.claim_a(uuid,text,text,integer,integer)','EXECUTE')
     OR NOT has_function_privilege('job08_dev_receiver','job08_dev.ack(uuid,bigint,uuid,text)','EXECUTE')
     OR has_function_privilege('job08_dev_worker','job08_dev.ack(uuid,bigint,uuid,text)','EXECUTE')
     OR has_function_privilege('job08_dev_receiver','job08_dev.register(uuid,text,text,text,timestamptz)','EXECUTE')
     OR has_table_privilege('job08_dev_worker','job08_dev.reservation','SELECT')
  THEN RAISE EXCEPTION 'nonsuperuser installation produced incorrect ACL'; END IF;
END;
$assert$;
CREATE ROLE job08_fixture_consumer NOLOGIN;
GRANT job08_dev_worker TO job08_fixture_consumer WITH ADMIN FALSE, INHERIT FALSE, SET FALSE;
SQL
expect_refusal() {
  if "${dba_cmd[@]}" -f "$temp/rollback.sql" >"$temp/refused.log" 2>&1; then
    echo 'ERROR: rollback accepted unauthorized membership'; exit 1
  fi
  grep -F 'JOB08: role drift or membership; rollback prohibited' "$temp/refused.log"
  [[ "$("${dba_cmd[@]}" -Atc "select to_regnamespace('job08_dev') is not null" | tail -n1)" == t ]]
}
# Other member on an isolated role, even without INHERIT/SET, is disallowed.
expect_refusal
"${dba_cmd[@]}" -c "REVOKE job08_dev_worker FROM job08_fixture_consumer; GRANT job08_fixture_consumer TO job08_dev_worker WITH ADMIN FALSE, INHERIT FALSE, SET FALSE"
# Outgoing membership of isolated role in another role is also disallowed.
expect_refusal
"${dba_cmd[@]}" -c "REVOKE job08_fixture_consumer FROM job08_dev_worker; DROP ROLE job08_fixture_consumer"
# The unchanged rollback should now succeed despite the three unavoidable
# creator ADMIN-only edges, removing only the new purpose-specific objects.
"${dba_cmd[@]}" -f "$temp/rollback.sql"
"${dba_cmd[@]}" -f - <<'SQL'
DO $assert$
BEGIN
  IF to_regnamespace('job08_dev') IS NOT NULL
     OR EXISTS(SELECT 1 FROM pg_roles WHERE rolname IN ('job08_dev_hub','job08_dev_worker','job08_dev_receiver'))
     OR EXISTS(SELECT 1 FROM pg_trigger WHERE tgname IN ('job08_dev_task_quarantine','job08_dev_execution_quarantine'))
     OR to_regclass('public.ai_tasks') IS NULL OR to_regclass('public.ai_execution_jobs') IS NULL
     OR EXISTS(SELECT 1 FROM public.ai_tasks) OR EXISTS(SELECT 1 FROM public.ai_execution_jobs)
  THEN RAISE EXCEPTION 'rollback did not preserve empty generic fixture and remove isolated objects'; END IF;
END;
$assert$;
SELECT 'JOB08_PG17_CREATOR_EDGE_ROLLBACK_REGRESSION_PASS_ONLY' AS result;
SQL
