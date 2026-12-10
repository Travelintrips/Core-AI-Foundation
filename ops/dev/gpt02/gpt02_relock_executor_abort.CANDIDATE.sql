-- REVIEW CANDIDATE ONLY: fixed CST-DEV executor shutdown, never activation.
-- The administration channel must independently pin project xssrfshdrtdfupgqwfdw
-- and its verified TLS endpoint. Run with stop-on-error, without an enclosing
-- transaction. The first COMMIT MUST precede backend termination.
-- No helper-owner access is needed. No password, membership, function body,
-- function ACL, protected role, issuance window or cleanup record is changed.
BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '8s';
SET LOCAL search_path = pg_catalog, pg_temp;
DO $lock_preflight$
DECLARE actor record;
BEGIN
 IF session_user<>'postgres' OR current_user<>'postgres'
    OR current_database()<>'postgres'
    OR current_setting('server_version_num')::integer NOT BETWEEN 170000 AND 179999
 THEN RAISE EXCEPTION 'EXECUTOR_ABORT_NATIVE_DEV_ADMIN_REQUIRED'; END IF;
 SELECT * INTO actor FROM pg_authid WHERE rolname='dev_gpt02_relock_executor';
 IF NOT FOUND OR actor.rolconnlimit<>1 OR actor.rolsuper OR actor.rolinherit
    OR actor.rolcreatedb OR actor.rolcreaterole OR actor.rolreplication OR actor.rolbypassrls
 THEN RAISE EXCEPTION 'EXECUTOR_ABORT_ROLE_BASELINE_MISMATCH'; END IF;
 IF EXISTS(SELECT 1 FROM pg_auth_members WHERE member=actor.oid)
    OR (SELECT count(*) FROM pg_auth_members WHERE roleid=actor.oid)<>1
    OR NOT EXISTS(SELECT 1 FROM pg_auth_members
      WHERE roleid=actor.oid AND member='postgres'::regrole
        AND admin_option AND NOT inherit_option AND NOT set_option)
 THEN RAISE EXCEPTION 'EXECUTOR_ABORT_MEMBERSHIP_BASELINE_MISMATCH'; END IF;
END $lock_preflight$;

-- Transient fingerprint proves this transaction changes only rolcanlogin.
-- A verifier is neither emitted nor copied into a deliverable.
CREATE TEMP TABLE gpt02_executor_abort_baseline ON COMMIT DROP AS
SELECT encode(sha256(convert_to((to_jsonb(r)-'rolcanlogin')::text,'UTF8')),'hex') AS fingerprint
FROM pg_authid r WHERE rolname='dev_gpt02_relock_executor';
ALTER ROLE dev_gpt02_relock_executor NOLOGIN;
DO $locked$
BEGIN
 IF NOT EXISTS(SELECT 1 FROM pg_authid r CROSS JOIN pg_temp.gpt02_executor_abort_baseline b
    WHERE r.rolname='dev_gpt02_relock_executor' AND NOT r.rolcanlogin
      AND encode(sha256(convert_to((to_jsonb(r)-'rolcanlogin')::text,'UTF8')),'hex')=b.fingerprint)
 THEN RAISE EXCEPTION 'EXECUTOR_ABORT_LOCK_OR_PRESERVATION_MISMATCH'; END IF;
END $locked$;
COMMIT;

-- Failure below cannot undo the committed login lock. Retry this candidate
-- after the specific termination failure is resolved through existing authority.
BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '8s';
SET LOCAL search_path = pg_catalog, pg_temp;
DO $terminate$
DECLARE backend record;
BEGIN
 IF session_user<>'postgres' OR current_user<>'postgres'
    OR current_database()<>'postgres'
 THEN RAISE EXCEPTION 'EXECUTOR_ABORT_NATIVE_DEV_ADMIN_REQUIRED'; END IF;
 IF NOT EXISTS(SELECT 1 FROM pg_authid
    WHERE rolname='dev_gpt02_relock_executor' AND NOT rolcanlogin AND rolconnlimit=1)
 THEN RAISE EXCEPTION 'EXECUTOR_ABORT_LOCK_NOT_COMMITTED'; END IF;
 PERFORM pg_stat_clear_snapshot();
 FOR backend IN SELECT pid FROM pg_stat_activity
   WHERE usename='dev_gpt02_relock_executor' AND pid<>pg_backend_pid()
 LOOP
  IF pg_terminate_backend(backend.pid,3000) IS NOT TRUE
  THEN RAISE EXCEPTION 'EXECUTOR_ABORT_TERMINATION_UNCONFIRMED'; END IF;
 END LOOP;
 PERFORM pg_stat_clear_snapshot();
 IF EXISTS(SELECT 1 FROM pg_stat_activity WHERE usename='dev_gpt02_relock_executor')
    OR NOT EXISTS(SELECT 1 FROM pg_authid
      WHERE rolname='dev_gpt02_relock_executor' AND NOT rolcanlogin AND rolconnlimit=1)
 THEN RAISE EXCEPTION 'EXECUTOR_ABORT_SESSION_OR_LOGIN_REMAINS'; END IF;
END $terminate$;
-- Keep the receipt inside this transaction: even a continue-on-error client
-- cannot emit it after the termination/verification block has failed.
SELECT json_build_object('stage','RESULT_VERIFIED','scope','EXECUTOR_DISABLED_AND_IDLE',
 'authorizationGranted',false,'signingPermitted',false,'dispatchPermitted',false,
 'releaseDecision','NO_GO') AS abort_result;
COMMIT;
