-- SOURCE ONLY; two existing candidate tables, no live authorization.
-- Require a trusted PostgREST JWT verifier and independently reviewed CCR broker.
-- No caller, even a CCR JWT role, may access raw tables. Only two NOLOGIN
-- function execution roles with FORCE RLS and narrowly enumerated grants.
BEGIN;
CREATE ROLE ccr_runtime_exec_candidate NOLOGIN NOINHERIT NOSUPERUSER NOBYPASSRLS NOCREATEROLE NOCREATEDB NOREPLICATION;
CREATE ROLE ccr_lifecycle_exec_candidate NOLOGIN NOINHERIT NOSUPERUSER NOBYPASSRLS NOCREATEROLE NOCREATEDB NOREPLICATION;
GRANT USAGE ON SCHEMA ai_platform,auth TO ccr_runtime_exec_candidate,ccr_lifecycle_exec_candidate;
GRANT EXECUTE ON FUNCTION auth.uid() TO ccr_runtime_exec_candidate,ccr_lifecycle_exec_candidate;
-- No membership is granted. Function ownership requires CREATE only during migration.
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
 RETURN coalesce(current_setting('role',true)=p_role
   AND c->>'role'=p_role AND c->>'sub'=auth.uid()::text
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
  IF current_user <> 'ccr_runtime_exec_candidate' OR auth.uid() IS NULL OR p_record IS NULL OR p_record->>'consentId' IS NULL OR p_record->>'expiresAt' IS NULL THEN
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
ALTER FUNCTION ai_platform.ccr_capture_candidate(jsonb,timestamptz,boolean,text,timestamptz) OWNER TO ccr_runtime_exec_candidate;
REVOKE ALL ON FUNCTION ai_platform.ccr_capture_candidate(jsonb,timestamptz,boolean,text,timestamptz) FROM PUBLIC,anon,authenticated,service_role,ccr_dev_runtime,ccr_dev_lifecycle;
GRANT EXECUTE ON FUNCTION ai_platform.ccr_capture_candidate(jsonb,timestamptz,boolean,text,timestamptz) TO ccr_dev_runtime;
CREATE OR REPLACE FUNCTION ai_platform.ccr_read_candidate(p_event_id uuid,p_owner_id text,p_company_id text,p_project_id text,
  p_task_id text,p_consent_id text,p_policy_version text,p_valid_until timestamptz)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE r ai_platform.ccr_conversation_records%ROWTYPE; t timestamptz;
BEGIN
  IF (ai_platform.ccr_claim_candidate('ccr_dev_runtime','READ',jsonb_build_object('ownerId',p_owner_id, 'companyId',p_company_id, 'projectId',p_project_id, 'consentId',p_consent_id, 'policyVersion',p_policy_version, 'eventId',p_event_id::text, 'taskId',p_task_id))) IS DISTINCT FROM TRUE THEN RETURN NULL; END IF;
  IF current_user <> 'ccr_runtime_exec_candidate' OR auth.uid() IS NULL THEN RETURN NULL; END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_consent_id,0));
  -- Revalidate the signed authorization after the lock wait; the request deadline alone is not authority.
  IF (ai_platform.ccr_claim_candidate('ccr_dev_runtime','READ',jsonb_build_object('ownerId',p_owner_id, 'companyId',p_company_id, 'projectId',p_project_id, 'consentId',p_consent_id, 'policyVersion',p_policy_version, 'eventId',p_event_id::text, 'taskId',p_task_id))) IS DISTINCT FROM TRUE THEN RETURN NULL; END IF;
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
ALTER FUNCTION ai_platform.ccr_read_candidate(uuid,text,text,text,text,text,text,timestamptz) OWNER TO ccr_runtime_exec_candidate;
REVOKE ALL ON FUNCTION ai_platform.ccr_read_candidate(uuid,text,text,text,text,text,text,timestamptz) FROM PUBLIC,anon,authenticated,service_role,ccr_dev_runtime,ccr_dev_lifecycle;
GRANT EXECUTE ON FUNCTION ai_platform.ccr_read_candidate(uuid,text,text,text,text,text,text,timestamptz) TO ccr_dev_runtime;
CREATE OR REPLACE FUNCTION ai_platform.ccr_issue_grant_candidate(p_consent text,p_owner text,p_company text,p_project text,
 p_topic text,p_policy text,p_approval text,p_opt_in boolean,p_expires timestamptz,p_valid_until timestamptz)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE g ai_platform.ccr_capture_grants%ROWTYPE; t timestamptz; inserted boolean;
