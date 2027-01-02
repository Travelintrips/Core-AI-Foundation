-- MANUAL ADMINISTRATION ONLY: run this entire file in ONE execution as native
-- postgres on CST-DEV xssrfshdrtdfupgqwfdw. Do not select individual GRANT lines.
-- The trusted administration channel must verify the project and TLS endpoint.
-- This uses existing ADMIN authority and modifies ONLY the existing self-granted
-- owner membership's SET option inside one transaction. Both original rows are
-- restored before commit. No credential creation, LOGIN or service/timer action.
-- Reviewed stage source: gpt02_relock_executor_stage.CANDIDATE.sql
-- Reviewed stage SHA256: 1337183386cd467a13a643d8f82906d828bfed40e08fedeb0edbdb907abb6034
-- CI verifies the embedded bytes below equal that file with ONLY its outer
-- BEGIN/COMMIT delimiter lines removed. All original stage guards are retained.
BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '20s';
SET LOCAL search_path = pg_catalog, pg_temp;

-- Capture before preflight so interstatement drift cannot become a silently
-- accepted baseline. The enabled/restored checks compare every original field.
CREATE TEMP TABLE gpt02_owner_stage_membership_baseline ON COMMIT DROP AS
SELECT * FROM pg_auth_members WHERE roleid='gpt02_store_owner'::regrole;

DO $owner_preflight$
BEGIN
 IF session_user<>'postgres' OR current_user<>'postgres'
    OR current_database()<>'postgres'
    OR current_setting('server_version_num')::integer NOT BETWEEN 170000 AND 179999
    OR NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='postgres'
      AND rolcreaterole AND NOT rolsuper)
 THEN RAISE EXCEPTION 'OWNER_STAGE_NATIVE_DEV_ADMIN_REQUIRED'; END IF;
 IF (SELECT count(*) FROM pg_temp.gpt02_owner_stage_membership_baseline)<>2
    OR pg_has_role('postgres','gpt02_store_owner','SET')
    OR (SELECT count(*) FROM pg_auth_members WHERE roleid='gpt02_store_owner'::regrole)<>2
    OR NOT EXISTS(SELECT 1 FROM pg_auth_members
      WHERE roleid='gpt02_store_owner'::regrole AND member='postgres'::regrole
        AND grantor='supabase_admin'::regrole AND admin_option
        AND NOT inherit_option AND NOT set_option)
    OR NOT EXISTS(SELECT 1 FROM pg_auth_members
      WHERE roleid='gpt02_store_owner'::regrole AND member='postgres'::regrole
        AND grantor='postgres'::regrole AND NOT admin_option
        AND NOT inherit_option AND NOT set_option)
 THEN RAISE EXCEPTION 'OWNER_STAGE_EXACT_EXISTING_MEMBERSHIPS_REQUIRED'; END IF;
END $owner_preflight$;

-- This explicit grantor targets the already-verified existing row. PostgreSQL
-- retains its unmentioned ADMIN=false and INHERIT=false options.
GRANT gpt02_store_owner TO postgres WITH SET TRUE GRANTED BY postgres;
DO $owner_enabled$
BEGIN
 IF NOT pg_has_role('postgres','gpt02_store_owner','SET')
    OR (SELECT count(*) FROM pg_auth_members WHERE roleid='gpt02_store_owner'::regrole)<>2
    OR (SELECT count(*) FROM pg_auth_members m
      JOIN pg_temp.gpt02_owner_stage_membership_baseline b ON b.oid=m.oid
      WHERE m.roleid=b.roleid AND m.member=b.member AND m.grantor=b.grantor
        AND m.admin_option=b.admin_option AND m.inherit_option=b.inherit_option
        AND m.set_option=(b.grantor='postgres'::regrole))<>2
 THEN RAISE EXCEPTION 'OWNER_STAGE_ONLY_EXISTING_SELF_SET_MAY_CHANGE'; END IF;
END $owner_enabled$;
-- OWNER_STAGE_TEST_BOUNDARY_AFTER_SET

