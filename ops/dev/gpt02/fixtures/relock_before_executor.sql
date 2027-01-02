-- Exact function definitions read from CST-DEV on 2026-12-03.
-- Disposable-test fixture only; contains no credentials or ledger data.
CREATE OR REPLACE FUNCTION gpt02_relock_audit.relock_expired_phase_a()
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE item record; role_row record; n integer:=0;
BEGIN
  IF session_user <> 'dev_gpt02_relock_catalog_auditor'
     OR current_user <> 'postgres'
  THEN RAISE EXCEPTION 'RELOCK_INDEPENDENT_CALLER_REQUIRED' USING ERRCODE='42501'; END IF;

  FOR item IN
    SELECT role_name,task_id,previous_valid_until
      FROM gpt02_relock_audit.writer_issuance_watchdog
    WHERE expires_at <= clock_timestamp() AND cleaned_at IS NULL
    ORDER BY role_name FOR UPDATE
  LOOP
    IF item.role_name::text NOT IN (
      'dev_gpt02_attestor_evidence',
      'dev_gpt02_issuer_evidence',
      'gpt02_issuer_evidence_reader'
    ) OR item.task_id <= 139
    THEN RAISE EXCEPTION 'RELOCK_TARGET_SCOPE_INVALID'; END IF;

    SELECT r.rolsuper,r.rolcreaterole,r.rolcreatedb,
           r.rolbypassrls,r.rolreplication,r.rolinherit
      INTO role_row FROM pg_roles r WHERE r.rolname=item.role_name;
    IF NOT FOUND OR role_row.rolsuper OR role_row.rolcreaterole
       OR role_row.rolcreatedb OR role_row.rolbypassrls
       OR role_row.rolreplication OR role_row.rolinherit
    THEN RAISE EXCEPTION 'RELOCK_TARGET_PRIVILEGE_DRIFT'; END IF;

    IF NOT EXISTS (
      SELECT 1 FROM pg_auth_members m
      WHERE m.roleid=(SELECT oid FROM pg_roles WHERE rolname=item.role_name)
        AND m.member='postgres'::regrole AND m.admin_option
    ) THEN RAISE EXCEPTION 'RELOCK_TARGET_ADMIN_OPTION_MISSING'; END IF;

    -- NULL in rolvaliduntil means no expiry; restore that semantic as
    -- VALID UNTIL 'infinity' rather than leaving the just-expired window TTL.
    EXECUTE format(
      'ALTER ROLE %I NOLOGIN CONNECTION LIMIT 0 PASSWORD NULL VALID UNTIL %L',
      item.role_name,COALESCE(item.previous_valid_until,'infinity'::timestamptz)
    );
    n:=n+1;
  END LOOP;
  RETURN n;
END $function$;
ALTER FUNCTION gpt02_relock_audit.relock_expired_phase_a() OWNER TO postgres;

CREATE OR REPLACE FUNCTION gpt02_relock_audit.relock_expired_phase_b()
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE item record; pid_row record; locked boolean; n integer:=0;
BEGIN
  IF session_user <> 'dev_gpt02_relock_catalog_auditor'
     OR current_user <> 'postgres'
  THEN RAISE EXCEPTION 'RELOCK_INDEPENDENT_CALLER_REQUIRED' USING ERRCODE='42501'; END IF;

  FOR item IN
    SELECT role_name FROM gpt02_relock_audit.writer_issuance_watchdog
    WHERE expires_at <= clock_timestamp() AND cleaned_at IS NULL
    ORDER BY role_name FOR UPDATE
  LOOP
    IF item.role_name::text NOT IN (
      'dev_gpt02_attestor_evidence',
      'dev_gpt02_issuer_evidence',
      'gpt02_issuer_evidence_reader'
    ) THEN RAISE EXCEPTION 'RELOCK_TARGET_SCOPE_INVALID'; END IF;

    SELECT NOT r.rolcanlogin AND r.rolconnlimit=0 AND
           a.rolpassword IS NULL
      INTO locked FROM pg_roles r
      JOIN pg_authid a ON a.oid=r.oid
      WHERE r.rolname=item.role_name;
    IF locked IS NOT TRUE
    THEN RAISE EXCEPTION 'RELOCK_PHASE_A_NOT_COMMITTED'; END IF;

    FOR pid_row IN
      SELECT pid FROM pg_stat_activity
      WHERE usename=item.role_name AND pid<>pg_backend_pid()
    LOOP
      IF pg_terminate_backend(pid_row.pid,3000) IS NOT TRUE
      THEN RAISE EXCEPTION 'RELOCK_SESSION_TERMINATION_UNCONFIRMED'; END IF;
    END LOOP;
    -- The stats collector can retain this transaction's earlier snapshot.
    -- Clear it after the bounded termination call before verifying no session
    -- remains, otherwise a dead backend can be falsely reported as alive.
    PERFORM pg_stat_clear_snapshot();
    IF EXISTS (SELECT 1 FROM pg_stat_activity WHERE usename=item.role_name)
    THEN RAISE EXCEPTION 'RELOCK_TARGET_SESSION_SURVIVED'; END IF;

    UPDATE gpt02_relock_audit.writer_issuance_watchdog
       SET cleaned_at=clock_timestamp()
       WHERE role_name=item.role_name AND cleaned_at IS NULL;
    n:=n+1;
  END LOOP;
  RETURN n;
