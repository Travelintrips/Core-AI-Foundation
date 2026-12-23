-- REVIEW ONLY; never execute on active database without separate owner and reviewer approval.
-- Derived, changed source from PR 2046 a4b8cc1a7a81ee8049f21ec2647a6683e9632063.
-- Managed-role/concurrency correction candidate: only temporary SET membership for ownership; final creator ADMIN-only grants are unavoidable. No live activation.
BEGIN;
DO $$ BEGIN
 IF NOT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname='ai_platform')
 OR current_user<>session_user OR current_setting('createrole_self_grant')<>''
 OR NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname=current_user AND rolcreaterole AND NOT rolsuper)
 OR EXISTS (SELECT 1 FROM pg_roles WHERE rolname IN ('ccr_dev_runtime','ccr_dev_lifecycle','ccr_runtime_exec_candidate','ccr_lifecycle_exec_candidate','ccr_dev_capture_broker','ccr_dev_lifecycle_broker'))
 OR EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='ai_platform' AND c.relname IN ('ccr_capture_grants','ccr_conversation_records','ccr_grant_approval_scope_once'))
 OR EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='ai_platform' AND p.proname IN ('ccr_capture_candidate','ccr_read_candidate','ccr_claim_candidate','ccr_issue_grant_candidate','ccr_lifecycle_candidate','ccr_lifecycle_readback_candidate','ccr_subject_candidate'))
 THEN RAISE EXCEPTION 'CCR staging prerequisite/collision: HOLD'; END IF;
END $$;
CREATE ROLE ccr_dev_runtime NOLOGIN NOINHERIT NOSUPERUSER NOBYPASSRLS NOCREATEROLE NOCREATEDB NOREPLICATION;
CREATE ROLE ccr_dev_lifecycle NOLOGIN NOINHERIT NOSUPERUSER NOBYPASSRLS NOCREATEROLE NOCREATEDB NOREPLICATION;
GRANT USAGE ON SCHEMA ai_platform TO ccr_dev_runtime,ccr_dev_lifecycle;

-- No access to managed auth schema. Only the dedicated verified broker may establish these
-- scoped verified request claims; a constructed GUC is NOT authentication. No caller login or broker grant here.
-- READ COMMITTED only, each operation and readback is a fresh transaction in the private backend.
CREATE FUNCTION ai_platform.ccr_subject_candidate() RETURNS uuid
LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path='' AS $$
DECLARE c jsonb; t numeric;
BEGIN
 c:=nullif(current_setting('request.jwt.claims',true),'')::jsonb;
 t:=extract(epoch from clock_timestamp());
 IF current_setting('transaction_isolation') IS DISTINCT FROM 'read committed'
 OR NOT coalesce((session_user='ccr_dev_capture_broker' AND current_setting('role',true)='ccr_dev_runtime')
 OR (session_user='ccr_dev_lifecycle_broker' AND current_setting('role',true)='ccr_dev_lifecycle'),false)
 OR c->>'role' IS DISTINCT FROM current_setting('role',true)
 OR c->>'env' IS DISTINCT FROM 'CST-DEV' OR c->>'purpose' IS DISTINCT FROM 'CCR_SCOPED_V1'
 OR jsonb_typeof(c->'iat') IS DISTINCT FROM 'number' OR jsonb_typeof(c->'exp') IS DISTINCT FROM 'number'
 OR (c->>'iat')::numeric>t OR (c->>'exp')::numeric<=t
 OR (c->>'exp')::numeric-(c->>'iat')::numeric>60
 OR jsonb_typeof(c->'sub') IS DISTINCT FROM 'string'
 OR (c->>'sub') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
 THEN RETURN NULL; END IF;
 RETURN (c->>'sub')::uuid;
EXCEPTION WHEN OTHERS THEN RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION ai_platform.ccr_subject_candidate() FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION ai_platform.ccr_subject_candidate() TO ccr_dev_runtime,ccr_dev_lifecycle;

-- Source: 20261222141403_ccr_isolated_storage_candidate.sql
-- SOURCE-ONLY CANDIDATE. Never apply to active CST-DEV/PROD without separate approval.
-- Prerequisites: dedicated verified backend DB broker identities (not yet authorized or provisioned), restricted subject helper, schema USAGE.
-- Original fixture section; wrapper provisions restricted roles only, no exposure or credentials.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='ccr_dev_runtime' AND NOT rolsuper AND NOT rolbypassrls AND NOT rolcanlogin AND NOT rolinherit AND NOT rolcreaterole AND NOT rolcreatedb AND NOT rolreplication)
    OR EXISTS (SELECT 1 FROM pg_auth_members m JOIN pg_roles r ON r.oid=m.member WHERE r.rolname='ccr_dev_runtime')
    OR NOT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname='ai_platform') THEN
    RAISE EXCEPTION 'CCR prerequisites absent; hold migration';
  END IF;
