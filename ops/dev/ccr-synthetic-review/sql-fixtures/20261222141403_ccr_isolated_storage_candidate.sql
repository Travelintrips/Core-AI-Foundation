-- SOURCE-ONLY CANDIDATE. Never apply to active CST-DEV/PROD without separate approval.
-- Prerequisites: separately approved trusted backend JWT role, auth.uid(), schema USAGE.
-- No role creation, schema exposure, public API grants, job/ledger changes or credentials.
BEGIN;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='ccr_dev_runtime' AND NOT rolsuper AND NOT rolbypassrls AND NOT rolcanlogin AND NOT rolinherit AND NOT rolcreaterole AND NOT rolcreatedb AND NOT rolreplication)
    OR EXISTS (SELECT 1 FROM pg_auth_members m JOIN pg_roles r ON r.oid=m.member WHERE r.rolname='ccr_dev_runtime')
    OR to_regprocedure('auth.uid()') IS NULL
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
  USING (owner_auth_id = (SELECT auth.uid()) AND revoked_at IS NULL AND granted_at <= statement_timestamp() AND expires_at > statement_timestamp());
CREATE POLICY ccr_record_read ON ai_platform.ccr_conversation_records FOR SELECT TO ccr_dev_runtime
  USING (owner_auth_id = (SELECT auth.uid()) AND deleted_at IS NULL AND expires_at > statement_timestamp()
    AND EXISTS (SELECT 1 FROM ai_platform.ccr_capture_grants g WHERE g.consent_id=ccr_conversation_records.consent_id
      AND g.owner_auth_id=ccr_conversation_records.owner_auth_id AND g.owner_id=ccr_conversation_records.owner_id
      AND g.company_id=ccr_conversation_records.company_id AND g.project_id=ccr_conversation_records.project_id
      AND g.topic=ccr_conversation_records.topic AND g.policy_version=ccr_conversation_records.policy_version AND g.read_allowed));
CREATE POLICY ccr_record_insert ON ai_platform.ccr_conversation_records FOR INSERT TO ccr_dev_runtime
  WITH CHECK (owner_auth_id = (SELECT auth.uid()) AND deleted_at IS NULL AND created_at <= clock_timestamp()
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
  IF current_user <> 'ccr_dev_runtime' OR auth.uid() IS NULL OR p_record IS NULL OR p_record->>'consentId' IS NULL OR p_record->>'expiresAt' IS NULL THEN
    RETURN jsonb_build_object('status','denied');
  END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_record->>'consentId', 0));
  t := clock_timestamp();
  IF p_valid_until IS NULL OR p_valid_until <= t OR p_valid_until > t + interval '60 seconds'
    OR p_event_issued_at IS NULL OR p_event_issued_at > t OR p_event_issued_at < t-interval '24 hours'
  THEN RETURN jsonb_build_object('status','denied'); END IF;
  SELECT * INTO g FROM ai_platform.ccr_capture_grants WHERE consent_id=p_record->>'consentId'
    AND owner_auth_id=auth.uid() AND owner_id=p_record->>'ownerId' AND company_id=p_record->>'companyId'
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
  IF current_user <> 'ccr_dev_runtime' OR auth.uid() IS NULL THEN RETURN NULL; END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_consent_id,0));
  t:=clock_timestamp();
  IF p_valid_until IS NULL OR p_valid_until<=t OR p_valid_until>t+interval '60 seconds' THEN RETURN NULL; END IF;
  SELECT rec.* INTO r FROM ai_platform.ccr_conversation_records rec JOIN ai_platform.ccr_capture_grants g
    ON g.consent_id=rec.consent_id
    WHERE rec.owner_auth_id=auth.uid() AND rec.owner_id=p_owner_id AND rec.company_id=p_company_id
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
COMMIT;