END $function$;
ALTER FUNCTION gpt02_relock_audit.relock_expired_phase_b() OWNER TO postgres;

CREATE OR REPLACE FUNCTION gpt02_relock_audit.relock_reader_phase_a()
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE item record; role_rec record; n integer:=0;
BEGIN
 IF session_user <> 'dev_gpt02_relock_catalog_auditor'
 OR current_user <> 'postgres' THEN
  RAISE EXCEPTION 'SCOPED_RELOCK_INDEPENDENT_AUDITOR_REQUIRED'
  USING ERRCODE='42501'; END IF;
 FOR item IN
 SELECT role_name,task_id FROM gpt02_relock_audit.reader_issuance_watchdog
 WHERE expires_at <= clock_timestamp() AND cleaned_at IS NULL
 ORDER BY role_name FOR UPDATE
 LOOP
   IF item.role_name::text !~ '^dev_gpt02_task_[1-9][0-9]*_[0-9a-f]{12}$'
      OR pg_catalog.split_part(item.role_name::text,'_',4)::bigint <> item.task_id
   THEN RAISE EXCEPTION 'SCOPED_RELOCK_ROLE_TASK_MISMATCH'; END IF;
   SELECT rolsuper,rolcreaterole,rolcreatedb,rolreplication,rolbypassrls,
          rolinherit INTO role_rec
   FROM pg_roles WHERE rolname=item.role_name;
   IF NOT FOUND OR role_rec.rolsuper OR role_rec.rolcreaterole
      OR role_rec.rolcreatedb OR role_rec.rolreplication
      OR role_rec.rolbypassrls OR role_rec.rolinherit
   THEN RAISE EXCEPTION 'SCOPED_RELOCK_ROLE_PRIVILEGE_DRIFT'; END IF;
   IF (SELECT count(*) FROM pg_auth_members m
       WHERE m.roleid=item.role_name::regrole) <> 1
      OR NOT EXISTS(SELECT 1 FROM pg_auth_members m
       WHERE m.roleid=item.role_name::regrole
         AND m.member='postgres'::regrole AND m.admin_option
         AND NOT m.set_option AND NOT m.inherit_option)
      OR EXISTS(SELECT 1 FROM pg_auth_members m
       WHERE m.member=item.role_name::regrole)
   THEN RAISE EXCEPTION 'SCOPED_RELOCK_ROLE_MEMBERSHIP_DRIFT'
     USING ERRCODE='42501'; END IF;
   EXECUTE pg_catalog.format(
     'ALTER ROLE %I NOLOGIN CONNECTION LIMIT 0 PASSWORD NULL',item.role_name);
   n:=n+1;
 END LOOP;
 RETURN n;
END $function$;
ALTER FUNCTION gpt02_relock_audit.relock_reader_phase_a() OWNER TO postgres;

