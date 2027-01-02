#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
name="cst-gemini-custody-qa-$$"
qa_dir=$(mktemp -d /tmp/cst-gemini-pg17-qa.XXXXXX)
mkdir -m 0777 "$qa_dir/socket"
trap 'docker rm -f "$name" >/dev/null 2>&1 || true; rmdir "$qa_dir/socket" "$qa_dir" 2>/dev/null || true' EXIT
docker image inspect postgres:17-alpine >/dev/null
docker run -d --pull=never --network none --name "$name" -e POSTGRES_HOST_AUTH_METHOD=trust -v "$qa_dir/socket:/qa-sock" postgres:17-alpine -k "/var/run/postgresql,/qa-sock" >/dev/null
pg() { docker exec -i "$name" psql -h /qa-sock -X -v ON_ERROR_STOP=1 -U postgres -d postgres "$@"; }
# The image entrypoint starts a temporary postmaster and shuts it down.
# Readiness must only admit the final exec'ed PostgreSQL PID 1.
ready=0
for i in {1..45}; do
  if docker exec "$name" sh -c 'test "$(cat /proc/1/comm)" = postgres && pg_isready -h /qa-sock -U postgres' >/dev/null 2>&1 && test "$(pg -qAtc 'SELECT 1' 2>/dev/null)" = 1; then
    ready=1
    break
  fi
  sleep 1
done
if test "$ready" != 1; then
  printf '%s\n' CST_GEMINI_PG17_FINAL_READINESS_TIMEOUT >&2
  exit 1
fi
pg <<'SQL'
CREATE SCHEMA ai_platform;
CREATE TABLE ai_platform.ai_audit_logs (
 id serial PRIMARY KEY,module text NOT NULL,action text NOT NULL,
 resource_id text, resource_type text, actor_type text,actor_id text,status text NOT NULL DEFAULT 'success',details jsonb,
 created_at timestamptz DEFAULT now());
ALTER TABLE ai_platform.ai_audit_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_platform.ai_audit_logs FORCE ROW LEVEL SECURITY;
CREATE ROLE other_purpose NOLOGIN NOSUPERUSER NOBYPASSRLS;
CREATE TABLE ai_platform.other_purpose(id int);
GRANT USAGE ON SCHEMA ai_platform TO other_purpose;
GRANT SELECT ON ai_platform.other_purpose TO other_purpose;
SQL
pg < scripts/migrations/20270102_gemini_reviewer_custody_DEV_ONLY.sql
insert() {
  local run="$1" nonce="$2" start="$3" end="$4"
  pg -qAtc "SET ROLE cst_dev_gemini_custody_writer; INSERT INTO ai_platform.gemini_reviewer_custody_reservations(run_id,nonce,grant_digest,issued_at,expires_at) VALUES ('$run', '$nonce', repeat('a',64),floor(extract(epoch from clock_timestamp()))::bigint+$start,floor(extract(epoch from clock_timestamp()))::bigint+$end) RETURNING reservation_id;"
}
deny() { if "$@" >/dev/null 2>&1; then printf '%s\n' 'UNEXPECTED SUCCESS' >&2; exit 1; fi; }
insert 101 11111111111111111111111111111111 -1 120
deny insert 101 22222222222222222222222222222222 -1 120
deny insert 102 11111111111111111111111111111111 -1 120
deny insert 103 33333333333333333333333333333333 -10 -1
deny insert 104 44444444444444444444444444444444 20 100
deny insert 105 55555555555555555555555555555555 -1 301
echo 'PASS duplicate run, duplicate nonce, expired, future, excessive TTL'
deny pg -c "SET ROLE cst_dev_gemini_custody_writer; UPDATE ai_platform.gemini_reviewer_custody_reservations SET expires_at=0"
deny pg -c "SET ROLE cst_dev_gemini_custody_writer; DELETE FROM ai_platform.gemini_reviewer_custody_reservations"
deny pg -c "SET ROLE cst_dev_gemini_custody_writer; TRUNCATE ai_platform.gemini_reviewer_custody_reservations"
deny pg -c "SET SESSION AUTHORIZATION cst_dev_gemini_custody_writer; SET ROLE cst_dev_gemini_custody_audit"