END $$;
CREATE TABLE ai_platform.ccr_capture_grants (
  consent_id text PRIMARY KEY CHECK (consent_id ~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$'),
  owner_auth_id uuid NOT NULL,
  owner_id text NOT NULL CHECK (length(owner_id) BETWEEN 1 AND 80),
  company_id text NOT NULL CHECK (length(company_id) BETWEEN 1 AND 80),
  project_id text NOT NULL CHECK (length(project_id) BETWEEN 1 AND 80),
  topic text NOT NULL CHECK (topic IN ('GENERAL','AI_TASK','AI_CORE','SPORT_CENTER','BIZPORTAL','TENANT')),
  policy_version text NOT NULL CHECK (length(policy_version) BETWEEN 1 AND 80),
  record_allowed boolean NOT NULL DEFAULT false,
  read_allowed boolean NOT NULL DEFAULT false,
  project_opt_in boolean NOT NULL DEFAULT false,
  approval_ref text NOT NULL CHECK (length(approval_ref) BETWEEN 1 AND 120),
  granted_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL CHECK (expires_at > granted_at),
  revoked_at timestamptz CHECK (revoked_at IS NULL OR revoked_at >= granted_at),
  UNIQUE(consent_id, owner_auth_id, owner_id, company_id, project_id, topic, policy_version)
);
CREATE TABLE ai_platform.ccr_conversation_records (
  record_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id uuid NOT NULL,
  event_issued_at timestamptz NOT NULL,
  owner_auth_id uuid NOT NULL,
  owner_id text NOT NULL,
  company_id text NOT NULL,
  project_id text NOT NULL,
  topic text NOT NULL CHECK (topic IN ('GENERAL','AI_TASK','AI_CORE','SPORT_CENTER','BIZPORTAL','TENANT')),
  task_id text CHECK (task_id IS NULL OR length(task_id) BETWEEN 1 AND 80),
  intent text NOT NULL CHECK (intent IN ('Q&A','DISKUSI','KEPUTUSAN','STATUS')),
  summary text,
  review_digest text,
  policy_version text NOT NULL,
  consent_id text NOT NULL,
  created_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL CHECK (expires_at > created_at AND expires_at <= created_at + interval '720 hours'),
  deleted_at timestamptz,
  event_key text NOT NULL CHECK (event_key ~ '^[a-f0-9]{64}$'),
  fingerprint text,
  CHECK (topic <> 'GENERAL' OR task_id IS NULL),
  CHECK (event_issued_at <= created_at AND created_at <= event_issued_at + interval '24 hours'),
  CHECK ((deleted_at IS NULL AND summary IS NOT NULL AND length(summary) BETWEEN 1 AND 500
      AND summary !~ '[[:cntrl:]]' AND review_digest IS NOT NULL AND review_digest ~ '^[a-f0-9]{64}$'
      AND fingerprint IS NOT NULL AND fingerprint ~ '^[a-f0-9]{64}$')
    OR (deleted_at IS NOT NULL AND summary IS NULL AND review_digest IS NULL AND fingerprint IS NULL)),
  UNIQUE(owner_auth_id, owner_id, company_id, project_id, event_id),
  FOREIGN KEY(consent_id, owner_auth_id, owner_id, company_id, project_id, topic, policy_version)
    REFERENCES ai_platform.ccr_capture_grants(consent_id, owner_auth_id, owner_id, company_id, project_id, topic, policy_version)
);
CREATE INDEX ccr_grants_scope_idx ON ai_platform.ccr_capture_grants(owner_auth_id,company_id,project_id);
CREATE INDEX ccr_records_expiry_idx ON ai_platform.ccr_conversation_records(expires_at);
CREATE INDEX ccr_records_consent_idx ON ai_platform.ccr_conversation_records(consent_id);
ALTER TABLE ai_platform.ccr_capture_grants ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_platform.ccr_capture_grants FORCE ROW LEVEL SECURITY;
ALTER TABLE ai_platform.ccr_conversation_records ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_platform.ccr_conversation_records FORCE ROW LEVEL SECURITY;
REVOKE ALL ON ai_platform.ccr_capture_grants, ai_platform.ccr_conversation_records FROM PUBLIC, anon, authenticated, service_role;
-- Only a separately provisioned, trusted server role may use these objects.
GRANT SELECT ON ai_platform.ccr_capture_grants TO ccr_dev_runtime;
GRANT SELECT, INSERT ON ai_platform.ccr_conversation_records TO ccr_dev_runtime;
CREATE POLICY ccr_grant_read ON ai_platform.ccr_capture_grants FOR SELECT TO ccr_dev_runtime
  USING (owner_auth_id = (SELECT ai_platform.ccr_subject_candidate()) AND revoked_at IS NULL AND granted_at <= statement_timestamp() AND expires_at > statement_timestamp());
CREATE POLICY ccr_record_read ON ai_platform.ccr_conversation_records FOR SELECT TO ccr_dev_runtime
  USING (owner_auth_id = (SELECT ai_platform.ccr_subject_candidate()) AND deleted_at IS NULL AND expires_at > statement_timestamp()
    AND EXISTS (SELECT 1 FROM ai_platform.ccr_capture_grants g WHERE g.consent_id=ccr_conversation_records.consent_id
      AND g.owner_auth_id=ccr_conversation_records.owner_auth_id AND g.owner_id=ccr_conversation_records.owner_id
      AND g.company_id=ccr_conversation_records.company_id AND g.project_id=ccr_conversation_records.project_id
      AND g.topic=ccr_conversation_records.topic AND g.policy_version=ccr_conversation_records.policy_version AND g.read_allowed));
CREATE POLICY ccr_record_insert ON ai_platform.ccr_conversation_records FOR INSERT TO ccr_dev_runtime
  WITH CHECK (owner_auth_id = (SELECT ai_platform.ccr_subject_candidate()) AND deleted_at IS NULL AND created_at <= clock_timestamp()
    AND expires_at > statement_timestamp() AND event_issued_at >= statement_timestamp()-interval '24 hours'
    AND EXISTS (SELECT 1 FROM ai_platform.ccr_capture_grants g WHERE g.consent_id=ccr_conversation_records.consent_id
      AND g.owner_auth_id=ccr_conversation_records.owner_auth_id AND g.owner_id=ccr_conversation_records.owner_id
      AND g.company_id=ccr_conversation_records.company_id AND g.project_id=ccr_conversation_records.project_id
      AND g.topic=ccr_conversation_records.topic AND g.policy_version=ccr_conversation_records.policy_version
      AND g.record_allowed AND g.read_allowed AND ccr_conversation_records.expires_at <= g.expires_at
      AND (g.topic='GENERAL' OR g.project_opt_in)));
-- SECURITY INVOKER, no privileged bridge. Source provenance and reviewed content MUST
-- be verified by the trusted server adapter; this SQL is not a content safety detector.
-- Grant mutation/purge authority is not provisioned here. Its future reviewed transaction
-- must acquire the same advisory lock before changing a grant or its records.
CREATE FUNCTION ai_platform.ccr_capture_candidate(p_record jsonb, p_event_issued_at timestamptz,
  p_explicit_general boolean, p_review_digest text, p_valid_until timestamptz)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $$
DECLARE
  g ai_platform.ccr_capture_grants%ROWTYPE;
  r ai_platform.ccr_conversation_records%ROWTYPE;
  t timestamptz;
  created boolean := false;
  expected_expiry timestamptz;
BEGIN
  IF current_user <> 'ccr_dev_runtime' OR ai_platform.ccr_subject_candidate() IS NULL OR p_record IS NULL OR p_record->>'consentId' IS NULL OR p_record->>'expiresAt' IS NULL THEN
    RETURN jsonb_build_object('status','denied');
  END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_record->>'consentId', 0));
  t := clock_timestamp();
  IF p_valid_until IS NULL OR p_valid_until <= t OR p_valid_until > t + interval '60 seconds'
    OR p_event_issued_at IS NULL OR p_event_issued_at > t OR p_event_issued_at < t-interval '24 hours'
  THEN RETURN jsonb_build_object('status','denied'); END IF;
  SELECT * INTO g FROM ai_platform.ccr_capture_grants WHERE consent_id=p_record->>'consentId'
    AND owner_auth_id=ai_platform.ccr_subject_candidate() AND owner_id=p_record->>'ownerId' AND company_id=p_record->>'companyId'
    AND project_id=p_record->>'projectId' AND topic=p_record->>'topic' AND policy_version=p_record->>'policyVersion'
    AND record_allowed AND read_allowed AND revoked_at IS NULL AND granted_at <= t AND expires_at > t
    AND (CASE WHEN topic='GENERAL' THEN p_explicit_general IS TRUE AND p_record->>'taskId' IS NULL ELSE project_opt_in END);
  IF NOT FOUND THEN RETURN jsonb_build_object('status','denied'); END IF;
  expected_expiry := LEAST(t+interval '720 hours',g.expires_at,to_timestamp((p_record->>'expiresAt')::double precision/1000));
  IF expected_expiry <= t OR p_review_digest IS NULL THEN RETURN jsonb_build_object('status','denied'); END IF;
  INSERT INTO ai_platform.ccr_conversation_records(event_id,event_issued_at,owner_auth_id,owner_id,company_id,project_id,
    topic,task_id,intent,summary,review_digest,policy_version,consent_id,created_at,expires_at,event_key,fingerprint)
  VALUES ((p_record->>'eventId')::uuid,p_event_issued_at,g.owner_auth_id,g.owner_id,g.company_id,g.project_id,g.topic,
    p_record->>'taskId',p_record->>'intent',p_record->>'summary',p_review_digest,g.policy_version,g.consent_id,
    t,expected_expiry,p_record->>'key',p_record->>'fingerprint')
  ON CONFLICT(owner_auth_id,owner_id,company_id,project_id,event_id) DO NOTHING
  RETURNING * INTO r;
  created := FOUND;
  IF NOT created THEN
    SELECT * INTO r FROM ai_platform.ccr_conversation_records WHERE owner_auth_id=g.owner_auth_id AND owner_id=g.owner_id
      AND company_id=g.company_id AND project_id=g.project_id AND event_id=(p_record->>'eventId')::uuid;
    IF NOT FOUND THEN RETURN jsonb_build_object('status','denied'); END IF;
  END IF;
  IF r.consent_id<>g.consent_id OR r.policy_version<>g.policy_version OR r.event_key<>p_record->>'key'
      OR r.fingerprint<>p_record->>'fingerprint' OR r.summary IS DISTINCT FROM p_record->>'summary'
      OR r.task_id IS DISTINCT FROM p_record->>'taskId' OR r.intent<>p_record->>'intent'
      OR r.review_digest<>p_review_digest OR r.event_issued_at<>p_event_issued_at THEN
    RETURN jsonb_build_object('status','conflict');
  END IF;
  -- A post-commit independent scoped read is still required in the adapter;
  -- this RPC result is only the transaction's candidate receipt.
  RETURN jsonb_build_object('status',CASE WHEN created THEN 'inserted' ELSE 'existing' END,'record',to_jsonb(r));
END $$;
CREATE FUNCTION ai_platform.ccr_read_candidate(p_event_id uuid,p_owner_id text,p_company_id text,p_project_id text,
  p_task_id text,p_consent_id text,p_policy_version text,p_valid_until timestamptz)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $$
