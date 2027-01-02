-- CST-DEV source candidate. Apply only via separately authorized migration.
-- No live grant, credential, signer, workflow enablement or runtime login.
BEGIN;
DO $guard$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n
      ON n.oid=c.relnamespace WHERE n.nspname='ai_platform' AND c.relname='ai_audit_logs'
      AND c.relrowsecurity) THEN
    RAISE EXCEPTION 'CST_GEMINI_CANONICAL_AUDIT_RLS_REQUIRED';
  END IF;
END $guard$;
CREATE ROLE cst_dev_gemini_custody_writer NOLOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
CREATE ROLE cst_dev_gemini_custody_reader NOLOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
CREATE ROLE cst_dev_gemini_custody_audit NOLOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
CREATE TABLE ai_platform.gemini_reviewer_custody_reservations (
  reservation_id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  namespace text NOT NULL DEFAULT 'cst-dev-gemini-reviewer-custody'
    CHECK (namespace='cst-dev-gemini-reviewer-custody'),
  run_id text NOT NULL UNIQUE CHECK (run_id ~ '^[1-9][0-9]{0,19}$'),
  nonce text NOT NULL UNIQUE CHECK (nonce ~ '^[0-9a-f]{32}$'),
  grant_digest text NOT NULL CHECK (grant_digest ~ '^[0-9a-f]{64}$'),
  issued_at bigint NOT NULL CHECK (issued_at>0),
  expires_at bigint NOT NULL,
  committed_at bigint NOT NULL,
  CHECK (issued_at<=committed_at AND committed_at<expires_at AND expires_at-issued_at BETWEEN 1 AND 300)
);
ALTER TABLE ai_platform.gemini_reviewer_custody_reservations ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_platform.gemini_reviewer_custody_reservations FORCE ROW LEVEL SECURITY;
REVOKE ALL ON ai_platform.gemini_reviewer_custody_reservations FROM PUBLIC;
GRANT USAGE ON SCHEMA ai_platform TO cst_dev_gemini_custody_writer,cst_dev_gemini_custody_reader,cst_dev_gemini_custody_audit;
CREATE POLICY gemini_custody_insert ON ai_platform.gemini_reviewer_custody_reservations
 FOR INSERT TO cst_dev_gemini_custody_writer WITH CHECK (namespace='cst-dev-gemini-reviewer-custody');
CREATE POLICY gemini_custody_read ON ai_platform.gemini_reviewer_custody_reservations
 FOR SELECT TO cst_dev_gemini_custody_writer,cst_dev_gemini_custody_reader USING (namespace='cst-dev-gemini-reviewer-custody');
GRANT INSERT(run_id,nonce,grant_digest,issued_at,expires_at),SELECT
 ON ai_platform.gemini_reviewer_custody_reservations TO cst_dev_gemini_custody_writer;
GRANT SELECT ON ai_platform.gemini_reviewer_custody_reservations TO cst_dev_gemini_custody_reader;
CREATE FUNCTION ai_platform.gemini_custody_stamp() RETURNS trigger
 LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $$
BEGIN
 IF TG_OP<>'INSERT' THEN RAISE EXCEPTION 'CST_GEMINI_PERMANENT_TOMBSTONE'; END IF;
 NEW.committed_at:=floor(extract(epoch FROM clock_timestamp()))::bigint;
 IF NEW.issued_at>NEW.committed_at OR NEW.expires_at<=NEW.committed_at THEN
   RAISE EXCEPTION 'CST_GEMINI_GRANT_NOT_FRESH';
 END IF;
 RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION ai_platform.gemini_custody_stamp() FROM PUBLIC;
CREATE TRIGGER gemini_custody_stamp BEFORE INSERT OR UPDATE OR DELETE
 ON ai_platform.gemini_reviewer_custody_reservations FOR EACH ROW
 EXECUTE FUNCTION ai_platform.gemini_custody_stamp();
CREATE TRIGGER gemini_custody_no_truncate BEFORE TRUNCATE
 ON ai_platform.gemini_reviewer_custody_reservations FOR EACH STATEMENT
 EXECUTE FUNCTION ai_platform.gemini_custody_stamp();
-- Dedicated no-login function owner can only insert its own narrow audit events.
GRANT INSERT(module,action,resource_id,resource_type,actor_type,actor_id,status,details)
 ON ai_platform.ai_audit_logs TO cst_dev_gemini_custody_audit;
DO $seq$
DECLARE s text;
BEGIN
 s:=pg_catalog.pg_get_serial_sequence('ai_platform.ai_audit_logs','id');
 IF s IS NULL THEN RAISE EXCEPTION 'CST_GEMINI_AUDIT_SEQUENCE_REQUIRED'; END IF;
 EXECUTE format('GRANT USAGE ON SEQUENCE %s TO cst_dev_gemini_custody_audit',s::regclass);