CREATE OR REPLACE FUNCTION gpt02_relock_audit.relock_reader_phase_b()
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE item record; pid_row record; locked boolean; n integer:=0;
BEGIN
 IF session_user <> 'dev_gpt02_relock_catalog_auditor'
 OR current_user <> 'postgres' THEN
  RAISE EXCEPTION 'SCOPED_RELOCK_INDEPENDENT_AUDITOR_REQUIRED'
  USING ERRCODE='42501'; END IF;
 FOR item IN
 SELECT role_name,task_id FROM gpt02_relock_audit.reader_issuance_watchdog
 WHERE expires_at <= clock_timestamp() AND cleaned_at IS NULL
 ORDER BY role_name FOR UPDATE
 LOOP
   IF item.role_name::text !~ '^dev_gpt02_task_[1-9][0-9]*_[0-9a-f]{12}$'
      OR pg_catalog.split_part(item.role_name::text,'_',4)::bigint <> item.task_id
   THEN RAISE EXCEPTION 'SCOPED_RELOCK_ROLE_TASK_MISMATCH'; END IF;
   SELECT NOT r.rolcanlogin AND r.rolconnlimit=0
     AND a.rolpassword IS NULL
   INTO locked FROM pg_roles r JOIN pg_authid a ON a.oid=r.oid
   WHERE r.rolname=item.role_name;
   IF locked IS NOT TRUE THEN RAISE EXCEPTION
     'SCOPED_RELOCK_PHASE_A_NOT_COMMITTED'; END IF;
   IF (SELECT count(*) FROM pg_auth_members m
       WHERE m.roleid=item.role_name::regrole) <> 1
      OR NOT EXISTS(SELECT 1 FROM pg_auth_members m
       WHERE m.roleid=item.role_name::regrole
        AND m.member='postgres'::regrole AND m.admin_option
        AND NOT m.inherit_option AND NOT m.set_option)
      OR EXISTS(SELECT 1 FROM pg_auth_members m
       WHERE m.member=item.role_name::regrole)
   THEN RAISE EXCEPTION 'SCOPED_RELOCK_ROLE_MEMBERSHIP_DRIFT'
     USING ERRCODE='42501'; END IF;
   FOR pid_row IN SELECT pid FROM pg_stat_activity
     WHERE usename=item.role_name AND pid<>pg_backend_pid()
   LOOP
     IF pg_terminate_backend(pid_row.pid,3000) IS NOT TRUE
     THEN RAISE EXCEPTION 'SCOPED_RELOCK_SESSION_TERMINATION_UNCONFIRMED';
     END IF;
   END LOOP;
   PERFORM pg_stat_clear_snapshot();
   IF EXISTS(SELECT 1 FROM pg_stat_activity WHERE usename=item.role_name)
   THEN RAISE EXCEPTION 'SCOPED_RELOCK_SESSION_SURVIVED'; END IF;
   -- Existing owner-held helper rejects other native callers and must
   -- revoke all seven base-table and column SELECT privileges.
   PERFORM gpt02_private.revoke_expired_scoped_reader_grants(item.role_name);
   IF pg_catalog.has_schema_privilege(item.role_name,'gpt02_private','USAGE')
    OR EXISTS(SELECT 1 FROM pg_class c JOIN pg_namespace n
       ON n.oid=c.relnamespace WHERE n.nspname='gpt02_private'
       AND c.relname IN ('approvals','operator_links','receipts',
         'core_identity_receipts','post_consumption_fences',
         'issuer_evidences','issuer_lease_consumptions')
       AND (has_table_privilege(item.role_name,c.oid,'SELECT')
         OR has_any_column_privilege(item.role_name,c.oid,'SELECT')))
    OR EXISTS(SELECT 1 FROM pg_stat_activity WHERE usename=item.role_name)
   THEN RAISE EXCEPTION 'SCOPED_RELOCK_GRANTS_OR_SESSION_REMAIN'; END IF;
   UPDATE gpt02_relock_audit.reader_issuance_watchdog
     SET cleaned_at=clock_timestamp()
   WHERE role_name=item.role_name AND cleaned_at IS NULL;
   n:=n+1;
 END LOOP;
 RETURN n;
END $function$;
ALTER FUNCTION gpt02_relock_audit.relock_reader_phase_b() OWNER TO postgres;