DECLARE r ai_platform.ccr_conversation_records%ROWTYPE; t timestamptz;
BEGIN
  IF current_user <> 'ccr_dev_runtime' OR ai_platform.ccr_subject_candidate() IS NULL THEN RETURN NULL; END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_consent_id,0));
  t:=clock_timestamp();
  IF p_valid_until IS NULL OR p_valid_until<=t OR p_valid_until>t+interval '60 seconds' THEN RETURN NULL; END IF;
  SELECT rec.* INTO r FROM ai_platform.ccr_conversation_records rec JOIN ai_platform.ccr_capture_grants g
    ON g.consent_id=rec.consent_id
    WHERE rec.owner_auth_id=ai_platform.ccr_subject_candidate() AND rec.owner_id=p_owner_id AND rec.company_id=p_company_id
      AND rec.project_id=p_project_id AND rec.event_id=p_event_id AND rec.task_id IS NOT DISTINCT FROM p_task_id
      AND rec.consent_id=p_consent_id AND rec.policy_version=p_policy_version AND g.read_allowed
      AND g.revoked_at IS NULL AND g.expires_at>t AND rec.expires_at>t AND rec.deleted_at IS NULL;
  IF NOT FOUND THEN RETURN NULL; END IF;
  RETURN to_jsonb(r);
END $$;
REVOKE ALL ON FUNCTION ai_platform.ccr_capture_candidate(jsonb,timestamptz,boolean,text,timestamptz) FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION ai_platform.ccr_read_candidate(uuid,text,text,text,text,text,text,timestamptz) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION ai_platform.ccr_capture_candidate(jsonb,timestamptz,boolean,text,timestamptz),
 ai_platform.ccr_read_candidate(uuid,text,text,text,text,text,text,timestamptz) TO ccr_dev_runtime;
-- Reject unexpected default object grants rather than silently exposing new objects.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      CROSS JOIN LATERAL aclexplode(coalesce(c.relacl,acldefault('r',c.relowner))) a
    WHERE n.nspname='ai_platform' AND c.relname IN ('ccr_capture_grants','ccr_conversation_records')
      AND a.grantee<>c.relowner AND a.grantee<>(SELECT oid FROM pg_roles WHERE rolname='ccr_dev_runtime')
  ) OR EXISTS (
    SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
      CROSS JOIN LATERAL aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a
    WHERE n.nspname='ai_platform' AND p.proname IN ('ccr_capture_candidate','ccr_read_candidate')
      AND a.grantee<>p.proowner AND a.grantee<>(SELECT oid FROM pg_roles WHERE rolname='ccr_dev_runtime')
  ) THEN RAISE EXCEPTION 'Unexpected CCR object privilege; hold migration'; END IF;
END $$;

-- Source: 20261222142007_ccr_lifecycle_candidate.sql
-- SOURCE-ONLY DEV candidate; separate role provisioning and actual migration not authorized.
DO $$
BEGIN
 IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='ccr_dev_lifecycle' AND NOT rolsuper AND NOT rolbypassrls
   AND NOT rolcanlogin AND NOT rolinherit AND NOT rolcreaterole AND NOT rolcreatedb AND NOT rolreplication)
 OR EXISTS (SELECT 1 FROM pg_auth_members m JOIN pg_roles r ON r.oid=m.member WHERE r.rolname='ccr_dev_lifecycle') THEN
   RAISE EXCEPTION 'CCR lifecycle trusted role absent or overprivileged';
 END IF;
END $$;
-- No additional tables. Roles must be separately provisioned by reviewed authority.
CREATE UNIQUE INDEX ccr_grant_approval_scope_once ON ai_platform.ccr_capture_grants
 (owner_auth_id,owner_id,company_id,project_id,approval_ref);
GRANT SELECT, INSERT ON ai_platform.ccr_capture_grants TO ccr_dev_lifecycle;
GRANT UPDATE (revoked_at) ON ai_platform.ccr_capture_grants TO ccr_dev_lifecycle;
-- Administrative path sees identifiers/timestamps only, never conversation contents.
GRANT SELECT (consent_id,owner_auth_id,owner_id,company_id,project_id,event_issued_at,expires_at,deleted_at)
 ON ai_platform.ccr_conversation_records TO ccr_dev_lifecycle;
GRANT UPDATE (deleted_at,summary,review_digest,fingerprint), DELETE ON ai_platform.ccr_conversation_records TO ccr_dev_lifecycle;
CREATE POLICY ccr_lifecycle_grant_select ON ai_platform.ccr_capture_grants FOR SELECT TO ccr_dev_lifecycle
 USING(owner_auth_id=(SELECT ai_platform.ccr_subject_candidate()));
CREATE POLICY ccr_lifecycle_grant_insert ON ai_platform.ccr_capture_grants FOR INSERT TO ccr_dev_lifecycle
 WITH CHECK(owner_auth_id=(SELECT ai_platform.ccr_subject_candidate()) AND revoked_at IS NULL AND record_allowed AND read_allowed
 AND granted_at<=clock_timestamp() AND expires_at>clock_timestamp() AND expires_at<=granted_at+interval '720 hours'
 AND (topic='GENERAL' OR project_opt_in));
CREATE POLICY ccr_lifecycle_grant_revoke ON ai_platform.ccr_capture_grants FOR UPDATE TO ccr_dev_lifecycle
 USING(owner_auth_id=(SELECT ai_platform.ccr_subject_candidate()) AND revoked_at IS NULL)
 WITH CHECK(owner_auth_id=(SELECT ai_platform.ccr_subject_candidate()) AND revoked_at IS NOT NULL);
CREATE POLICY ccr_lifecycle_record_select ON ai_platform.ccr_conversation_records FOR SELECT TO ccr_dev_lifecycle
 USING(owner_auth_id=(SELECT ai_platform.ccr_subject_candidate()));
CREATE POLICY ccr_lifecycle_record_scrub ON ai_platform.ccr_conversation_records FOR UPDATE TO ccr_dev_lifecycle
 USING(owner_auth_id=(SELECT ai_platform.ccr_subject_candidate()) AND deleted_at IS NULL AND
 (expires_at<=clock_timestamp() OR EXISTS (SELECT 1 FROM ai_platform.ccr_capture_grants g
  WHERE g.consent_id=ccr_conversation_records.consent_id AND (g.revoked_at IS NOT NULL OR g.expires_at<=clock_timestamp()))))
 WITH CHECK(owner_auth_id=(SELECT ai_platform.ccr_subject_candidate()) AND deleted_at IS NOT NULL AND summary IS NULL AND review_digest IS NULL AND fingerprint IS NULL);
CREATE POLICY ccr_lifecycle_record_purge ON ai_platform.ccr_conversation_records FOR DELETE TO ccr_dev_lifecycle
 USING(owner_auth_id=(SELECT ai_platform.ccr_subject_candidate()) AND deleted_at IS NOT NULL
   AND event_issued_at<clock_timestamp()-interval '24 hours');
-- Important: real proof of scope and approval comes from trusted verified server adapter, not this RPC.
CREATE FUNCTION ai_platform.ccr_issue_grant_candidate(p_consent text,p_owner text,p_company text,p_project text,
 p_topic text,p_policy text,p_approval text,p_opt_in boolean,p_expires timestamptz,p_valid_until timestamptz)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $$
DECLARE g ai_platform.ccr_capture_grants%ROWTYPE; t timestamptz; inserted boolean;
BEGIN
 IF current_user<>'ccr_dev_lifecycle' OR ai_platform.ccr_subject_candidate() IS NULL OR p_consent IS NULL OR p_valid_until IS NULL
 THEN RETURN jsonb_build_object('status','denied'); END IF;
 PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_consent,0));
 t:=clock_timestamp();
 IF p_valid_until<=t OR p_valid_until>t+interval '60 seconds' OR p_expires IS NULL OR p_expires<=t
 OR p_expires>t+interval '720 hours' OR p_approval IS NULL OR p_approval !~ '^[A-Za-z0-9_-]{1,120}$'
 OR p_topic IS NULL OR (p_topic<>'GENERAL' AND p_opt_in IS DISTINCT FROM true)
 THEN RETURN jsonb_build_object('status','denied'); END IF;
 INSERT INTO ai_platform.ccr_capture_grants(consent_id,owner_auth_id,owner_id,company_id,project_id,topic,policy_version,
  record_allowed,read_allowed,project_opt_in,approval_ref,granted_at,expires_at)
 VALUES(p_consent,ai_platform.ccr_subject_candidate(),p_owner,p_company,p_project,p_topic,p_policy,true,true,p_opt_in,p_approval,t,p_expires)
 ON CONFLICT DO NOTHING RETURNING * INTO g;
 inserted:=FOUND;
 IF NOT inserted THEN
  SELECT * INTO g FROM ai_platform.ccr_capture_grants WHERE consent_id=p_consent AND owner_auth_id=ai_platform.ccr_subject_candidate();
  IF NOT FOUND OR g.revoked_at IS NOT NULL OR g.expires_at<=t
   OR g.owner_id IS DISTINCT FROM p_owner OR g.company_id IS DISTINCT FROM p_company OR g.project_id IS DISTINCT FROM p_project
   OR g.topic IS DISTINCT FROM p_topic OR g.policy_version IS DISTINCT FROM p_policy OR g.approval_ref IS DISTINCT FROM p_approval
   OR g.project_opt_in IS DISTINCT FROM p_opt_in OR g.expires_at IS DISTINCT FROM p_expires
  THEN RETURN jsonb_build_object('status','conflict'); END IF;
 END IF;
 RETURN jsonb_build_object('status',CASE WHEN inserted THEN 'issued' ELSE 'existing' END,
 'consentId',g.consent_id,'expiresAt',g.expires_at);