BEGIN
  IF (ai_platform.ccr_claim_candidate('ccr_dev_lifecycle','ISSUE',jsonb_build_object('ownerId',p_owner, 'companyId',p_company, 'projectId',p_project, 'consentId',p_consent, 'topic',p_topic, 'policyVersion',p_policy, 'approvalRef',p_approval, 'optIn',p_opt_in, 'expiresAt',(extract(epoch from p_expires)*1000)::bigint))) IS DISTINCT FROM TRUE THEN RETURN jsonb_build_object('status','denied'); END IF;
 IF current_user <> 'ccr_lifecycle_exec_candidate' OR auth.uid() IS NULL OR p_consent IS NULL OR p_valid_until IS NULL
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
 VALUES(p_consent,auth.uid(),p_owner,p_company,p_project,p_topic,p_policy,true,true,p_opt_in,p_approval,t,p_expires)
 ON CONFLICT DO NOTHING RETURNING * INTO g;
 inserted:=FOUND;
 IF NOT inserted THEN
  SELECT * INTO g FROM ai_platform.ccr_capture_grants WHERE consent_id=p_consent AND owner_auth_id=auth.uid();
  IF NOT FOUND OR g.revoked_at IS NOT NULL OR g.expires_at<=t
   OR g.owner_id IS DISTINCT FROM p_owner OR g.company_id IS DISTINCT FROM p_company OR g.project_id IS DISTINCT FROM p_project
   OR g.topic IS DISTINCT FROM p_topic OR g.policy_version IS DISTINCT FROM p_policy OR g.approval_ref IS DISTINCT FROM p_approval
   OR g.project_opt_in IS DISTINCT FROM p_opt_in OR g.expires_at IS DISTINCT FROM p_expires
  THEN RETURN jsonb_build_object('status','conflict'); END IF;
 END IF;
 RETURN jsonb_build_object('status',CASE WHEN inserted THEN 'issued' ELSE 'existing' END,
 'consentId',g.consent_id,'expiresAt',g.expires_at);
END $$;
ALTER FUNCTION ai_platform.ccr_issue_grant_candidate(text,text,text,text,text,text,text,boolean,timestamptz,timestamptz) OWNER TO ccr_lifecycle_exec_candidate;
REVOKE ALL ON FUNCTION ai_platform.ccr_issue_grant_candidate(text,text,text,text,text,text,text,boolean,timestamptz,timestamptz) FROM PUBLIC,anon,authenticated,service_role,ccr_dev_runtime,ccr_dev_lifecycle;
GRANT EXECUTE ON FUNCTION ai_platform.ccr_issue_grant_candidate(text,text,text,text,text,text,text,boolean,timestamptz,timestamptz) TO ccr_dev_lifecycle;
CREATE OR REPLACE FUNCTION ai_platform.ccr_lifecycle_candidate(p_action text,p_consent text,p_owner text,p_company text,p_project text,p_valid_until timestamptz)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE g ai_platform.ccr_capture_grants%ROWTYPE; t timestamptz; scrubbed integer; purged integer; revoked boolean;
BEGIN
  IF (ai_platform.ccr_claim_candidate('ccr_dev_lifecycle',p_action,jsonb_build_object('ownerId',p_owner, 'companyId',p_company, 'projectId',p_project, 'consentId',p_consent))) IS DISTINCT FROM TRUE THEN RETURN jsonb_build_object('status','denied'); END IF;
 IF current_user <> 'ccr_lifecycle_exec_candidate' OR auth.uid() IS NULL OR p_consent IS NULL OR p_valid_until IS NULL
 OR p_action IS NULL OR p_action NOT IN ('REVOKE','PURGE_EXPIRED')
 THEN RETURN jsonb_build_object('status','denied'); END IF;
 PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_consent,0));
  -- Revalidate the signed authorization after the lock wait; the request deadline alone is not authority.
  IF (ai_platform.ccr_claim_candidate('ccr_dev_lifecycle',p_action,jsonb_build_object('ownerId',p_owner, 'companyId',p_company, 'projectId',p_project, 'consentId',p_consent))) IS DISTINCT FROM TRUE THEN RETURN jsonb_build_object('status','denied'); END IF;
 t:=clock_timestamp();
 IF p_valid_until<=t OR p_valid_until>t+interval '60 seconds' THEN RETURN jsonb_build_object('status','denied'); END IF;
 SELECT * INTO g FROM ai_platform.ccr_capture_grants WHERE consent_id=p_consent AND owner_auth_id=auth.uid()
 AND owner_id=p_owner AND company_id=p_company AND project_id=p_project;
 IF NOT FOUND THEN RETURN jsonb_build_object('status','denied'); END IF;
 IF p_action='REVOKE' AND g.revoked_at IS NULL THEN
  UPDATE ai_platform.ccr_capture_grants SET revoked_at=t WHERE consent_id=p_consent;
  revoked:=FOUND;
  IF NOT revoked THEN RAISE EXCEPTION 'CCR revoke not verified'; END IF;
 END IF;
 UPDATE ai_platform.ccr_conversation_records SET deleted_at=t,summary=NULL,review_digest=NULL,fingerprint=NULL
 WHERE consent_id=p_consent AND owner_auth_id=auth.uid() AND owner_id=p_owner AND company_id=p_company AND project_id=p_project
 AND deleted_at IS NULL AND (p_action='REVOKE' OR g.revoked_at IS NOT NULL OR g.expires_at<=t OR expires_at<=t);
 GET DIAGNOSTICS scrubbed=ROW_COUNT;
 DELETE FROM ai_platform.ccr_conversation_records WHERE consent_id=p_consent AND owner_auth_id=auth.uid()
 AND owner_id=p_owner AND company_id=p_company AND project_id=p_project
 AND deleted_at IS NOT NULL AND event_issued_at<t-interval '24 hours';
 GET DIAGNOSTICS purged=ROW_COUNT;
 RETURN jsonb_build_object('status','applied','consentId',p_consent,'action',p_action,'scrubbed',scrubbed,'purged',purged);