deny pg -c "SET SESSION AUTHORIZATION other_purpose; SELECT * FROM ai_platform.gemini_reviewer_custody_reservations"
deny pg -c "SET SESSION AUTHORIZATION cst_dev_gemini_custody_reader; DELETE FROM ai_platform.gemini_reviewer_custody_reservations"
deny pg -c "SET SESSION AUTHORIZATION cst_dev_gemini_custody_writer; SELECT * FROM ai_platform.ai_audit_logs"
test "$(pg -qAtc "SET ROLE cst_dev_gemini_custody_reader; SELECT count(*) FROM ai_platform.gemini_reviewer_custody_reservations WHERE run_id='101' AND grant_digest=repeat('a',64)")" = 1
deny pg -c "SET SESSION AUTHORIZATION cst_dev_gemini_custody_reader; SELECT * FROM ai_platform.other_purpose"
deny pg -c "SET SESSION AUTHORIZATION cst_dev_gemini_custody_writer; CREATE TABLE ai_platform.shadow(x int)"
deny pg -c "SET SESSION AUTHORIZATION cst_dev_gemini_custody_writer; ALTER TABLE ai_platform.gemini_reviewer_custody_reservations DISABLE TRIGGER ALL"
deny pg -c "SET SESSION AUTHORIZATION cst_dev_gemini_custody_writer; INSERT INTO ai_platform.ai_audit_logs(module,action) VALUES ('fake','fake')"
deny pg -c "SET SESSION AUTHORIZATION cst_dev_gemini_custody_writer; INSERT INTO ai_platform.gemini_reviewer_custody_reservations(reservation_id,run_id,nonce,grant_digest,issued_at,expires_at) VALUES (gen_random_uuid(),'500',repeat('c',32),repeat('a',64),1,2)"
echo 'PASS immutable role, role escalation, wrong purpose, separate readback, DDL and caller identity denial'
pg -c "ALTER TABLE ai_platform.ai_audit_logs ADD CONSTRAINT qa_reject_new CHECK (resource_id IS NULL) NOT VALID"
deny insert 106 66666666666666666666666666666666 -1 120
test "$(pg -qAtc "SELECT count(*) FROM ai_platform.gemini_reviewer_custody_reservations WHERE run_id='106'")" = 0
pg -c "ALTER TABLE ai_platform.ai_audit_logs DROP CONSTRAINT qa_reject_new"
echo 'PASS atomic audit failure rollback'
# Closing psql with an open transaction forces disconnect rollback.
pg -q <<'SQL'
BEGIN;
SET ROLE cst_dev_gemini_custody_writer;
INSERT INTO ai_platform.gemini_reviewer_custody_reservations(run_id,nonce,grant_digest,issued_at,expires_at)
VALUES ('109',repeat('9',32),repeat('a',64),floor(extract(epoch from clock_timestamp()))::bigint-1,floor(extract(epoch from clock_timestamp()))::bigint+100);
SQL
test "$(pg -qAtc "SELECT count(*) FROM ai_platform.gemini_reviewer_custody_reservations WHERE run_id='109'")" = 0
echo 'PASS disconnect rollback before commit'
set +e
insert 107 77777777777777777777777777777777 -1 120 >/dev/null 2>&1 & a=$!
insert 108 77777777777777777777777777777777 -1 120 >/dev/null 2>&1 & b=$!
wait "$a"; x=$?
wait "$b"; y=$?
set -e
test "$(( (x==0) + (y==0) ))" = 1
test "$(pg -qAtc "SELECT count(*) FROM ai_platform.gemini_reviewer_custody_reservations")" = 2
test "$(pg -qAtc "SELECT count(*) FROM ai_platform.ai_audit_logs WHERE module='cst_dev_gemini_reviewer_custody'")" = 2
echo 'PASS race: one reservation and audit only'
set +e
insert 110 aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa -1 120 >/dev/null 2>&1 & a=$!
insert 110 bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb -1 120 >/dev/null 2>&1 & b=$!
wait "$a"; x=$?
wait "$b"; y=$?
set -e
test "$(( (x==0) + (y==0) ))" = 1
test "$(pg -qAtc "SELECT count(*) FROM ai_platform.gemini_reviewer_custody_reservations")" = 3
test "$(pg -qAtc "SELECT count(*) FROM ai_platform.ai_audit_logs WHERE module='cst_dev_gemini_reviewer_custody'")" = 3
echo 'PASS concurrent duplicate-run fence'
PYTHONDONTWRITEBYTECODE=1 PYTHONPATH=scripts/dev python3 scripts/vps/test_gemini_reviewer_custody_repository_pg17.py "$qa_dir/socket"
echo CST_GEMINI_CUSTODY_PG17_DELTA_PASS