END $$;
-- One grant/scope per call. No global scan or automatic scheduler.
CREATE FUNCTION ai_platform.ccr_lifecycle_candidate(p_action text,p_consent text,p_owner text,p_company text,p_project text,p_valid_until timestamptz)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $$
DECLARE g ai_platform.ccr_capture_grants%ROWTYPE; t timestamptz; scrubbed integer; purged integer; revoked boolean;
BEGIN
 IF current_user<>'ccr_dev_lifecycle' OR ai_platform.ccr_subject_candidate() IS NULL OR p_consent IS NULL OR p_valid_until IS NULL
 OR p_action IS NULL OR p_action NOT IN ('REVOKE','PURGE_EXPIRED')
 THEN RETURN jsonb_build_object('status','denied'); END IF;
 PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_consent,0));
 t:=clock_timestamp();
 IF p_valid_until<=t OR p_valid_until>t+interval '60 seconds' THEN RETURN jsonb_build_object('status','denied'); END IF;
 SELECT * INTO g FROM ai_platform.ccr_capture_grants WHERE consent_id=p_consent AND owner_auth_id=ai_platform.ccr_subject_candidate()
 AND owner_id=p_owner AND company_id=p_company AND project_id=p_project;
 IF NOT FOUND THEN RETURN jsonb_build_object('status','denied'); END IF;
 IF p_action='REVOKE' AND g.revoked_at IS NULL THEN
  UPDATE ai_platform.ccr_capture_grants SET revoked_at=t WHERE consent_id=p_consent;
  revoked:=FOUND;
  IF NOT revoked THEN RAISE EXCEPTION 'CCR revoke not verified'; END IF;
 END IF;
 UPDATE ai_platform.ccr_conversation_records SET deleted_at=t,summary=NULL,review_digest=NULL,fingerprint=NULL
 WHERE consent_id=p_consent AND owner_auth_id=ai_platform.ccr_subject_candidate() AND owner_id=p_owner AND company_id=p_company AND project_id=p_project
 AND deleted_at IS NULL AND (p_action='REVOKE' OR g.revoked_at IS NOT NULL OR g.expires_at<=t OR expires_at<=t);
 GET DIAGNOSTICS scrubbed=ROW_COUNT;
 DELETE FROM ai_platform.ccr_conversation_records WHERE consent_id=p_consent AND owner_auth_id=ai_platform.ccr_subject_candidate()
 AND owner_id=p_owner AND company_id=p_company AND project_id=p_project
 AND deleted_at IS NOT NULL AND event_issued_at<t-interval '24 hours';
 GET DIAGNOSTICS purged=ROW_COUNT;
 RETURN jsonb_build_object('status','applied','consentId',p_consent,'action',p_action,'scrubbed',scrubbed,'purged',purged);
END $$;
-- Independent post-transaction administrative state readback, metadata only.
CREATE FUNCTION ai_platform.ccr_lifecycle_readback_candidate(p_consent text,p_owner text,p_company text,p_project text,p_valid_until timestamptz)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $$
DECLARE g ai_platform.ccr_capture_grants%ROWTYPE; t timestamptz; active_count bigint; pending_scrub bigint; pending_purge bigint;
BEGIN
 IF current_user<>'ccr_dev_lifecycle' OR ai_platform.ccr_subject_candidate() IS NULL OR p_consent IS NULL OR p_valid_until IS NULL
 THEN RETURN NULL; END IF;
 PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_consent,0));
 t:=clock_timestamp();
 IF p_valid_until<=t OR p_valid_until>t+interval '60 seconds' THEN RETURN NULL; END IF;
 SELECT * INTO g FROM ai_platform.ccr_capture_grants WHERE consent_id=p_consent AND owner_auth_id=ai_platform.ccr_subject_candidate()
 AND owner_id=p_owner AND company_id=p_company AND project_id=p_project;
 IF NOT FOUND THEN RETURN NULL; END IF;
 SELECT count(*) FILTER(WHERE deleted_at IS NULL),
  count(*) FILTER(WHERE deleted_at IS NULL AND (g.revoked_at IS NOT NULL OR g.expires_at<=t OR expires_at<=t)),
  count(*) FILTER(WHERE deleted_at IS NOT NULL AND event_issued_at<t-interval '24 hours')
 INTO active_count,pending_scrub,pending_purge FROM ai_platform.ccr_conversation_records
 WHERE consent_id=p_consent AND owner_auth_id=ai_platform.ccr_subject_candidate() AND owner_id=p_owner AND company_id=p_company AND project_id=p_project;
 RETURN jsonb_build_object('consentId',g.consent_id,'topic',g.topic,'policyVersion',g.policy_version,
 'approvalRef',g.approval_ref,'optIn',g.project_opt_in,'recordAllowed',g.record_allowed,'readAllowed',g.read_allowed,
 'expiresAt',g.expires_at,'revoked',g.revoked_at IS NOT NULL,'activeCount',active_count,'pendingScrub',pending_scrub,'pendingPurge',pending_purge);
END $$;
REVOKE ALL ON FUNCTION ai_platform.ccr_issue_grant_candidate(text,text,text,text,text,text,text,boolean,timestamptz,timestamptz),
 ai_platform.ccr_lifecycle_candidate(text,text,text,text,text,timestamptz),
 ai_platform.ccr_lifecycle_readback_candidate(text,text,text,text,timestamptz) FROM PUBLIC,anon,authenticated,service_role,ccr_dev_runtime;
GRANT EXECUTE ON FUNCTION ai_platform.ccr_issue_grant_candidate(text,text,text,text,text,text,text,boolean,timestamptz,timestamptz),
 ai_platform.ccr_lifecycle_candidate(text,text,text,text,text,timestamptz),
 ai_platform.ccr_lifecycle_readback_candidate(text,text,text,text,timestamptz) TO ccr_dev_lifecycle;

-- Source: 20261222151500_ccr_rpc_hardening_candidate.sql
-- SOURCE ONLY; two existing candidate tables, no live authorization.
-- Require a dedicated private backend verifier and separate capture/lifecycle database logins, never shared PostgREST authenticator.
-- No caller, even a CCR JWT role, may access raw tables. Only two NOLOGIN
-- function execution roles with FORCE RLS and narrowly enumerated grants.
CREATE ROLE ccr_runtime_exec_candidate NOLOGIN NOINHERIT NOSUPERUSER NOBYPASSRLS NOCREATEROLE NOCREATEDB NOREPLICATION;
CREATE ROLE ccr_lifecycle_exec_candidate NOLOGIN NOINHERIT NOSUPERUSER NOBYPASSRLS NOCREATEROLE NOCREATEDB NOREPLICATION;
GRANT USAGE ON SCHEMA ai_platform TO ccr_runtime_exec_candidate,ccr_lifecycle_exec_candidate;
-- Temporary self-grant only for ownership transfer. PG17 preserves separate bootstrap ADMIN grant.
GRANT ccr_runtime_exec_candidate,ccr_lifecycle_exec_candidate TO CURRENT_USER WITH ADMIN FALSE, INHERIT FALSE, SET TRUE;
REVOKE ALL ON FUNCTION ai_platform.ccr_subject_candidate() FROM ccr_dev_runtime,ccr_dev_lifecycle;
GRANT EXECUTE ON FUNCTION ai_platform.ccr_subject_candidate() TO ccr_runtime_exec_candidate,ccr_lifecycle_exec_candidate;
-- Function ownership requires CREATE only during migration.
GRANT CREATE ON SCHEMA ai_platform TO ccr_runtime_exec_candidate,ccr_lifecycle_exec_candidate;
REVOKE ALL ON ai_platform.ccr_capture_grants,ai_platform.ccr_conversation_records FROM ccr_dev_runtime,ccr_dev_lifecycle;
REVOKE SELECT (consent_id,owner_auth_id,owner_id,company_id,project_id,event_issued_at,expires_at,deleted_at),
 UPDATE (deleted_at,summary,review_digest,fingerprint) ON ai_platform.ccr_conversation_records FROM ccr_dev_lifecycle;
