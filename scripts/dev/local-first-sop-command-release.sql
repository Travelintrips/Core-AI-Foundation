-- Isolated synthetic QA transaction only; never install in shared runtime.
-- Existing authorization/claim and independent native receipt are separate facts.
CREATE FUNCTION sop_entry_qa.release_core_command(p_job uuid,p_command uuid,p_expected jsonb,p_fingerprint text)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $$
DECLARE j ai_task_bridge.jobs%ROWTYPE; c ai_platform.ai_coding_bridge_commands%ROWTYPE;
  checked text; expiry timestamptz; release_marker jsonb; n int;
BEGIN
  IF p_expected IS NULL OR p_expected->>'scope' IS DISTINCT FROM 'SOP_READ_JOB_START_QA' OR
     p_expected->>'coreCommandId' IS DISTINCT FROM p_command::text OR
     p_expected->>'jobId' IS DISTINCT FROM p_job::text THEN
     RETURN jsonb_build_object('released',false,'reason','CORE_RELEASE_SCOPE_DENIED'); END IF;
  -- All participants must use consistent lock order: Hub job, then Core command.
  SELECT * INTO j FROM ai_task_bridge.jobs WHERE id=p_job FOR UPDATE;
  IF NOT FOUND OR j.external_id IS DISTINCT FROM 'sop-job-entry-qa:'||p_job::text OR
     j.status<>'RUNNING' OR j.lease_until IS NULL OR j.lease_until<=clock_timestamp() OR
     j.lease_token IS NULL OR j.lease_token::text IS DISTINCT FROM p_expected->>'leaseToken' THEN
     RETURN jsonb_build_object('released',false,'reason','CORE_RELEASE_HUB_LEASE_DENIED'); END IF;
  SELECT * INTO c FROM ai_platform.ai_coding_bridge_commands WHERE id=p_command FOR UPDATE;
  IF NOT FOUND OR c.external_command_id IS DISTINCT FROM 'sop-command-entry-qa:'||p_command::text OR
     c.source<>'chatgpt' OR c.command_type<>'INSTRUCTION' OR c.status<>'PROCESSING' OR
     c.instruction<>'QA_NOOP_READ_ONLY' OR
     c.authority_json IS DISTINCT FROM '{"approvedActions":["read"],"scope":"SOP_READ_COMMAND_RELEASE_QA_ONLY"}'::jsonb OR
     c.metadata_json->>'qaHubJobId' IS DISTINCT FROM p_job::text OR
     c.metadata_json->>'assignedClientId' IS DISTINCT FROM p_expected->>'executorId' OR
     c.metadata_json->>'claimedBy' IS DISTINCT FROM p_expected->>'executorId' OR
     c.metadata_json->>'claimToken' IS DISTINCT FROM p_expected->>'coreClaimToken' OR
     COALESCE(p_expected->>'coreClaimToken','') !~ '^[a-f0-9-]{36}$' THEN
     RETURN jsonb_build_object('released',false,'reason','CORE_RELEASE_CLAIM_OR_AUTHORITY_DENIED'); END IF;
  BEGIN expiry:=(c.metadata_json->>'claimLeaseExpiresAt')::timestamptz;
  EXCEPTION WHEN invalid_datetime_format OR datetime_field_overflow THEN
    RETURN jsonb_build_object('released',false,'reason','CORE_RELEASE_CLAIM_EXPIRY_DENIED'); END;
  IF expiry IS NULL OR NOT isfinite(expiry) OR expiry<=clock_timestamp() THEN
     RETURN jsonb_build_object('released',false,'reason','CORE_RELEASE_CLAIM_EXPIRY_DENIED'); END IF;
  -- No second release, even with another event ID on the same Core claim.
  IF c.metadata_json #>> '{sopReadReleaseQa,coreClaimToken}' = p_expected->>'coreClaimToken' THEN
     RETURN jsonb_build_object('released',false,'reason','CORE_RELEASE_ALREADY_CONSUMED'); END IF;
  checked:=sop_entry_qa.record_entry(p_job,p_expected,p_fingerprint);
  IF checked<>'SOP_ENTRY_LEDGER_MATCH_NOT_EXECUTION_AUTHORITY' THEN
     RETURN jsonb_build_object('released',false,'reason',checked); END IF;
  -- A failing postcheck must abort the transaction, rolling back entry evidence.
  IF expiry<=clock_timestamp() OR j.lease_until<=clock_timestamp() THEN
     RAISE EXCEPTION 'CORE_RELEASE_LEASE_EXPIRED_ROLLBACK'; END IF;
  release_marker:=jsonb_build_object('eventId',p_expected->>'eventId','policyCommit',p_expected->>'policyCommit',
    'coreClaimToken',p_expected->>'coreClaimToken','hubLeaseToken',p_expected->>'leaseToken',
    'fingerprint',p_fingerprint,'phase',p_expected->>'phase');
  UPDATE ai_platform.ai_coding_bridge_commands SET metadata_json=metadata_json||jsonb_build_object('sopReadReleaseQa',release_marker)
    WHERE id=p_command AND status='PROCESSING' AND metadata_json->>'claimToken'=p_expected->>'coreClaimToken';
  GET DIAGNOSTICS n=ROW_COUNT;
  IF n<>1 THEN RAISE EXCEPTION 'CORE_RELEASE_WRITE_ROLLBACK'; END IF;
  -- ONLY a fixed synthetic read-only no-op payload may leave this fixture.
  -- No actual command dispatch, no model call, no authority change.
  RETURN jsonb_build_object('released',true,'instruction',c.instruction,'eventId',p_expected->>'eventId');
END $$;
REVOKE ALL ON FUNCTION sop_entry_qa.release_core_command(uuid,uuid,jsonb,text) FROM PUBLIC;
