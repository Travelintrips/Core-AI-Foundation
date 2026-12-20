#!/usr/bin/env bash
set -euo pipefail
: "${JOB08_DISPOSABLE_DATABASE_URL:?only a new local disposable postgres service is supported}"
: "${JOB08_DISPOSABLE_APPROVED:?must equal LOCAL_EPHEMERAL_ONLY}"
[[ "$JOB08_DISPOSABLE_APPROVED" == LOCAL_EPHEMERAL_ONLY ]]
python3 - "$JOB08_DISPOSABLE_DATABASE_URL" <<'PY'
import sys
from urllib.parse import urlsplit
u=urlsplit(sys.argv[1])
if u.scheme not in ('postgresql','postgres') or u.hostname not in ('127.0.0.1','localhost','::1') or u.path!='/job08_disposable' or u.query or u.fragment or u.username!='postgres':
    raise SystemExit('refusing non-local/non-disposable connection')
PY
cd -- "$(dirname -- "$0")"
psql_cmd=(psql "$JOB08_DISPOSABLE_DATABASE_URL" -X -v ON_ERROR_STOP=1)
identity="$("${psql_cmd[@]}" -Atc 'select current_database() || chr(58) || current_user')"
[[ "$identity" == job08_disposable:postgres ]]
[[ "$("${psql_cmd[@]}" -Atc "select count(*) from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid=c.relnamespace where n.nspname in ('public','job08_dev') and c.relkind in ('r','p')")" == 0 ]]
temp=$(mktemp -d)
trap 'rm -rf -- "$temp"' EXIT
source=../migrations/job08-onejob-DEV-only.sql
# The real migration must refuse this non-DEV database before any DDL.
if "${psql_cmd[@]}" -f "$source" >"$temp/guard.log" 2>&1; then
  echo "ERROR: real migration guard unexpectedly passed"; exit 1
fi
grep -F 'JOB08: DEV database identity/role mismatch' "$temp/guard.log"
"${psql_cmd[@]}" -f job08-disposable-setup.sql
# Replace only the guard in a temporary file. Never edit reviewed source itself.
python3 - "$source" "$temp/migration-disposable.sql" <<'PY'
import pathlib,sys,re
s=pathlib.Path(sys.argv[1]).read_text()
guard="""DO $guard$
BEGIN
 IF current_database()<>'job08_disposable' OR current_user<>'postgres' THEN
   RAISE EXCEPTION 'fixture identity mismatch';
 END IF;
END
$guard$;"""
s,n=re.subn(r'DO \$guard\$.*?\$guard\$;',lambda _:guard,s,count=1,flags=re.S)
assert n==1
pathlib.Path(sys.argv[2]).write_text(s)
PY
"${psql_cmd[@]}" -f "$temp/migration-disposable.sql"
"${psql_cmd[@]}" -f job08-disposable-assert.sql