REVOKE UPDATE (revoked_at) ON ai_platform.ccr_capture_grants FROM ccr_dev_lifecycle;
GRANT SELECT ON ai_platform.ccr_capture_grants TO ccr_runtime_exec_candidate;
GRANT SELECT,INSERT ON ai_platform.ccr_conversation_records TO ccr_runtime_exec_candidate;
GRANT SELECT,INSERT ON ai_platform.ccr_capture_grants TO ccr_lifecycle_exec_candidate;
GRANT UPDATE (revoked_at) ON ai_platform.ccr_capture_grants TO ccr_lifecycle_exec_candidate;
GRANT SELECT (consent_id,owner_auth_id,owner_id,company_id,project_id,event_issued_at,expires_at,deleted_at),
 UPDATE (deleted_at,summary,review_digest,fingerprint), DELETE ON ai_platform.ccr_conversation_records TO ccr_lifecycle_exec_candidate;
ALTER POLICY ccr_grant_read ON ai_platform.ccr_capture_grants TO ccr_runtime_exec_candidate;
ALTER POLICY ccr_record_read ON ai_platform.ccr_conversation_records TO ccr_runtime_exec_candidate;
ALTER POLICY ccr_record_insert ON ai_platform.ccr_conversation_records TO ccr_runtime_exec_candidate;
ALTER POLICY ccr_lifecycle_grant_select ON ai_platform.ccr_capture_grants TO ccr_lifecycle_exec_candidate;
ALTER POLICY ccr_lifecycle_grant_insert ON ai_platform.ccr_capture_grants TO ccr_lifecycle_exec_candidate;
ALTER POLICY ccr_lifecycle_grant_revoke ON ai_platform.ccr_capture_grants TO ccr_lifecycle_exec_candidate;
ALTER POLICY ccr_lifecycle_record_select ON ai_platform.ccr_conversation_records TO ccr_lifecycle_exec_candidate;
ALTER POLICY ccr_lifecycle_record_scrub ON ai_platform.ccr_conversation_records TO ccr_lifecycle_exec_candidate;
ALTER POLICY ccr_lifecycle_record_purge ON ai_platform.ccr_conversation_records TO ccr_lifecycle_exec_candidate;

-- Verified gateway sets JWT claims after signature/issuer/audience checks.
-- A caller-supplied JSON body is NOT authority; a direct DB login must never
-- be provisioned for the caller roles. SET ROLE and claims here are fixtures only.
CREATE FUNCTION ai_platform.ccr_claim_candidate(p_role text,p_action text,p_fields jsonb)
RETURNS boolean LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path='' AS $$
DECLARE c jsonb; t numeric;
BEGIN
 c:=nullif(current_setting('request.jwt.claims',true),'')::jsonb;
 t:=extract(epoch from clock_timestamp());
 RETURN coalesce(current_setting('transaction_isolation')='read committed' AND current_setting('role',true)=p_role
   AND c->>'role'=p_role AND c->>'sub'=ai_platform.ccr_subject_candidate()::text
   AND c->>'env'='CST-DEV' AND c->>'purpose'='CCR_SCOPED_V1'
   AND jsonb_typeof(c->'iat')='number' AND jsonb_typeof(c->'exp')='number'
   AND (c->>'iat')::numeric<=t AND (c->>'exp')::numeric>t
   AND (c->>'exp')::numeric-(c->>'iat')::numeric<=60
   AND c->'ccr'->>'action'=p_action AND c->'ccr' @> p_fields,false);
EXCEPTION WHEN OTHERS THEN RETURN false;
END $$;
REVOKE ALL ON FUNCTION ai_platform.ccr_claim_candidate(text,text,jsonb) FROM PUBLIC,anon,authenticated,service_role,ccr_dev_runtime,ccr_dev_lifecycle;
GRANT EXECUTE ON FUNCTION ai_platform.ccr_claim_candidate(text,text,jsonb) TO ccr_runtime_exec_candidate,ccr_lifecycle_exec_candidate;

-- Scope helpers include JSON null for nullable task ID, exact IDs and event.
CREATE OR REPLACE FUNCTION ai_platform.ccr_capture_candidate(p_record jsonb, p_event_issued_at timestamptz,
  p_explicit_general boolean, p_review_digest text, p_valid_until timestamptz)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE
  g ai_platform.ccr_capture_grants%ROWTYPE;
  r ai_platform.ccr_conversation_records%ROWTYPE;
  t timestamptz;
  created boolean := false;
  expected_expiry timestamptz;
BEGIN
  IF (ai_platform.ccr_claim_candidate('ccr_dev_runtime','CAPTURE',jsonb_build_object('ownerId',p_record->>'ownerId', 'companyId',p_record->>'companyId', 'projectId',p_record->>'projectId', 'consentId',p_record->>'consentId', 'policyVersion',p_record->>'policyVersion', 'eventId',p_record->>'eventId', 'taskId',p_record->>'taskId', 'topic',p_record->>'topic', 'intent',p_record->>'intent', 'reviewDigest',p_review_digest, 'key',p_record->>'key', 'fingerprint',p_record->>'fingerprint', 'explicitGeneral',p_explicit_general, 'eventIssuedAt',(extract(epoch from p_event_issued_at)*1000)::bigint,'expiresAt',(p_record->>'expiresAt')::bigint)) AND (p_review_digest = encode(sha256(convert_to('["CCR_SUMMARY_V1",'||to_json(p_record->>'summary')::text||']','UTF8')),'hex'))) IS DISTINCT FROM TRUE THEN RETURN jsonb_build_object('status','denied'); END IF;
  IF current_user <> 'ccr_runtime_exec_candidate' OR ai_platform.ccr_subject_candidate() IS NULL OR p_record IS NULL OR p_record->>'consentId' IS NULL OR p_record->>'expiresAt' IS NULL THEN
    RETURN jsonb_build_object('status','denied');
  END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_record->>'consentId', 0));
  -- Revalidate the signed authorization after the lock wait; the request deadline alone is not authority.
  IF (ai_platform.ccr_claim_candidate('ccr_dev_runtime','CAPTURE',jsonb_build_object('ownerId',p_record->>'ownerId', 'companyId',p_record->>'companyId', 'projectId',p_record->>'projectId', 'consentId',p_record->>'consentId', 'policyVersion',p_record->>'policyVersion', 'eventId',p_record->>'eventId', 'taskId',p_record->>'taskId', 'topic',p_record->>'topic', 'intent',p_record->>'intent', 'reviewDigest',p_review_digest, 'key',p_record->>'key', 'fingerprint',p_record->>'fingerprint', 'explicitGeneral',p_explicit_general, 'eventIssuedAt',(extract(epoch from p_event_issued_at)*1000)::bigint,'expiresAt',(p_record->>'expiresAt')::bigint)) AND (p_review_digest = encode(sha256(convert_to('["CCR_SUMMARY_V1",'||to_json(p_record->>'summary')::text||']','UTF8')),'hex'))) IS DISTINCT FROM TRUE THEN RETURN jsonb_build_object('status','denied'); END IF;
  t := clock_timestamp();
  IF p_valid_until IS NULL OR p_valid_until <= t OR p_valid_until > t + interval '60 seconds'
    OR p_event_issued_at IS NULL OR p_event_issued_at > t OR p_event_issued_at < t-interval '24 hours'
  THEN RETURN jsonb_build_object('status','denied'); END IF;
  SELECT * INTO g FROM ai_platform.ccr_capture_grants WHERE consent_id=p_record->>'consentId'
    AND owner_auth_id=ai_platform.ccr_subject_candidate() AND owner_id=p_record->>'ownerId' AND company_id=p_record->>'companyId'
    AND project_id=p_record->>'projectId' AND topic=p_record->>'topic' AND policy_version=p_record->>'policyVersion'
    AND record_allowed AND read_allowed AND revoked_at IS NULL AND granted_at <= t AND expires_at > t
    AND (CASE WHEN topic='GENERAL' THEN p_explicit_general IS TRUE AND p_record->>'taskId' IS NULL ELSE project_opt_in END);
  IF NOT FOUND THEN RETURN jsonb_build_object('status','denied'); END IF;
  expected_expiry := LEAST(t+interval '720 hours',g.expires_at,to_timestamp((p_record->>'expiresAt')::double precision/1000));
  IF expected_expiry <= t OR p_review_digest IS NULL THEN RETURN jsonb_build_object('status','denied'); END IF;
  INSERT INTO ai_platform.ccr_conversation_records(event_id,event_issued_at,owner_auth_id,owner_id,company_id,project_id,
    topic,task_id,intent,summary,review_digest,policy_version,consent_id,created_at,expires_at,event_key,fingerprint)
  VALUES ((p_record->>'eventId')::uuid,p_event_issued_at,g.owner_auth_id,g.owner_id,g.company_id,g.project_id,g.topic,
    p_record->>'taskId',p_record->>'intent',p_record->>'summary',p_review_digest,g.policy_version,g.consent_id,
    t,expected_expiry,p_record->>'key',p_record->>'fingerprint')
  ON CONFLICT(owner_auth_id,owner_id,company_id,project_id,event_id) DO NOTHING
  RETURNING * INTO r;
  created := FOUND;
  IF NOT created THEN
    SELECT * INTO r FROM ai_platform.ccr_conversation_records WHERE owner_auth_id=g.owner_auth_id AND owner_id=g.owner_id
      AND company_id=g.company_id AND project_id=g.project_id AND event_id=(p_record->>'eventId')::uuid;
    IF NOT FOUND THEN RETURN jsonb_build_object('status','denied'); END IF;
  END IF;
  IF r.consent_id<>g.consent_id OR r.policy_version<>g.policy_version OR r.event_key<>p_record->>'key'
      OR r.fingerprint<>p_record->>'fingerprint' OR r.summary IS DISTINCT FROM p_record->>'summary'
      OR r.task_id IS DISTINCT FROM p_record->>'taskId' OR r.intent<>p_record->>'intent'
      OR r.review_digest<>p_review_digest OR r.event_issued_at<>p_event_issued_at THEN
    RETURN jsonb_build_object('status','conflict');
  END IF;
  -- A post-commit independent scoped read is still required in the adapter;
  -- this RPC result is only the transaction's candidate receipt.
  RETURN jsonb_build_object('status',CASE WHEN created THEN 'inserted' ELSE 'existing' END,'record',to_jsonb(r));