-- BEGIN EXACT REVIEWED STAGE BODY
-- REVIEWABLE CANDIDATE ONLY. Not an automatic migration or activation command.
-- Target: CST-DEV xssrfshdrtdfupgqwfdw, PostgreSQL 17, database postgres.
-- The deployment connection must independently pin that project and TLS host.
-- Source pins are from the exact 2026-12-03 live-function snapshot beside this file.
-- No plaintext password is generated/read/exported; no LOGIN, timer, signer or dispatch is enabled.
-- A missing existing owner privilege is a blocker, never permission to add membership.
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '20s';
SET LOCAL search_path = pg_catalog, pg_temp;

CREATE TEMP TABLE gpt02_executor_function_pins (
  signature text PRIMARY KEY,
  body_before text NOT NULL,
  body_after text NOT NULL,
  owner_name name NOT NULL,
  acl_before text NOT NULL,
  acl_after text NOT NULL
) ON COMMIT DROP;
INSERT INTO gpt02_executor_function_pins VALUES
 ('gpt02_relock_audit.relock_expired_phase_a()',
  '7e5472566aeae2aab6cf7da37d9555f503aa9bd1e86d2d26ddc0dd8e53a962ee',
  '8096abe5059324231ac844d32f0677d343ab3f17278b02c188dd106a979cf011',
  'postgres',
  '{postgres=X/postgres,dev_gpt02_relock_catalog_auditor=X/postgres}',
  '{postgres=X/postgres,dev_gpt02_relock_executor=X/postgres}'),
 ('gpt02_relock_audit.relock_expired_phase_b()',
  'dd18651a1147eaa40dee0948da7f898ee3b78227b25d703b5ef9779661dd5113',
  'be41e64b93ccbc3b47bb9101dd5b5775b374f4d79872b9fd2a9ccbb4cb5dc29f',
  'postgres',
  '{postgres=X/postgres,dev_gpt02_relock_catalog_auditor=X/postgres}',
  '{postgres=X/postgres,dev_gpt02_relock_executor=X/postgres}'),
 ('gpt02_relock_audit.relock_reader_phase_a()',
  '007962f240b6fc70ac9984197075d96b052ccba2361c8779b703ff110ff1cc32',
  '93ac52db510517d521d49bab16e4ebd3c2b6428778f2c47a64c55ceedb4c0e84',
  'postgres',
  '{postgres=X/postgres,dev_gpt02_relock_catalog_auditor=X/postgres}',
  '{postgres=X/postgres,dev_gpt02_relock_executor=X/postgres}'),
 ('gpt02_relock_audit.relock_reader_phase_b()',
  '9ed88269db24e0afab44adb7cabcba1a28905e6c7f8231855f5f854cf5f0eab6',
  'f2ebe4c346b31c3512b42863273cbdc9575c88f243075189b6335f4502054ef8',
  'postgres',
  '{postgres=X/postgres,dev_gpt02_relock_catalog_auditor=X/postgres}',
  '{postgres=X/postgres,dev_gpt02_relock_executor=X/postgres}'),
 ('gpt02_private.revoke_expired_scoped_reader_grants(name)',
  'b442f0154b15f415936475e4cbc6c1c4d8fcb14da4312d71d8adcc18201d4072',
  '35bd8991b2852339422ee50d49b51dc16ef58dc9fc54976f3b8041fdcd0bec90',
  'gpt02_store_owner',
  '{gpt02_store_owner=X/gpt02_store_owner,postgres=X/gpt02_store_owner}',
  '{gpt02_store_owner=X/gpt02_store_owner,postgres=X/gpt02_store_owner}');

-- Capture this before preflight so a concurrent role change cannot become a
-- silently accepted baseline while the watchdog table locks are acquired.
-- Nothing in this transaction changes a role, verifier or membership.
CREATE TEMP TABLE gpt02_executor_role_baseline ON COMMIT DROP AS
SELECT rolname, encode(sha256(convert_to(row_to_json(r)::text,'UTF8')),'hex') AS fingerprint
FROM pg_authid r WHERE rolname IN ('dev_gpt02_relock_executor',
 'dev_gpt02_relock_catalog_auditor','dev_gpt02_attestor_evidence',
 'dev_gpt02_issuer_evidence','gpt02_issuer_evidence_reader');
CREATE TEMP TABLE gpt02_executor_membership_baseline ON COMMIT DROP AS
SELECT * FROM pg_auth_members WHERE roleid='dev_gpt02_relock_executor'::regrole
 OR member='dev_gpt02_relock_executor'::regrole;

