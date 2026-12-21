#!/usr/bin/env bash
# SOURCE PROPOSAL ONLY. A trusted DBA may run this in a real local terminal
# ONLY after fresh approval, source review and dormant login preparation.
# Never run inside an agent/remote tool, CI, recorded session, or shell history.
# This script generates, accepts, prints, transfers and stores NO passwords.
# psql itself securely prompts; the DBA supplies distinct credentials held by
# their respective authorized custodian through an established secret manager.
set -euo pipefail
[[ -t 0 && -t 1 && -t 2 ]] || { echo 'JOB08: real local TTY required'; exit 1; }
[[ "${JOB08_DBA_PROMPT_APPROVED:-}" == CUSTODIAN_LOCAL_UNRECORDED_ONLY ]] || {
  echo 'JOB08: custodian approval not established'; exit 1;
}
ca="${1:-}"
route="${2:-}"
[[ "$ca" == /* && -f "$ca" && ! -L "$ca" ]] || { echo 'JOB08: absolute non-symlink CA file required'; exit 1; }
# On the authorized Linux host only, root-owned, no group/world writing.
[[ "$(stat -c '%u' -- "$ca")" == 0 ]] || { echo 'JOB08: CA owner not root'; exit 1; }
mode="$(stat -c '%a' -- "$ca")"
(( (8#$mode & 8#022) == 0 )) || { echo 'JOB08: CA file writable by other principals'; exit 1; }
expected='80:70:25:AD:50:D4:ED:21:9D:2C:9C:7D:29:9C:00:4F:82:4E:B0:0C:F7:F6:5A:FE:F6:07:D0:7B:72:E6:CA:FA'
actual="$(/usr/bin/openssl x509 -in "$ca" -noout -fingerprint -sha256)"
[[ "${actual#*=}" == "$expected" ]] || { echo 'JOB08: CA differs from reviewed Hub pin'; exit 1; }
case "$route" in
  direct) host=db.xssrfshdrtdfupgqwfdw.supabase.co; username=postgres ;;
  session) host=aws-1-ap-southeast-2.pooler.supabase.com; username=postgres.xssrfshdrtdfupgqwfdw ;;
  *) echo 'JOB08: independently verified project Dashboard direct/session route required'; exit 1 ;;
esac
# Explicit fixed endpoint, no PG* overrides, no stored connection password.
# -W and \password prompts must be entered only by DBA, not tool inputs.
guard="$(cat <<'SQL'
DO $guard$
BEGIN
 IF current_database()<>'postgres' OR current_user<>'postgres' OR session_user<>'postgres'
   OR (SELECT oid FROM pg_database WHERE datname=current_database())<>5
   OR (SELECT system_identifier::text FROM pg_control_system()) IS DISTINCT FROM '7637214177080662943'
   OR NOT EXISTS(SELECT 1 FROM pg_stat_ssl WHERE pid=pg_backend_pid() AND ssl)
   OR to_regnamespace('job08_dev') IS NULL
 THEN RAISE EXCEPTION 'JOB08: DEV DBA identity/TLS mismatch'; END IF;
 IF EXISTS(SELECT 1 FROM job08_dev.reservation)
   OR (SELECT count(*) FROM pg_roles WHERE rolname IN ('job08_dev_hub_login','job08_dev_worker_login','job08_dev_receiver_login')
       AND NOT rolcanlogin AND NOT rolsuper AND NOT rolcreatedb AND NOT rolcreaterole AND NOT rolreplication
       AND NOT rolbypassrls AND rolvaliduntil='1970-01-01 00:00:00+00'::timestamptz)<>3
   OR EXISTS(SELECT 1 FROM pg_auth_members m JOIN pg_roles r ON r.oid=m.roleid OR r.oid=m.member
       WHERE r.rolname IN ('job08_dev_hub_login','job08_dev_worker_login','job08_dev_receiver_login')
       AND NOT(m.roleid=r.oid AND m.member=(SELECT oid FROM pg_roles WHERE rolname=current_user)
         AND m.grantor=10 AND m.admin_option AND NOT m.inherit_option AND NOT m.set_option))
 THEN RAISE EXCEPTION 'JOB08: dormant login scope mismatch'; END IF;
END;
$guard$;
SQL
)"
# No .pgpass file or client-side service overrides, no SQL or credential echo.
env -i PATH=/usr/bin:/bin LANG=C.UTF-8 LC_ALL=C.UTF-8 TERM="${TERM:-dumb}" \
  PGSSLMODE=verify-full PGSSLROOTCERT="$ca" PGCONNECT_TIMEOUT=8 PGAPPNAME=job08-dev-dba-prompt \
  /usr/bin/psql -X -v ON_ERROR_STOP=1 --host="$host" --port=5432 --username="$username" --dbname=postgres \
  --password -c "$guard" -c "SET password_encryption='scram-sha-256'" \
  -c '\password job08_dev_hub_login' \
  -c '\password job08_dev_receiver_login' \
  -c '\password job08_dev_worker_login'
echo 'JOB08: password prompt completed while roles remain NOLOGIN; not authorized to activate.'