END $$;
REVOKE ALL ON FUNCTION ai_platform.ccr_capture_candidate(jsonb,timestamptz,boolean,text,timestamptz) FROM PUBLIC,anon,authenticated,service_role,ccr_dev_runtime,ccr_dev_lifecycle;
GRANT EXECUTE ON FUNCTION ai_platform.ccr_capture_candidate(jsonb,timestamptz,boolean,text,timestamptz) TO ccr_dev_runtime;
ALTER FUNCTION ai_platform.ccr_capture_candidate(jsonb,timestamptz,boolean,text,timestamptz) OWNER TO ccr_runtime_exec_candidate;
CREATE OR REPLACE FUNCTION ai_platform.ccr_read_candidate(p_event_id uuid,p_owner_id text,p_company_id text,p_project_id text,
  p_task_id text,p_consent_id text,p_policy_version text,p_valid_until timestamptz)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE r ai_platform.ccr_conversation_records%ROWTYPE; t timestamptz;
BEGIN
  IF (ai_platform.ccr_claim_candidate('ccr_dev_runtime','READ',jsonb_build_object('ownerId',p_owner_id, 'companyId',p_company_id, 'projectId',p_project_id, 'consentId',p_consent_id, 'policyVersion',p_policy_version, 'eventId',p_event_id::text, 'taskId',p_task_id))) IS DISTINCT FROM TRUE THEN RETURN NULL; END IF;
  IF current_user <> 'ccr_runtime_exec_candidate' OR ai_platform.ccr_subject_candidate() IS NULL THEN RETURN NULL; END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_consent_id,0));
  -- Revalidate the signed authorization after the lock wait; the request deadline alone is not authority.
  IF (ai_platform.ccr_claim_candidate('ccr_dev_runtime','READ',jsonb_build_object('ownerId',p_owner_id, 'companyId',p_company_id, 'projectId',p_project_id, 'consentId',p_consent_id, 'policyVersion',p_policy_version, 'eventId',p_event_id::text, 'taskId',p_task_id))) IS DISTINCT FROM TRUE THEN RETURN NULL; END IF;
  t:=clock_timestamp();
  IF p_valid_until IS NULL OR p_valid_until<=t OR p_valid_until>t+interval '60 seconds' THEN RETURN NULL; END IF;
  SELECT rec.* INTO r FROM ai_platform.ccr_conversation_records rec JOIN ai_platform.ccr_capture_grants g
    ON g.consent_id=rec.consent_id
    WHERE rec.owner_auth_id=ai_platform.ccr_subject_candidate() AND rec.owner_id=p_owner_id AND rec.company_id=p_company_id
      AND rec.project_id=p_project_id AND rec.event_id=p_event_id AND rec.task_id IS NOT DISTINCT FROM p_task_id
      AND rec.consent_id=p_consent_id AND rec.policy_version=p_policy_version AND g.read_allowed
      AND g.revoked_at IS NULL AND g.expires_at>t AND rec.expires_at>t AND rec.deleted_at IS NULL;
  IF NOT FOUND THEN RETURN NULL; END IF;
  RETURN to_jsonb(r);
END $$;
REVOKE ALL ON FUNCTION ai_platform.ccr_read_candidate(uuid,text,text,text,text,text,text,timestamptz) FROM PUBLIC,anon,authenticated,service_role,ccr_dev_runtime,ccr_dev_lifecycle;
GRANT EXECUTE ON FUNCTION ai_platform.ccr_read_candidate(uuid,text,text,text,text,text,text,timestamptz) TO ccr_dev_runtime;
ALTER FUNCTION ai_platform.ccr_read_candidate(uuid,text,text,text,text,text,text,timestamptz) OWNER TO ccr_runtime_exec_candidate;
CREATE OR REPLACE FUNCTION ai_platform.ccr_issue_grant_candidate(p_consent text,p_owner text,p_company text,p_project text,
 p_topic text,p_policy text,p_approval text,p_opt_in boolean,p_expires timestamptz,p_valid_until timestamptz)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE g ai_platform.ccr_capture_grants%ROWTYPE; t timestamptz; inserted boolean;