DO $preflight$
DECLARE pin record; native_role record;
BEGIN
  IF session_user <> 'postgres' OR current_user <> 'postgres'
     OR current_database() <> 'postgres'
     OR current_setting('server_version_num')::integer NOT BETWEEN 170000 AND 179999
  THEN RAISE EXCEPTION 'EXECUTOR_STAGE_NATIVE_DEV_ADMIN_REQUIRED'; END IF;

  SELECT * INTO native_role FROM pg_authid
   WHERE rolname='dev_gpt02_relock_executor';
  IF NOT FOUND OR native_role.rolcanlogin OR native_role.rolconnlimit<>1
     OR native_role.rolpassword IS NOT NULL OR native_role.rolsuper
     OR native_role.rolinherit OR native_role.rolcreatedb OR native_role.rolcreaterole
     OR native_role.rolreplication OR native_role.rolbypassrls
  THEN RAISE EXCEPTION 'EXECUTOR_STAGE_INERT_ROLE_REQUIRED'; END IF;
  -- Preserve the creator's single ADMIN-only membership. It is not a path
  -- for postgres to SET ROLE/inherit executor, nor executor to inherit others.
  IF EXISTS (SELECT 1 FROM pg_auth_members WHERE member=native_role.oid)
     OR (SELECT count(*) FROM pg_auth_members WHERE roleid=native_role.oid)<>1
     OR NOT EXISTS (SELECT 1 FROM pg_auth_members
       WHERE roleid=native_role.oid AND member='postgres'::regrole
         AND admin_option AND NOT inherit_option AND NOT set_option)
     OR EXISTS (SELECT 1 FROM pg_stat_activity WHERE usename=native_role.rolname)
  THEN RAISE EXCEPTION 'EXECUTOR_STAGE_MEMBERSHIP_OR_SESSION_DRIFT'; END IF;

  IF (SELECT count(*) FROM pg_authid
      WHERE rolname IN ('dev_gpt02_relock_catalog_auditor',
        'dev_gpt02_attestor_evidence','dev_gpt02_issuer_evidence',
        'gpt02_issuer_evidence_reader')
        AND NOT rolcanlogin AND rolconnlimit=0
        AND NOT rolsuper AND NOT rolcreatedb AND NOT rolcreaterole
        AND NOT rolreplication AND NOT rolbypassrls AND NOT rolinherit
        AND CASE WHEN rolname='dev_gpt02_relock_catalog_auditor'
          THEN rolpassword IS NOT NULL ELSE rolpassword IS NULL END) <> 4
     OR EXISTS (SELECT 1 FROM pg_stat_activity WHERE usename IN (
        'dev_gpt02_relock_catalog_auditor','dev_gpt02_attestor_evidence',
        'dev_gpt02_issuer_evidence','gpt02_issuer_evidence_reader'))
  THEN RAISE EXCEPTION 'EXECUTOR_STAGE_PROTECTED_BASELINE_REQUIRED'; END IF;

  FOR pin IN SELECT * FROM pg_temp.gpt02_executor_function_pins
  LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_proc p JOIN pg_language l ON l.oid=p.prolang
      WHERE p.oid=to_regprocedure(pin.signature)
        AND p.prokind='f' AND p.prosecdef AND p.provolatile='v'
        AND l.lanname='plpgsql' AND pg_get_userbyid(p.proowner)=pin.owner_name
        AND p.proconfig=ARRAY['search_path=pg_catalog, pg_temp']
        AND p.proacl=pin.acl_before::aclitem[]
        AND encode(sha256(convert_to(p.prosrc,'UTF8')),'hex')=pin.body_before
    ) THEN RAISE EXCEPTION 'EXECUTOR_STAGE_FUNCTION_SOURCE_OR_ACL_DRIFT'; END IF;
  END LOOP;

  -- Existing ownership path only. As observed on 2026-12-03 this was FALSE
  -- on CST-DEV: staging must stop here with everything still unchanged.
  IF NOT pg_has_role(session_user,'gpt02_store_owner','SET')
  THEN RAISE EXCEPTION 'EXECUTOR_STAGE_EXISTING_HELPER_OWNER_ACCESS_REQUIRED'; END IF;

  -- NOINHERIT does not remove PUBLIC grants. Check effective privileges.
  IF has_database_privilege(native_role.oid,current_database(),'CREATE')
     OR EXISTS (SELECT 1 FROM pg_namespace n
         WHERE n.nspname !~ '^pg_' AND n.nspname<>'information_schema'
           AND has_schema_privilege(native_role.oid,n.oid,'CREATE'))
     OR EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
         WHERE n.nspname !~ '^pg_' AND n.nspname<>'information_schema'
           AND c.relkind IN ('r','p','v','m','f')
           AND has_schema_privilege(native_role.oid,n.oid,'USAGE')
           AND (has_table_privilege(native_role.oid,c.oid,
             'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN')
             OR has_any_column_privilege(native_role.oid,c.oid,
               'SELECT,INSERT,UPDATE,REFERENCES')))
     OR EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
         WHERE n.nspname !~ '^pg_' AND n.nspname<>'information_schema'
           AND c.relkind='S' AND has_schema_privilege(native_role.oid,n.oid,'USAGE')
           AND CASE WHEN c.relkind='S' THEN
             has_sequence_privilege(native_role.oid,c.oid,'USAGE,SELECT,UPDATE')
             ELSE false END)
     OR EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
         WHERE n.nspname !~ '^pg_' AND n.nspname<>'information_schema'
           AND p.prosecdef AND has_schema_privilege(native_role.oid,n.oid,'USAGE')
           AND has_function_privilege(native_role.oid,p.oid,'EXECUTE'))
  THEN RAISE EXCEPTION 'EXECUTOR_STAGE_EFFECTIVE_PRIVILEGE_DRIFT'; END IF;
