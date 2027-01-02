-- ISOLATED QA ONLY. Not a migration or active runtime authorization.
-- Run after the exact existing AI Task bridge registry schema in disposable PG17.
-- Trusted supervisor supplies expected binding from authoritative context, never a worker request.
CREATE SCHEMA sop_entry_qa;
CREATE FUNCTION sop_entry_qa.record_entry(p_job uuid, p_expected jsonb, p_fingerprint text)
RETURNS text LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $$
DECLARE j ai_task_bridge.jobs%ROWTYPE; a ai_task_bridge.job_events%ROWTYPE;
  r ai_task_bridge.job_events%ROWTYPE; k ai_task_bridge.job_events%ROWTYPE;
  eid text; inserted uuid; expected_receipt jsonb;
BEGIN
  IF p_expected IS NULL OR jsonb_typeof(p_expected) <> 'object' OR
     p_expected->>'environment' IS DISTINCT FROM 'CST-DEV' OR
     p_expected->>'policyVersion' IS DISTINCT FROM '1.2.2' OR
     p_expected->>'policyCommit' IS DISTINCT FROM 'ba367396384838cf99d226d2b68236f690011170' OR
     p_expected->>'scope' IS DISTINCT FROM 'SOP_READ_JOB_START_QA' OR
     COALESCE(p_expected->>'phase','') NOT IN ('start','resume','handoff') OR
     COALESCE(p_expected->>'jobId','') <> p_job::text OR
     COALESCE(p_expected->>'eventId','') !~ '^qa-[a-zA-Z0-9._-]{1,80}$' OR
     COALESCE(p_expected->>'baseSha','') !~ '^[a-f0-9]{40}$' OR
     COALESCE(p_expected->>'projectGuidanceBlob','') !~ '^[a-f0-9]{40}$' OR
     COALESCE(p_expected->>'checkpointRef','') = '' OR
     COALESCE(p_expected->>'executorId','') = '' OR
     p_expected ? 'fingerprint' OR COALESCE(p_fingerprint,'') !~ '^[a-f0-9]{64}$' THEN
    RETURN 'SOP_ENTRY_SCOPE_DENIED';
  END IF;
  eid:=p_expected->>'eventId';
  -- Row lock serializes entry evidence with a lease replacement using the existing job row.
  SELECT * INTO j FROM ai_task_bridge.jobs WHERE id=p_job FOR UPDATE;
  IF NOT FOUND OR j.external_id IS DISTINCT FROM 'sop-job-entry-qa:'||p_job::text OR
     j.idempotency_key IS DISTINCT FROM 'sop-job-entry-qa:'||p_job::text OR j.source<>'AI_CORE' OR
     j.status<>'RUNNING' OR j.owner IS DISTINCT FROM p_expected->>'executorId' OR
     j.lease_token IS NULL OR j.lease_token::text IS DISTINCT FROM p_expected->>'leaseToken' OR
     j.lease_until IS NULL OR j.lease_until<=clock_timestamp() THEN
    RETURN 'SOP_ENTRY_JOB_OR_LEASE_DENIED';
  END IF;
  -- Read after locking; never trust generic worker claims or receipt declarations.
  SELECT * INTO a FROM ai_task_bridge.job_events WHERE job_id=p_job AND event_id='sop-read-assignment:'||eid
    AND kind='SOP_READ_QA_ASSIGNMENT' AND sender='sop-qa-authority';
  SELECT * INTO r FROM ai_task_bridge.job_events WHERE job_id=p_job AND event_id='sop-read-verified:'||eid
    AND kind='SOP_READ_QA_VERIFIED' AND sender='sop-qa-authority';
  SELECT * INTO k FROM ai_task_bridge.job_events WHERE job_id=p_job AND event_id='sop-read-ack:'||eid
    AND kind='SOP_READ_QA_INDEPENDENT_ACK' AND sender='sop-qa-independent-receiver';
  expected_receipt:=p_expected||jsonb_build_object('fingerprint',p_fingerprint);
  IF a.id IS NULL OR r.id IS NULL OR k.id IS NULL OR a.payload IS DISTINCT FROM p_expected OR
     r.payload IS DISTINCT FROM expected_receipt OR k.payload IS DISTINCT FROM expected_receipt OR
     NOT (a.received_at<=r.received_at AND r.received_at<=k.received_at AND k.received_at<=clock_timestamp()) OR
     j.lease_until<=clock_timestamp() THEN RETURN 'SOP_ENTRY_RECEIPT_DENIED'; END IF;
  -- Record evidence, not authorization. Production must execute its existing
  -- authorized start transition under the same transaction/lock; this QA
  -- function has no execution callback, grant issuance or business status write.
  INSERT INTO ai_task_bridge.job_events(job_id,event_id,kind,sender,payload)
    VALUES(p_job,'sop-read-entry:'||eid,'SOP_READ_QA_ENTRY_VERIFIED','sop-qa-entry-gate',expected_receipt)
    ON CONFLICT(event_id) DO NOTHING RETURNING id INTO inserted;
  IF inserted IS NULL THEN RETURN 'SOP_ENTRY_ALREADY_CONSUMED_OR_COLLISION'; END IF;
  RETURN 'SOP_ENTRY_LEDGER_MATCH_NOT_EXECUTION_AUTHORITY';
END $$;
REVOKE ALL ON FUNCTION sop_entry_qa.record_entry(uuid,jsonb,text) FROM PUBLIC;
