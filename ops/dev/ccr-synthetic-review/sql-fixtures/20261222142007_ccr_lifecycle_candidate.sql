-- SOURCE-ONLY DEV candidate; separate role provisioning and actual migration not authorized.
BEGIN;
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
 USING(owner_auth_id=(SELECT auth.uid()));
CREATE POLICY ccr_lifecycle_grant_insert ON ai_platform.ccr_capture_grants FOR INSERT TO ccr_dev_lifecycle
 WITH CHECK(owner_auth_id=(SELECT auth.uid()) AND revoked_at IS NULL AND record_allowed AND read_allowed
 AND granted_at<=clock_timestamp() AND expires_at>clock_timestamp() AND expires_at<=granted_at+interval '720 hours'
 AND (topic='GENERAL' OR project_opt_in));
CREATE POLICY ccr_lifecycle_grant_revoke ON ai_platform.ccr_capture_grants FOR UPDATE TO ccr_dev_lifecycle
 USING(owner_auth_id=(SELECT auth.uid()) AND revoked_at IS NULL)
 WITH CHECK(owner_auth_id=(SELECT auth.uid()) AND revoked_at IS NOT NULL);
CREATE POLICY ccr_lifecycle_record_select ON ai_platform.ccr_conversation_records FOR SELECT TO ccr_dev_lifecycle
 USING(owner_auth_id=(SELECT auth.uid()));
CREATE POLICY ccr_lifecycle_record_scrub ON ai_platform.ccr_conversation_records FOR UPDATE TO ccr_dev_lifecycle
 USING(owner_auth_id=(SELECT auth.uid()) AND deleted_at IS NULL AND
 (expires_at<=clock_timestamp() OR EXISTS (SELECT 1 FROM ai_platform.ccr_capture_grants g
  WHERE g.consent_id=ccr_conversation_records.consent_id AND (g.revoked_at IS NOT NULL OR g.expires_at<=clock_timestamp()))))
 WITH CHECK(owner_auth_id=(SELECT auth.uid()) AND deleted_at IS NOT NULL AND summary IS NULL AND review_digest IS NULL AND fingerprint IS NULL);
CREATE POLICY ccr_lifecycle_record_purge ON ai_platform.ccr_conversation_records FOR DELETE TO ccr_dev_lifecycle
 USING(owner_auth_id=(SELECT auth.uid()) AND deleted_at IS NOT NULL
   AND event_issued_at<clock_timestamp()-interval '24 hours');
-- Important: real proof of scope and approval comes from trusted verified server adapter, not this RPC.
CREATE FUNCTION ai_platform.ccr_issue_grant_candidate(p_consent text,p_owner text,p_company text,p_project text,
 p_topic text,p_policy text,p_approval text,p_opt_in boolean,p_expires timestamptz,p_valid_until timestamptz)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $$
DECLARE g ai_platform.ccr_capture_grants%ROWTYPE; t timestamptz; inserted boolean;
BEGIN
 IF current_user<>'ccr_dev_lifecycle' OR auth.uid() IS NULL OR p_consent IS NULL OR p_valid_until IS NULL
 THEN RETURN jsonb_build_object('status','denied'); END IF;
 PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_consent,0));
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
-- One grant/scope per call. No global scan or automatic scheduler.
CREATE FUNCTION ai_platform.ccr_lifecycle_candidate(p_action text,p_consent text,p_owner text,p_company text,p_project text,p_valid_until timestamptz)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $$
DECLARE g ai_platform.ccr_capture_grants%ROWTYPE; t timestamptz; scrubbed integer; purged integer; revoked boolean;
BEGIN
 IF current_user<>'ccr_dev_lifecycle' OR auth.uid() IS NULL OR p_consent IS NULL OR p_valid_until IS NULL
 OR p_action IS NULL OR p_action NOT IN ('REVOKE','PURGE_EXPIRED')
 THEN RETURN jsonb_build_object('status','denied'); END IF;
 PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_consent,0));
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
-- Independent post-transaction administrative state readback, metadata only.
CREATE FUNCTION ai_platform.ccr_lifecycle_readback_candidate(p_consent text,p_owner text,p_company text,p_project text,p_valid_until timestamptz)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $$
DECLARE g ai_platform.ccr_capture_grants%ROWTYPE; t timestamptz; active_count bigint; pending_scrub bigint; pending_purge bigint;
BEGIN
 IF current_user<>'ccr_dev_lifecycle' OR auth.uid() IS NULL OR p_consent IS NULL OR p_valid_until IS NULL
 THEN RETURN NULL; END IF;
 PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_consent,0));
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
REVOKE ALL ON FUNCTION ai_platform.ccr_issue_grant_candidate(text,text,text,text,text,text,text,boolean,timestamptz,timestamptz),
 ai_platform.ccr_lifecycle_candidate(text,text,text,text,text,timestamptz),
 ai_platform.ccr_lifecycle_readback_candidate(text,text,text,text,timestamptz) FROM PUBLIC,anon,authenticated,service_role,ccr_dev_runtime;
GRANT EXECUTE ON FUNCTION ai_platform.ccr_issue_grant_candidate(text,text,text,text,text,text,text,boolean,timestamptz,timestamptz),
 ai_platform.ccr_lifecycle_candidate(text,text,text,text,text,timestamptz),
 ai_platform.ccr_lifecycle_readback_candidate(text,text,text,text,timestamptz) TO ccr_dev_lifecycle;
COMMIT;