END $preflight$;

-- Block role-window writers for this short identity/ACL transition.
LOCK TABLE gpt02_relock_audit.writer_issuance_watchdog,
           gpt02_relock_audit.reader_issuance_watchdog IN SHARE MODE;
DO $empty_windows$
BEGIN
 IF EXISTS(SELECT 1 FROM gpt02_relock_audit.writer_issuance_watchdog WHERE cleaned_at IS NULL)
 OR EXISTS(SELECT 1 FROM gpt02_relock_audit.reader_issuance_watchdog WHERE cleaned_at IS NULL)
 THEN RAISE EXCEPTION 'EXECUTOR_STAGE_OPEN_WINDOW_DENIED'; END IF;
END $empty_windows$;

DO $change_exact_callers$
DECLARE pin record; definition text;
        old_check constant text := 'session_user <> ''dev_gpt02_relock_catalog_auditor''';
        new_check constant text := 'session_user <> ''dev_gpt02_relock_executor''';
BEGIN
 FOR pin IN SELECT * FROM pg_temp.gpt02_executor_function_pins ORDER BY signature
 LOOP
  definition := pg_get_functiondef(to_regprocedure(pin.signature));
  IF (length(definition)-length(replace(definition,old_check,''))) <> length(old_check)
  THEN RAISE EXCEPTION 'EXECUTOR_STAGE_CALLER_CHECK_NOT_UNIQUE'; END IF;
  definition := replace(definition,old_check,new_check);
  IF pin.owner_name='gpt02_store_owner' THEN
   EXECUTE 'SET LOCAL ROLE gpt02_store_owner';
   EXECUTE definition;
   EXECUTE 'RESET ROLE';
  ELSE
   EXECUTE definition;
  END IF;
 END LOOP;
END $change_exact_callers$;

REVOKE ALL ON FUNCTION gpt02_relock_audit.relock_expired_phase_a(),
 gpt02_relock_audit.relock_expired_phase_b(),
 gpt02_relock_audit.relock_reader_phase_a(),
 gpt02_relock_audit.relock_reader_phase_b()
FROM dev_gpt02_relock_catalog_auditor;
GRANT USAGE ON SCHEMA gpt02_relock_audit TO dev_gpt02_relock_executor;
GRANT EXECUTE ON FUNCTION gpt02_relock_audit.relock_expired_phase_a(),
 gpt02_relock_audit.relock_expired_phase_b(),
 gpt02_relock_audit.relock_reader_phase_a(),
 gpt02_relock_audit.relock_reader_phase_b()
TO dev_gpt02_relock_executor;