CREATE OR REPLACE FUNCTION gpt02_private.revoke_expired_scoped_reader_grants(p_role name)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE col record;
BEGIN
 -- Match native relock Phase A/B custody: no caller may impersonate the
 -- store owner or inject a role outside this signed one-task namespace.
 IF session_user <> 'dev_gpt02_relock_catalog_auditor'
 OR current_user <> 'gpt02_store_owner'
 THEN RAISE EXCEPTION 'RELOCK_OWNER_HELPER_CALLER_DENIED'
   USING ERRCODE='42501'; END IF;
 IF p_role::text !~ '^dev_gpt02_task_[1-9][0-9]*_[0-9a-f]{12}$'
 THEN RAISE EXCEPTION 'RELOCK_SCOPE_INVALID' USING ERRCODE='22023'; END IF;
 IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname=p_role)
 THEN RAISE EXCEPTION 'RELOCK_SCOPE_ROLE_MISSING' USING ERRCODE='22023'; END IF;
 -- CREATEROLE's expected postgres ADMIN membership permits Phase A's ALTER
 -- but may not be a SET/INHERIT path. Any other membership is a denial.
 IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members m
    WHERE m.roleid=p_role::regrole AND m.member='postgres'::regrole
      AND m.admin_option AND NOT m.set_option AND NOT m.inherit_option)
 OR EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members m
    WHERE m.member=p_role::regrole
      OR (m.roleid=p_role::regrole AND
          (m.member<>'postgres'::regrole
           OR NOT m.admin_option OR m.set_option OR m.inherit_option)))
 THEN RAISE EXCEPTION 'RELOCK_SCOPE_MEMBERSHIP_NOT_ISOLATED'
   USING ERRCODE='42501'; END IF;
 -- All seven existing owner-held private relations. Five are the canonical
 -- lineage readback, two are issuer-only evidence/fence ledgers.
 IF (SELECT count(*) FROM pg_catalog.pg_class c
     JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
     WHERE n.nspname='gpt02_private'
       AND c.relname IN ('approvals','operator_links','receipts',
         'core_identity_receipts','post_consumption_fences',
         'issuer_evidences','issuer_lease_consumptions')
       AND c.relkind='r' AND c.relowner='gpt02_store_owner'::regrole
       AND c.relrowsecurity AND c.relforcerowsecurity) <> 7
 THEN RAISE EXCEPTION 'RELOCK_PRIVATE_OWNER_OR_RLS_DRIFT'
   USING ERRCODE='42501'; END IF;
 EXECUTE pg_catalog.format('REVOKE SELECT ON TABLE
   gpt02_private.approvals,gpt02_private.operator_links,
   gpt02_private.receipts,gpt02_private.core_identity_receipts,
   gpt02_private.post_consumption_fences,gpt02_private.issuer_evidences,
   gpt02_private.issuer_lease_consumptions FROM %I',p_role);
 -- Table-level REVOKE alone leaves column ACLs in PostgreSQL. Revoke every
 -- explicit scoped SELECT column grant (never another role's grant).
 FOR col IN SELECT c.relname,a.attname FROM pg_catalog.pg_class c
   JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
   JOIN pg_catalog.pg_attribute a ON a.attrelid=c.oid
   WHERE n.nspname='gpt02_private'
     AND c.relname IN ('approvals','operator_links','receipts',
       'core_identity_receipts','post_consumption_fences',
       'issuer_evidences','issuer_lease_consumptions')
     AND a.attnum>0 AND NOT a.attisdropped AND a.attacl IS NOT NULL
     AND EXISTS (SELECT 1 FROM pg_catalog.aclexplode(a.attacl) acl
       WHERE acl.grantee=p_role::regrole AND acl.privilege_type='SELECT')
 LOOP
   EXECUTE pg_catalog.format(
     'REVOKE SELECT (%I) ON TABLE gpt02_private.%I FROM %I',
     col.attname,col.relname,p_role
   );
 END LOOP;
 EXECUTE pg_catalog.format('REVOKE USAGE ON SCHEMA gpt02_private FROM %I',p_role);
 IF pg_catalog.has_schema_privilege(p_role,'gpt02_private','USAGE')
 OR EXISTS (SELECT 1 FROM pg_catalog.pg_class c
     JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
     WHERE n.nspname='gpt02_private'
     AND c.relname IN ('approvals','operator_links','receipts',
       'core_identity_receipts','post_consumption_fences',
       'issuer_evidences','issuer_lease_consumptions')
     AND (pg_catalog.has_table_privilege(p_role,c.oid,'SELECT')
        OR pg_catalog.has_any_column_privilege(p_role,c.oid,'SELECT')))
 THEN RAISE EXCEPTION 'RELOCK_SCOPE_EFFECTIVE_ACL_REMAINS'
   USING ERRCODE='42501'; END IF;
END $function$;
ALTER FUNCTION gpt02_private.revoke_expired_scoped_reader_grants(p_role name) OWNER TO gpt02_store_owner;

