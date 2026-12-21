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
-- Create three distinct inert identities exactly once. No password or membership
-- is created here. The expired sentinel prevents reuse after closure.
DO $prepare$
BEGIN
  IF EXISTS(SELECT 1 FROM job08_dev.reservation)
    OR EXISTS(SELECT 1 FROM pg_roles WHERE rolname IN ('job08_dev_hub_login','job08_dev_worker_login','job08_dev_receiver_login'))
    OR EXISTS(SELECT 1 FROM pg_auth_members m JOIN pg_roles r ON r.oid=m.roleid OR r.oid=m.member
          WHERE r.rolname IN ('job08_dev_hub','job08_dev_worker','job08_dev_receiver')
          AND NOT(m.roleid=r.oid AND m.member=(SELECT oid FROM pg_roles WHERE rolname=current_user)
            AND m.grantor=10 AND m.admin_option AND NOT m.inherit_option AND NOT m.set_option))
  THEN RAISE EXCEPTION 'JOB08: reservation or membership drift; preparation denied'; END IF;
END;
$prepare$;
CREATE ROLE job08_dev_hub_login NOLOGIN INHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS CONNECTION LIMIT 1 PASSWORD NULL VALID UNTIL '1970-01-01 00:00:00+00';
CREATE ROLE job08_dev_worker_login NOLOGIN INHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS CONNECTION LIMIT 1 PASSWORD NULL VALID UNTIL '1970-01-01 00:00:00+00';
CREATE ROLE job08_dev_receiver_login NOLOGIN INHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS CONNECTION LIMIT 1 PASSWORD NULL VALID UNTIL '1970-01-01 00:00:00+00';
COMMIT;