END $seq$;
CREATE POLICY gemini_custody_audit_insert ON ai_platform.ai_audit_logs
 FOR INSERT TO cst_dev_gemini_custody_audit WITH CHECK (
  module='cst_dev_gemini_reviewer_custody' AND action='reserve'
  AND resource_type='gemini_reviewer_custody_reservation' AND status='success'
  AND actor_type='system' AND actor_id='cst-dev-gemini-custody-ledger'
  AND details->>'namespace'='cst-dev-gemini-reviewer-custody');
CREATE FUNCTION ai_platform.gemini_custody_audit() RETURNS trigger
 LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
 INSERT INTO ai_platform.ai_audit_logs(module,action,resource_id,resource_type,actor_type,actor_id,status,details)
 VALUES('cst_dev_gemini_reviewer_custody','reserve',NEW.reservation_id::text,
 'gemini_reviewer_custody_reservation','system','cst-dev-gemini-custody-ledger','success',
 jsonb_build_object('namespace',NEW.namespace,'runId',NEW.run_id,'grantDigest',NEW.grant_digest,
 'committedAt',NEW.committed_at,'expiresAt',NEW.expires_at));
 RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION ai_platform.gemini_custody_audit() FROM PUBLIC;
CREATE TRIGGER gemini_custody_audit AFTER INSERT ON ai_platform.gemini_reviewer_custody_reservations
 FOR EACH ROW EXECUTE FUNCTION ai_platform.gemini_custody_audit();
-- PostgreSQL 17 non-superuser ownership transfer: transaction-scoped only.
GRANT cst_dev_gemini_custody_audit TO CURRENT_USER WITH SET TRUE, INHERIT FALSE GRANTED BY CURRENT_USER;
GRANT CREATE ON SCHEMA ai_platform TO cst_dev_gemini_custody_audit;
ALTER FUNCTION ai_platform.gemini_custody_audit() OWNER TO cst_dev_gemini_custody_audit;
REVOKE CREATE ON SCHEMA ai_platform FROM cst_dev_gemini_custody_audit;
REVOKE cst_dev_gemini_custody_audit FROM CURRENT_USER GRANTED BY CURRENT_USER;
DO $priv$
DECLARE r text;
BEGIN
 FOREACH r IN ARRAY ARRAY['cst_dev_gemini_custody_writer','cst_dev_gemini_custody_reader','cst_dev_gemini_custody_audit'] LOOP
  IF pg_catalog.has_schema_privilege(r,'ai_platform','CREATE')
    OR pg_catalog.has_table_privilege(r,'ai_platform.gemini_reviewer_custody_reservations','UPDATE,DELETE,TRUNCATE')
    OR pg_catalog.has_table_privilege(r,'ai_platform.ai_audit_logs','UPDATE,DELETE,TRUNCATE,SELECT')
    OR pg_catalog.has_any_column_privilege(r,'ai_platform.ai_audit_logs','SELECT,UPDATE') THEN
   RAISE EXCEPTION 'CST_GEMINI_UNEXPECTED_INHERITED_PRIVILEGE';
  END IF;
 END LOOP;
 IF pg_catalog.has_any_column_privilege('cst_dev_gemini_custody_reader','ai_platform.gemini_reviewer_custody_reservations','INSERT')
 OR pg_catalog.has_any_column_privilege('cst_dev_gemini_custody_writer','ai_platform.ai_audit_logs','INSERT')
 OR pg_catalog.has_any_column_privilege('cst_dev_gemini_custody_reader','ai_platform.ai_audit_logs','INSERT') THEN
   RAISE EXCEPTION 'CST_GEMINI_WRONG_ROLE_PRIVILEGE';
 END IF;
END $priv$;
-- All migration-only runtime privileges must be gone before COMMIT.
DO $custody_owner_guard$
BEGIN
 IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_auth_members m JOIN pg_catalog.pg_roles r ON r.oid=m.roleid
    WHERE r.rolname IN ('cst_dev_gemini_custody_writer','cst_dev_gemini_custody_reader','cst_dev_gemini_custody_audit')
      AND (m.set_option OR m.inherit_option OR (
       r.rolname='cst_dev_gemini_custody_audit'
       AND m.member=(SELECT oid FROM pg_catalog.pg_roles WHERE rolname=current_user)
       AND m.grantor=m.member
      ))
 ) THEN RAISE EXCEPTION 'CST_GEMINI_LINGERING_ROLE_MEMBERSHIP'; END IF;
 IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_roles r ON r.oid=p.proowner
    WHERE p.oid='ai_platform.gemini_custody_audit()'::regprocedure
      AND r.rolname='cst_dev_gemini_custody_audit' AND p.prosecdef
 ) OR EXISTS (
    SELECT 1 FROM pg_catalog.pg_proc p
    CROSS JOIN LATERAL pg_catalog.aclexplode(coalesce(p.proacl,pg_catalog.acldefault('f',p.proowner))) a
    WHERE p.oid='ai_platform.gemini_custody_audit()'::regprocedure AND a.grantee=0 AND a.privilege_type='EXECUTE'
 ) THEN RAISE EXCEPTION 'CST_GEMINI_AUDIT_FUNCTION_OWNERSHIP_OR_PUBLIC_ACL'; END IF;
END $custody_owner_guard$;
COMMIT;