DO $postflight$
DECLARE pin record; executor_oid oid := 'dev_gpt02_relock_executor'::regrole;
BEGIN
 FOR pin IN SELECT * FROM pg_temp.gpt02_executor_function_pins
 LOOP
  IF NOT EXISTS(SELECT 1 FROM pg_proc p JOIN pg_language l ON l.oid=p.prolang
     WHERE p.oid=to_regprocedure(pin.signature)
       AND p.prokind='f' AND p.prosecdef AND p.provolatile='v'
       AND l.lanname='plpgsql' AND pg_get_userbyid(p.proowner)=pin.owner_name
       AND p.proconfig=ARRAY['search_path=pg_catalog, pg_temp']
       AND p.proacl=pin.acl_after::aclitem[]
       AND encode(sha256(convert_to(p.prosrc,'UTF8')),'hex')=pin.body_after)
  THEN RAISE EXCEPTION 'EXECUTOR_STAGE_POSTFLIGHT_FUNCTION_MISMATCH'; END IF;
 END LOOP;
 IF EXISTS(SELECT 1 FROM pg_temp.gpt02_executor_role_baseline b
   LEFT JOIN pg_authid r ON r.rolname=b.rolname
   WHERE r.oid IS NULL OR
     encode(sha256(convert_to(row_to_json(r)::text,'UTF8')),'hex')<>b.fingerprint)
 THEN RAISE EXCEPTION 'EXECUTOR_STAGE_ROLE_OR_VERIFIER_CHANGED'; END IF;
 IF EXISTS((SELECT * FROM pg_auth_members
    WHERE roleid=executor_oid OR member=executor_oid)
    EXCEPT SELECT * FROM pg_temp.gpt02_executor_membership_baseline)
 OR EXISTS((SELECT * FROM pg_temp.gpt02_executor_membership_baseline)
    EXCEPT SELECT * FROM pg_auth_members
      WHERE roleid=executor_oid OR member=executor_oid)
 THEN RAISE EXCEPTION 'EXECUTOR_STAGE_MEMBERSHIP_CHANGED'; END IF;
 PERFORM pg_stat_clear_snapshot();
 IF EXISTS(SELECT 1 FROM pg_stat_activity WHERE usename IN (
    'dev_gpt02_relock_executor','dev_gpt02_relock_catalog_auditor',
    'dev_gpt02_attestor_evidence','dev_gpt02_issuer_evidence',
    'gpt02_issuer_evidence_reader'))
 THEN RAISE EXCEPTION 'EXECUTOR_STAGE_POSTFLIGHT_UNEXPECTED_SESSION'; END IF;
 IF has_schema_privilege(executor_oid,'gpt02_private','USAGE')
 OR has_function_privilege(executor_oid,
      'gpt02_private.revoke_expired_scoped_reader_grants(name)','EXECUTE')
 OR EXISTS(SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
     WHERE n.nspname !~ '^pg_' AND n.nspname<>'information_schema'
       AND c.relkind IN ('r','p','v','m','f')
       AND has_schema_privilege(executor_oid,n.oid,'USAGE')
       AND (has_table_privilege(executor_oid,c.oid,
         'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN')
         OR has_any_column_privilege(executor_oid,c.oid,'SELECT,INSERT,UPDATE,REFERENCES')))
 OR EXISTS(SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
     WHERE n.nspname !~ '^pg_' AND n.nspname<>'information_schema'
       AND c.relkind='S' AND has_schema_privilege(executor_oid,n.oid,'USAGE')
       AND CASE WHEN c.relkind='S' THEN
         has_sequence_privilege(executor_oid,c.oid,'USAGE,SELECT,UPDATE')
         ELSE false END)
 OR EXISTS(SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
     WHERE n.nspname !~ '^pg_' AND n.nspname<>'information_schema'
       AND p.prosecdef AND has_schema_privilege(executor_oid,n.oid,'USAGE')
       AND has_function_privilege(executor_oid,p.oid,'EXECUTE')
       AND p.oid NOT IN (
         'gpt02_relock_audit.relock_expired_phase_a()'::regprocedure,
         'gpt02_relock_audit.relock_expired_phase_b()'::regprocedure,
         'gpt02_relock_audit.relock_reader_phase_a()'::regprocedure,
         'gpt02_relock_audit.relock_reader_phase_b()'::regprocedure))
 THEN RAISE EXCEPTION 'EXECUTOR_STAGE_POSTFLIGHT_EXCESS_PRIVILEGE'; END IF;