BEGIN
  IF (ai_platform.ccr_claim_candidate('ccr_dev_lifecycle','ISSUE',jsonb_build_object('ownerId',p_owner, 'companyId',p_company, 'projectId',p_project, 'consentId',p_consent, 'topic',p_topic, 'policyVersion',p_policy, 'approvalRef',p_approval, 'optIn',p_opt_in, 'expiresAt',(extract(epoch from p_expires)*1000)::bigint))) IS DISTINCT FROM TRUE THEN RETURN jsonb_build_object('status','denied'); END IF;
 IF current_user <> 'ccr_lifecycle_exec_candidate' OR ai_platform.ccr_subject_candidate() IS NULL OR p_consent IS NULL OR p_valid_until IS NULL
 THEN RETURN jsonb_build_object('status','denied'); END IF;
 PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_consent,0));
  -- Revalidate the signed authorization after the lock wait; the request deadline alone is not authority.
  IF (ai_platform.ccr_claim_candidate('ccr_dev_lifecycle','ISSUE',jsonb_build_object('ownerId',p_owner, 'companyId',p_company, 'projectId',p_project, 'consentId',p_consent, 'topic',p_topic, 'policyVersion',p_policy, 'approvalRef',p_approval, 'optIn',p_opt_in, 'expiresAt',(extract(epoch from p_expires)*1000)::bigint))) IS DISTINCT FROM TRUE THEN RETURN jsonb_build_object('status','denied'); END IF;
 t:=clock_timestamp();
 IF p_valid_until<=t OR p_valid_until>t+interval '60 seconds' OR p_expires IS NULL OR p_expires<=t
 OR p_expires>t+interval '720 hours' OR p_approval IS NULL OR p_approval !~ '^[A-Za-z0-9_-]{1,120}$'
 OR p_topic IS NULL OR (p_topic<>'GENERAL' AND p_opt_in IS DISTINCT FROM true)
 THEN RETURN jsonb_build_object('status','denied'); END IF;
 INSERT INTO ai_platform.ccr_capture_grants(consent_id,owner_auth_id,owner_id,company_id,project_id,topic,policy_version,
  record_allowed,read_allowed,project_opt_in,approval_ref,granted_at,expires_at)
 VALUES(p_consent,ai_platform.ccr_subject_candidate(),p_owner,p_company,p_project,p_topic,p_policy,true,true,p_opt_in,p_approval,t,p_expires)
 ON CONFLICT DO NOTHING RETURNING * INTO g;
 inserted:=FOUND;
 IF NOT inserted THEN
  SELECT * INTO g FROM ai_platform.ccr_capture_grants WHERE consent_id=p_consent AND owner_auth_id=ai_platform.ccr_subject_candidate();
  IF NOT FOUND OR g.revoked_at IS NOT NULL OR g.expires_at<=t
   OR g.owner_id IS DISTINCT FROM p_owner OR g.company_id IS DISTINCT FROM p_company OR g.project_id IS DISTINCT FROM p_project
   OR g.topic IS DISTINCT FROM p_topic OR g.policy_version IS DISTINCT FROM p_policy OR g.approval_ref IS DISTINCT FROM p_approval
   OR g.project_opt_in IS DISTINCT FROM p_opt_in OR g.expires_at IS DISTINCT FROM p_expires
  THEN RETURN jsonb_build_object('status','conflict'); END IF;
 END IF;
 RETURN jsonb_build_object('status',CASE WHEN inserted THEN 'issued' ELSE 'existing' END,
 'consentId',g.consent_id,'expiresAt',g.expires_at);
END $$;
REVOKE ALL ON FUNCTION ai_platform.ccr_issue_grant_candidate(text,text,text,text,text,text,text,boolean,timestamptz,timestamptz) FROM PUBLIC,anon,authenticated,service_role,ccr_dev_runtime,ccr_dev_lifecycle;
GRANT EXECUTE ON FUNCTION ai_platform.ccr_issue_grant_candidate(text,text,text,text,text,text,text,boolean,timestamptz,timestamptz) TO ccr_dev_lifecycle;
ALTER FUNCTION ai_platform.ccr_issue_grant_candidate(text,text,text,text,text,text,text,boolean,timestamptz,timestamptz) OWNER TO ccr_lifecycle_exec_candidate;
CREATE OR REPLACE FUNCTION ai_platform.ccr_lifecycle_candidate(p_action text,p_consent text,p_owner text,p_company text,p_project text,p_valid_until timestamptz)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE g ai_platform.ccr_capture_grants%ROWTYPE; t timestamptz; scrubbed integer; purged integer; revoked boolean;
BEGIN
  IF (ai_platform.ccr_claim_candidate('ccr_dev_lifecycle',p_action,jsonb_build_object('ownerId',p_owner, 'companyId',p_company, 'projectId',p_project, 'consentId',p_consent))) IS DISTINCT FROM TRUE THEN RETURN jsonb_build_object('status','denied'); END IF;
 IF current_user <> 'ccr_lifecycle_exec_candidate' OR ai_platform.ccr_subject_candidate() IS NULL OR p_consent IS NULL OR p_valid_until IS NULL
 OR p_action IS NULL OR p_action NOT IN ('REVOKE','PURGE_EXPIRED')
 THEN RETURN jsonb_build_object('status','denied'); END IF;
 PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_consent,0));
  -- Revalidate the signed authorization after the lock wait; the request deadline alone is not authority.
  IF (ai_platform.ccr_claim_candidate('ccr_dev_lifecycle',p_action,jsonb_build_object('ownerId',p_owner, 'companyId',p_company, 'projectId',p_project, 'consentId',p_consent))) IS DISTINCT FROM TRUE THEN RETURN jsonb_build_object('status','denied'); END IF;
 t:=clock_timestamp();
 IF p_valid_until<=t OR p_valid_until>t+interval '60 seconds' THEN RETURN jsonb_build_object('status','denied'); END IF;
 SELECT * INTO g FROM ai_platform.ccr_capture_grants WHERE consent_id=p_consent AND owner_auth_id=ai_platform.ccr_subject_candidate()
 AND owner_id=p_owner AND company_id=p_company AND project_id=p_project;
 IF NOT FOUND THEN RETURN jsonb_build_object('status','denied'); END IF;
 IF p_action='REVOKE' AND g.revoked_at IS NULL THEN
  UPDATE ai_platform.ccr_capture_grants SET revoked_at=t WHERE consent_id=p_consent;
  revoked:=FOUND;
  IF NOT revoked THEN RAISE EXCEPTION 'CCR revoke not verified'; END IF;
 END IF;
 UPDATE ai_platform.ccr_conversation_records SET deleted_at=t,summary=NULL,review_digest=NULL,fingerprint=NULL
 WHERE consent_id=p_consent AND owner_auth_id=ai_platform.ccr_subject_candidate() AND owner_id=p_owner AND company_id=p_company AND project_id=p_project
 AND deleted_at IS NULL AND (p_action='REVOKE' OR g.revoked_at IS NOT NULL OR g.expires_at<=t OR expires_at<=t);
 GET DIAGNOSTICS scrubbed=ROW_COUNT;
 DELETE FROM ai_platform.ccr_conversation_records WHERE consent_id=p_consent AND owner_auth_id=ai_platform.ccr_subject_candidate()
 AND owner_id=p_owner AND company_id=p_company AND project_id=p_project
 AND deleted_at IS NOT NULL AND event_issued_at<t-interval '24 hours';
 GET DIAGNOSTICS purged=ROW_COUNT;
 RETURN jsonb_build_object('status','applied','consentId',p_consent,'action',p_action,'scrubbed',scrubbed,'purged',purged);
END $$;
REVOKE ALL ON FUNCTION ai_platform.ccr_lifecycle_candidate(text,text,text,text,text,timestamptz) FROM PUBLIC,anon,authenticated,service_role,ccr_dev_runtime,ccr_dev_lifecycle;
GRANT EXECUTE ON FUNCTION ai_platform.ccr_lifecycle_candidate(text,text,text,text,text,timestamptz) TO ccr_dev_lifecycle;
ALTER FUNCTION ai_platform.ccr_lifecycle_candidate(text,text,text,text,text,timestamptz) OWNER TO ccr_lifecycle_exec_candidate;
CREATE OR REPLACE FUNCTION ai_platform.ccr_lifecycle_readback_candidate(p_consent text,p_owner text,p_company text,p_project text,p_valid_until timestamptz)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE g ai_platform.ccr_capture_grants%ROWTYPE; t timestamptz; active_count bigint; pending_scrub bigint; pending_purge bigint;
BEGIN
  IF (ai_platform.ccr_claim_candidate('ccr_dev_lifecycle','LIFECYCLE_READ',jsonb_build_object('ownerId',p_owner, 'companyId',p_company, 'projectId',p_project, 'consentId',p_consent))) IS DISTINCT FROM TRUE THEN RETURN NULL; END IF;
 IF current_user <> 'ccr_lifecycle_exec_candidate' OR ai_platform.ccr_subject_candidate() IS NULL OR p_consent IS NULL OR p_valid_until IS NULL
 THEN RETURN NULL; END IF;
 PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_consent,0));
  -- Revalidate the signed authorization after the lock wait; the request deadline alone is not authority.
  IF (ai_platform.ccr_claim_candidate('ccr_dev_lifecycle','LIFECYCLE_READ',jsonb_build_object('ownerId',p_owner, 'companyId',p_company, 'projectId',p_project, 'consentId',p_consent))) IS DISTINCT FROM TRUE THEN RETURN NULL; END IF;
 t:=clock_timestamp();
 IF p_valid_until<=t OR p_valid_until>t+interval '60 seconds' THEN RETURN NULL; END IF;
 SELECT * INTO g FROM ai_platform.ccr_capture_grants WHERE consent_id=p_consent AND owner_auth_id=ai_platform.ccr_subject_candidate()
 AND owner_id=p_owner AND company_id=p_company AND project_id=p_project;
 IF NOT FOUND THEN RETURN NULL; END IF;
 SELECT count(*) FILTER(WHERE deleted_at IS NULL),
  count(*) FILTER(WHERE deleted_at IS NULL AND (g.revoked_at IS NOT NULL OR g.expires_at<=t OR expires_at<=t)),
  count(*) FILTER(WHERE deleted_at IS NOT NULL AND event_issued_at<t-interval '24 hours')
 INTO active_count,pending_scrub,pending_purge FROM ai_platform.ccr_conversation_records
 WHERE consent_id=p_consent AND owner_auth_id=ai_platform.ccr_subject_candidate() AND owner_id=p_owner AND company_id=p_company AND project_id=p_project;
 RETURN jsonb_build_object('consentId',g.consent_id,'topic',g.topic,'policyVersion',g.policy_version,
 'approvalRef',g.approval_ref,'optIn',g.project_opt_in,'recordAllowed',g.record_allowed,'readAllowed',g.read_allowed,
 'expiresAt',g.expires_at,'revoked',g.revoked_at IS NOT NULL,'activeCount',active_count,'pendingScrub',pending_scrub,'pendingPurge',pending_purge);