END $$;
ALTER FUNCTION ai_platform.ccr_lifecycle_candidate(text,text,text,text,text,timestamptz) OWNER TO ccr_lifecycle_exec_candidate;
REVOKE ALL ON FUNCTION ai_platform.ccr_lifecycle_candidate(text,text,text,text,text,timestamptz) FROM PUBLIC,anon,authenticated,service_role,ccr_dev_runtime,ccr_dev_lifecycle;
GRANT EXECUTE ON FUNCTION ai_platform.ccr_lifecycle_candidate(text,text,text,text,text,timestamptz) TO ccr_dev_lifecycle;
CREATE OR REPLACE FUNCTION ai_platform.ccr_lifecycle_readback_candidate(p_consent text,p_owner text,p_company text,p_project text,p_valid_until timestamptz)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE g ai_platform.ccr_capture_grants%ROWTYPE; t timestamptz; active_count bigint; pending_scrub bigint; pending_purge bigint;
BEGIN
  IF (ai_platform.ccr_claim_candidate('ccr_dev_lifecycle','LIFECYCLE_READ',jsonb_build_object('ownerId',p_owner, 'companyId',p_company, 'projectId',p_project, 'consentId',p_consent))) IS DISTINCT FROM TRUE THEN RETURN NULL; END IF;
 IF current_user <> 'ccr_lifecycle_exec_candidate' OR auth.uid() IS NULL OR p_consent IS NULL OR p_valid_until IS NULL
 THEN RETURN NULL; END IF;
 PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_consent,0));
  -- Revalidate the signed authorization after the lock wait; the request deadline alone is not authority.
  IF (ai_platform.ccr_claim_candidate('ccr_dev_lifecycle','LIFECYCLE_READ',jsonb_build_object('ownerId',p_owner, 'companyId',p_company, 'projectId',p_project, 'consentId',p_consent))) IS DISTINCT FROM TRUE THEN RETURN NULL; END IF;
 t:=clock_timestamp();
 IF p_valid_until<=t OR p_valid_until>t+interval '60 seconds' THEN RETURN NULL; END IF;
 SELECT * INTO g FROM ai_platform.ccr_capture_grants WHERE consent_id=p_consent AND owner_auth_id=auth.uid()
 AND owner_id=p_owner AND company_id=p_company AND project_id=p_project;
 IF NOT FOUND THEN RETURN NULL; END IF;
 SELECT count(*) FILTER(WHERE deleted_at IS NULL),
  count(*) FILTER(WHERE deleted_at IS NULL AND (g.revoked_at IS NOT NULL OR g.expires_at<=t OR expires_at<=t)),
  count(*) FILTER(WHERE deleted_at IS NOT NULL AND event_issued_at<t-interval '24 hours')
 INTO active_count,pending_scrub,pending_purge FROM ai_platform.ccr_conversation_records
 WHERE consent_id=p_consent AND owner_auth_id=auth.uid() AND owner_id=p_owner AND company_id=p_company AND project_id=p_project;
 RETURN jsonb_build_object('consentId',g.consent_id,'topic',g.topic,'policyVersion',g.policy_version,
 'approvalRef',g.approval_ref,'optIn',g.project_opt_in,'recordAllowed',g.record_allowed,'readAllowed',g.read_allowed,
 'expiresAt',g.expires_at,'revoked',g.revoked_at IS NOT NULL,'activeCount',active_count,'pendingScrub',pending_scrub,'pendingPurge',pending_purge);
END $$;
ALTER FUNCTION ai_platform.ccr_lifecycle_readback_candidate(text,text,text,text,timestamptz) OWNER TO ccr_lifecycle_exec_candidate;
REVOKE ALL ON FUNCTION ai_platform.ccr_lifecycle_readback_candidate(text,text,text,text,timestamptz) FROM PUBLIC,anon,authenticated,service_role,ccr_dev_runtime,ccr_dev_lifecycle;
GRANT EXECUTE ON FUNCTION ai_platform.ccr_lifecycle_readback_candidate(text,text,text,text,timestamptz) TO ccr_dev_lifecycle;

REVOKE CREATE ON SCHEMA ai_platform FROM ccr_runtime_exec_candidate,ccr_lifecycle_exec_candidate;
-- Runtime caller never obtains the executor identity or direct table privileges.
DO $$
BEGIN
 IF EXISTS (SELECT 1 FROM pg_auth_members m JOIN pg_roles r ON r.oid=m.roleid OR r.oid=m.member
  WHERE r.rolname IN ('ccr_runtime_exec_candidate','ccr_lifecycle_exec_candidate')) THEN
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
COMMIT;