END $postflight$;
-- END EXACT REVIEWED STAGE BODY
-- OWNER_STAGE_TEST_BOUNDARY_AFTER_STAGE

GRANT gpt02_store_owner TO postgres WITH SET FALSE GRANTED BY postgres;
DO $owner_restored$
DECLARE pin record;
BEGIN
 IF session_user<>'postgres' OR current_user<>'postgres'
    OR pg_has_role('postgres','gpt02_store_owner','SET')
    OR EXISTS((SELECT * FROM pg_auth_members WHERE roleid='gpt02_store_owner'::regrole)
      EXCEPT SELECT * FROM pg_temp.gpt02_owner_stage_membership_baseline)
    OR EXISTS((SELECT * FROM pg_temp.gpt02_owner_stage_membership_baseline)
      EXCEPT SELECT * FROM pg_auth_members WHERE roleid='gpt02_store_owner'::regrole)
 THEN RAISE EXCEPTION 'OWNER_STAGE_MEMBERSHIPS_NOT_EXACTLY_RESTORED'; END IF;
 IF (SELECT count(*) FROM pg_temp.gpt02_executor_function_pins)<>5
 THEN RAISE EXCEPTION 'OWNER_STAGE_FIVE_FUNCTION_PINS_REQUIRED'; END IF;
 FOR pin IN SELECT * FROM pg_temp.gpt02_executor_function_pins
 LOOP
  IF NOT EXISTS(SELECT 1 FROM pg_proc p JOIN pg_language l ON l.oid=p.prolang
    WHERE p.oid=to_regprocedure(pin.signature)
      AND p.prokind='f' AND p.prosecdef AND p.provolatile='v' AND l.lanname='plpgsql'
      AND pg_get_userbyid(p.proowner)=pin.owner_name
      AND p.proconfig=ARRAY['search_path=pg_catalog, pg_temp']
      AND p.proacl=pin.acl_after::aclitem[]
      AND encode(sha256(convert_to(p.prosrc,'UTF8')),'hex')=pin.body_after)
  THEN RAISE EXCEPTION 'OWNER_STAGE_FINAL_FUNCTION_MISMATCH'; END IF;
 END LOOP;
 IF EXISTS(SELECT 1 FROM pg_temp.gpt02_executor_role_baseline b
   LEFT JOIN pg_authid r ON r.rolname=b.rolname WHERE r.oid IS NULL
     OR encode(sha256(convert_to(row_to_json(r)::text,'UTF8')),'hex')<>b.fingerprint)
    OR NOT EXISTS(SELECT 1 FROM pg_authid WHERE rolname='dev_gpt02_relock_executor'
      AND NOT rolcanlogin AND rolconnlimit=1 AND rolpassword IS NULL)
 THEN RAISE EXCEPTION 'OWNER_STAGE_INERT_ROLE_OR_VERIFIER_CHANGED'; END IF;
 PERFORM pg_stat_clear_snapshot();
 IF EXISTS(SELECT 1 FROM pg_stat_activity WHERE usename IN (
   'dev_gpt02_relock_executor','dev_gpt02_relock_catalog_auditor',
   'dev_gpt02_attestor_evidence','dev_gpt02_issuer_evidence','gpt02_issuer_evidence_reader'))
 THEN RAISE EXCEPTION 'OWNER_STAGE_FINAL_SESSION_DRIFT'; END IF;
END $owner_restored$;

-- Inside the valid transaction: earlier errors cannot emit a success receipt
-- even if a client mistakenly continues rather than stopping on the error.
SELECT json_build_object('stage','RESULT_VERIFIED','scope','MANUAL_OWNER_STAGE_INERT',
 'commitConfirmedByThisRow',false,
 'reviewedStageSha256','1337183386cd467a13a643d8f82906d828bfed40e08fedeb0edbdb907abb6034',
 'ownerSetBefore',false,'ownerSetAfter',false,'ownerMembershipRowsRestored',2,
 'functionsMatched',5,'executorCanLogin',false,'executorPasswordPresent',false,
 'authorizationGranted',false,'signingPermitted',false,'dispatchPermitted',false,
 'releaseDecision','NO_GO') AS owner_stage_result;
COMMIT;