END $$;
REVOKE ALL ON FUNCTION ai_platform.ccr_lifecycle_readback_candidate(text,text,text,text,timestamptz) FROM PUBLIC,anon,authenticated,service_role,ccr_dev_runtime,ccr_dev_lifecycle;
GRANT EXECUTE ON FUNCTION ai_platform.ccr_lifecycle_readback_candidate(text,text,text,text,timestamptz) TO ccr_dev_lifecycle;
ALTER FUNCTION ai_platform.ccr_lifecycle_readback_candidate(text,text,text,text,timestamptz) OWNER TO ccr_lifecycle_exec_candidate;

REVOKE CREATE ON SCHEMA ai_platform FROM ccr_runtime_exec_candidate,ccr_lifecycle_exec_candidate;
REVOKE ccr_runtime_exec_candidate,ccr_lifecycle_exec_candidate FROM CURRENT_USER GRANTED BY CURRENT_USER;
-- Runtime caller never obtains the executor identity or direct table privileges.
DO $$
BEGIN
 IF EXISTS (SELECT 1 FROM pg_auth_members m JOIN pg_roles r ON r.oid=m.roleid OR r.oid=m.member
  WHERE r.rolname IN ('ccr_runtime_exec_candidate','ccr_lifecycle_exec_candidate')
 AND NOT (m.roleid=r.oid AND m.member=(SELECT oid FROM pg_roles WHERE rolname=current_user) AND m.grantor=10 AND m.admin_option AND NOT m.set_option AND NOT m.inherit_option)) THEN
  RAISE EXCEPTION 'CCR execution role membership forbidden';
 END IF;
 IF has_table_privilege('ccr_dev_runtime','ai_platform.ccr_capture_grants','SELECT') OR
    has_table_privilege('ccr_dev_runtime','ai_platform.ccr_conversation_records','INSERT') OR
    has_table_privilege('ccr_dev_lifecycle','ai_platform.ccr_capture_grants','INSERT') OR
    has_column_privilege('ccr_dev_lifecycle','ai_platform.ccr_capture_grants','revoked_at','UPDATE') OR
    has_any_column_privilege('ccr_dev_lifecycle','ai_platform.ccr_conversation_records','UPDATE') THEN
  RAISE EXCEPTION 'CCR direct table permission unexpected';
 END IF;
END $$;

DO $$ BEGIN
 IF EXISTS (SELECT 1 FROM pg_auth_members m JOIN pg_roles r ON r.oid=m.member OR r.oid=m.roleid
 WHERE r.rolname IN ('ccr_dev_runtime','ccr_dev_lifecycle','ccr_runtime_exec_candidate','ccr_lifecycle_exec_candidate')
 AND NOT (m.roleid=r.oid AND m.member=(SELECT oid FROM pg_roles WHERE rolname=current_user) AND m.grantor=10 AND m.admin_option AND NOT m.set_option AND NOT m.inherit_option))
 OR (SELECT count(*) FROM pg_auth_members m JOIN pg_roles r ON r.oid=m.roleid WHERE r.rolname IN ('ccr_dev_runtime','ccr_dev_lifecycle','ccr_runtime_exec_candidate','ccr_lifecycle_exec_candidate') AND m.member=(SELECT oid FROM pg_roles WHERE rolname=current_user) AND m.grantor=10 AND m.admin_option AND NOT m.set_option AND NOT m.inherit_option)<>4
 OR (SELECT count(*) FROM pg_roles WHERE rolname IN ('ccr_dev_runtime','ccr_dev_lifecycle','ccr_runtime_exec_candidate','ccr_lifecycle_exec_candidate')
 AND NOT rolcanlogin AND NOT rolsuper AND NOT rolbypassrls AND NOT rolinherit AND NOT rolcreaterole AND NOT rolcreatedb AND NOT rolreplication)<>4
 OR (SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='ai_platform' AND c.relname IN ('ccr_capture_grants','ccr_conversation_records') AND c.relrowsecurity AND c.relforcerowsecurity)<>2
 OR EXISTS (SELECT 1 FROM ai_platform.ccr_capture_grants)
 OR EXISTS (SELECT 1 FROM ai_platform.ccr_conversation_records)
 THEN RAISE EXCEPTION 'CCR staging final invariant failed'; END IF;
END $$;
DO $$ DECLARE r text; f record; t text;
BEGIN
 FOR r IN SELECT unnest(ARRAY['anon','authenticated','service_role','authenticator','ccr_dev_runtime','ccr_dev_lifecycle']) LOOP
  FOREACH t IN ARRAY ARRAY['ai_platform.ccr_capture_grants','ai_platform.ccr_conversation_records'] LOOP
   IF has_table_privilege(r,t,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') OR has_any_column_privilege(r,t,'SELECT,INSERT,UPDATE,REFERENCES') THEN RAISE EXCEPTION 'CCR unexpected direct access'; END IF;
  END LOOP;
  FOR f IN SELECT p.oid,p.proname FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='ai_platform' AND p.proname IN ('ccr_capture_candidate','ccr_read_candidate','ccr_claim_candidate','ccr_subject_candidate','ccr_issue_grant_candidate','ccr_lifecycle_candidate','ccr_lifecycle_readback_candidate') LOOP
   IF has_function_privilege(r,f.oid,'EXECUTE') IS DISTINCT FROM ((r='ccr_dev_runtime' AND f.proname IN ('ccr_capture_candidate','ccr_read_candidate')) OR (r='ccr_dev_lifecycle' AND f.proname IN ('ccr_issue_grant_candidate','ccr_lifecycle_candidate','ccr_lifecycle_readback_candidate'))) THEN RAISE EXCEPTION 'CCR unexpected RPC access'; END IF;
  END LOOP;
 END LOOP;
 IF has_schema_privilege('ccr_runtime_exec_candidate','ai_platform','CREATE') OR has_schema_privilege('ccr_lifecycle_exec_candidate','ai_platform','CREATE') THEN RAISE EXCEPTION 'CCR CREATE not revoked'; END IF;
END $$;
DO $$ BEGIN
 IF EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
 CROSS JOIN LATERAL aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a
 LEFT JOIN pg_roles r ON r.oid=a.grantee
 WHERE n.nspname='ai_platform' AND p.proname IN ('ccr_capture_candidate','ccr_read_candidate','ccr_claim_candidate','ccr_subject_candidate','ccr_issue_grant_candidate','ccr_lifecycle_candidate','ccr_lifecycle_readback_candidate')
 AND a.grantee<>p.proowner AND NOT (NOT a.is_grantable AND coalesce(
 (p.proname IN ('ccr_capture_candidate','ccr_read_candidate') AND r.rolname='ccr_dev_runtime')
 OR (p.proname IN ('ccr_issue_grant_candidate','ccr_lifecycle_candidate','ccr_lifecycle_readback_candidate') AND r.rolname='ccr_dev_lifecycle')
 OR (p.proname IN ('ccr_claim_candidate','ccr_subject_candidate') AND r.rolname IN ('ccr_runtime_exec_candidate','ccr_lifecycle_exec_candidate')),false)))
 THEN RAISE EXCEPTION 'CCR unexpected function ACL'; END IF;
END $$;
COMMIT;
