-- PROPOSAL ONLY. Separate reviewed DEV release / DBA authorization required.
-- Never execute via a production connection or before independent CA and project verification.
BEGIN;
DO $guard$
BEGIN
  IF current_database()<>'postgres' OR current_user<>'postgres' OR session_user<>'postgres'
    OR (SELECT oid FROM pg_catalog.pg_database WHERE datname=current_database())<>5
    OR (SELECT system_identifier::text FROM pg_catalog.pg_control_system()) IS DISTINCT FROM '7637214177080662943'
    OR NOT EXISTS(SELECT 1 FROM pg_catalog.pg_stat_ssl WHERE pid=pg_backend_pid() AND ssl)
  THEN RAISE EXCEPTION 'JOB08: DEV DBA identity/TLS mismatch'; END IF;
  IF to_regnamespace('job08_dev') IS NULL
    OR (SELECT count(*) FROM pg_roles WHERE rolname IN ('job08_dev_hub','job08_dev_worker','job08_dev_receiver')
      AND NOT rolcanlogin AND NOT rolsuper AND NOT rolcreatedb AND NOT rolcreaterole AND NOT rolreplication AND NOT rolbypassrls)<>3
  THEN RAISE EXCEPTION 'JOB08: reviewed ledger/role missing'; END IF;
END;
$guard$;
-- Close access even if the run failed; preserve all source/receipt evidence.
-- Only these exact identities and memberships may be changed.
DO $close$
BEGIN
  IF (SELECT count(*) FROM pg_roles WHERE rolname IN('job08_dev_hub_login','job08_dev_worker_login','job08_dev_receiver_login')
    AND NOT rolsuper AND NOT rolcreatedb AND NOT rolcreaterole AND NOT rolreplication AND NOT rolbypassrls)<>3
  THEN RAISE EXCEPTION 'JOB08: exact temporary login identity drift; escalate to DBA'; END IF;
END;
$close$;
ALTER ROLE job08_dev_hub_login NOLOGIN PASSWORD NULL VALID UNTIL '2000-01-01 00:00:00+00';
ALTER ROLE job08_dev_worker_login NOLOGIN PASSWORD NULL VALID UNTIL '2000-01-01 00:00:00+00';
ALTER ROLE job08_dev_receiver_login NOLOGIN PASSWORD NULL VALID UNTIL '2000-01-01 00:00:00+00';
REVOKE job08_dev_hub FROM job08_dev_hub_login;
REVOKE job08_dev_worker FROM job08_dev_worker_login;
REVOKE job08_dev_receiver FROM job08_dev_receiver_login;
COMMIT;
-- NOLOGIN / VALID UNTIL alone do not end existing authenticated connections.
-- This separate statement happens AFTER commit, targeting exact role names only.
-- If any termination fails, closure is HOLD until independently confirmed.
SELECT usename, pg_terminate_backend(pid,5000) AS terminated
FROM pg_stat_activity WHERE usename IN('job08_dev_hub_login','job08_dev_worker_login','job08_dev_receiver_login')
  AND pid<>pg_backend_pid();
DO $verify$
BEGIN
  IF EXISTS(SELECT 1 FROM pg_stat_activity WHERE usename IN('job08_dev_hub_login','job08_dev_worker_login','job08_dev_receiver_login'))
     OR (SELECT count(*) FROM pg_roles WHERE rolname IN('job08_dev_hub_login','job08_dev_worker_login','job08_dev_receiver_login')
         AND NOT rolcanlogin AND rolvaliduntil='2000-01-01 00:00:00+00'::timestamptz)<>3
     OR EXISTS(SELECT 1 FROM pg_auth_members m JOIN pg_roles r ON r.oid=m.roleid OR r.oid=m.member
       WHERE r.rolname IN ('job08_dev_hub_login','job08_dev_worker_login','job08_dev_receiver_login')
       AND NOT(m.roleid=r.oid AND m.member=(SELECT oid FROM pg_roles WHERE rolname=current_user)
         AND m.grantor=10 AND m.admin_option AND NOT m.inherit_option AND NOT m.set_option))
  THEN RAISE EXCEPTION 'JOB08: closure not verified; DBA investigation required'; END IF;
END;
$verify$;
SELECT 'JOB08_TEMP_LOGIN_CLOSED_NO_JOB_RESULT_ASSERTED' AS status;
