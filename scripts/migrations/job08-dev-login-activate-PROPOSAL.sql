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
-- Custodian gate MUST be recorded before applying: each distinct secret was
-- entered in local non-recorded psql \password prompt while NOLOGIN; independent
-- timed closure already armed and verified; exact app releases and scope reviewed.
-- No SQL here asserts that human gate or inspects any password hash.
DO $activate$
DECLARE deadline timestamptz; lane text; login_name text; group_name text;
BEGIN
  IF EXISTS(SELECT 1 FROM job08_dev.reservation)
    OR (SELECT count(*) FROM pg_roles WHERE rolname IN('job08_dev_hub_login','job08_dev_worker_login','job08_dev_receiver_login')
         AND NOT rolcanlogin AND rolinherit AND NOT rolsuper AND NOT rolcreatedb AND NOT rolcreaterole
         AND NOT rolreplication AND NOT rolbypassrls AND rolconnlimit=1 AND rolvaliduntil='1970-01-01 00:00:00+00'::timestamptz)<>3
    OR EXISTS(SELECT 1 FROM pg_auth_members m JOIN pg_roles r ON r.oid=m.roleid OR r.oid=m.member
      WHERE r.rolname IN ('job08_dev_hub','job08_dev_worker','job08_dev_receiver','job08_dev_hub_login','job08_dev_worker_login','job08_dev_receiver_login')
      AND NOT (m.roleid=r.oid AND m.member=(SELECT oid FROM pg_roles WHERE rolname=current_user)
         AND m.grantor=10 AND m.admin_option AND NOT m.inherit_option AND NOT m.set_option))
  THEN RAISE EXCEPTION 'JOB08: activation scope or one-use sentinel mismatch'; END IF;
  IF NOT has_function_privilege('aicore_dev_runtime','job08_dev.admit_from_reserved(uuid,text,text,text)','EXECUTE')
  THEN RAISE EXCEPTION 'JOB08: Core admission wrapper missing or denied'; END IF;
  deadline:=clock_timestamp()+interval '15 minutes';
  FOREACH lane IN ARRAY ARRAY['hub','worker','receiver'] LOOP
    login_name:='job08_dev_'||lane||'_login';
    group_name:='job08_dev_'||lane;
    EXECUTE format('GRANT %I TO %I WITH ADMIN FALSE, INHERIT TRUE, SET FALSE',group_name,login_name);
    EXECUTE format('ALTER ROLE %I LOGIN VALID UNTIL %L',login_name,deadline);
    IF NOT pg_has_role(login_name,group_name,'USAGE') OR pg_has_role(login_name,group_name,'SET')
      OR EXISTS(SELECT 1 FROM pg_roles r WHERE r.rolname<>login_name AND r.rolname<>group_name AND pg_has_role(login_name,r.oid,'MEMBER'))
      OR has_table_privilege(login_name,'public.ai_tasks','INSERT,UPDATE,DELETE,TRUNCATE')
      OR has_table_privilege(login_name,'public.ai_execution_jobs','INSERT,UPDATE,DELETE,TRUNCATE')
      OR has_table_privilege(login_name,'job08_dev.reservation','SELECT,INSERT,UPDATE,DELETE,TRUNCATE')
      OR has_table_privilege(login_name,'job08_dev.source_command','SELECT,INSERT,UPDATE,DELETE,TRUNCATE')
      OR has_table_privilege(login_name,'job08_dev.hub_ack','SELECT,INSERT,UPDATE,DELETE,TRUNCATE')
      OR has_function_privilege(login_name,'job08_dev.admit_from_reserved(uuid,text,text,text)','EXECUTE')
      OR has_function_privilege(login_name,'job08_dev.admit(uuid,text,text,text,text)','EXECUTE')
      OR has_function_privilege(login_name,'job08_dev.register(uuid,text,text,text,timestamptz)','EXECUTE') IS DISTINCT FROM (lane='hub')
      OR has_function_privilege(login_name,'job08_dev.claim_a(uuid,text,text,integer,integer)','EXECUTE') IS DISTINCT FROM (lane='worker')
      OR has_function_privilege(login_name,'job08_dev.ack(uuid,bigint,uuid,text)','EXECUTE') IS DISTINCT FROM (lane='receiver')
    THEN RAISE EXCEPTION 'JOB08: activation ACL mismatch'; END IF;
  END LOOP;
  RAISE NOTICE 'JOB08 credentials valid until % (new authentication only)',deadline;
END;
$activate$;
COMMIT;
