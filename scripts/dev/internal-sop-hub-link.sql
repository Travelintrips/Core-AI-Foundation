-- Disposable extension of approved #2045 fixture, using actual Hub registry schema.
-- No active migrations, grant changes, recovery or worker operations.
CREATE ROLE sop_internal_hub_assigner NOLOGIN NOSUPERUSER NOBYPASSRLS;
CREATE ROLE sop_internal_hub_verifier NOLOGIN NOSUPERUSER NOBYPASSRLS;
CREATE ROLE sop_internal_hub_receiver NOLOGIN NOSUPERUSER NOBYPASSRLS;
REVOKE INSERT ON sop_internal_qa.receipts FROM sop_internal_verifier;
REVOKE INSERT(job_id,worker_id,attempt,sop_version,source_commit,source_blob) ON sop_internal_qa.receipts FROM sop_internal_verifier;
GRANT USAGE ON SCHEMA ai_task_bridge TO sop_internal_gate,sop_internal_hub_assigner,sop_internal_hub_verifier,sop_internal_hub_receiver;
GRANT USAGE ON SCHEMA sop_entry_qa TO sop_internal_gate;
GRANT EXECUTE ON FUNCTION sop_entry_qa.record_entry(uuid,jsonb,text) TO sop_internal_gate;
GRANT SELECT,UPDATE(lease_until) ON ai_task_bridge.jobs TO sop_internal_gate;
GRANT SELECT,INSERT(job_id,event_id,kind,sender,payload) ON ai_task_bridge.job_events TO sop_internal_gate;
CREATE POLICY internal_link_job_read ON ai_task_bridge.jobs FOR SELECT TO sop_internal_gate,
 sop_internal_hub_assigner,sop_internal_hub_verifier,sop_internal_hub_receiver
 USING(id='10000000-0000-4000-8000-000000000091' AND source='AI_CORE' AND external_id='sop-job-entry-qa:'||id::text AND idempotency_key=external_id);
CREATE POLICY internal_link_job_lock ON ai_task_bridge.jobs FOR UPDATE TO sop_internal_gate
 USING(id='10000000-0000-4000-8000-000000000091' AND source='AI_CORE' AND external_id='sop-job-entry-qa:'||id::text AND idempotency_key=external_id) WITH CHECK(false);
CREATE POLICY internal_link_event_read ON ai_task_bridge.job_events FOR SELECT TO sop_internal_gate
 USING(EXISTS(SELECT 1 FROM ai_task_bridge.jobs j WHERE j.id=job_id));
CREATE POLICY internal_link_event_gate ON ai_task_bridge.job_events FOR INSERT TO sop_internal_gate
 WITH CHECK(kind='SOP_READ_QA_ENTRY_VERIFIED' AND sender='sop-qa-entry-gate' AND EXISTS(SELECT 1 FROM ai_task_bridge.jobs j WHERE j.id=job_id));
GRANT SELECT(id,external_id,idempotency_key,source) ON ai_task_bridge.jobs TO sop_internal_hub_assigner,sop_internal_hub_verifier,sop_internal_hub_receiver;
GRANT INSERT(job_id,event_id,kind,sender,payload) ON ai_task_bridge.job_events TO sop_internal_hub_assigner,sop_internal_hub_verifier,sop_internal_hub_receiver;
CREATE POLICY internal_link_assignment ON ai_task_bridge.job_events FOR INSERT TO sop_internal_hub_assigner
 WITH CHECK(kind='SOP_READ_QA_ASSIGNMENT' AND sender='sop-qa-authority' AND EXISTS(SELECT 1 FROM ai_task_bridge.jobs j WHERE j.id=job_id));
CREATE POLICY internal_link_verifier ON ai_task_bridge.job_events FOR INSERT TO sop_internal_hub_verifier
 WITH CHECK(kind='SOP_READ_QA_VERIFIED' AND sender='sop-qa-authority' AND EXISTS(SELECT 1 FROM ai_task_bridge.jobs j WHERE j.id=job_id));
CREATE POLICY internal_link_receiver ON ai_task_bridge.job_events FOR INSERT TO sop_internal_hub_receiver
 WITH CHECK(kind='SOP_READ_QA_INDEPENDENT_ACK' AND sender='sop-qa-independent-receiver' AND EXISTS(SELECT 1 FROM ai_task_bridge.jobs j WHERE j.id=job_id));
-- Reuse the same internal handler SQL signature. Replace the raw fixture receipt
-- authority with Hub assignment + verified receipt + independent ACK, all under
-- the current internal job row lock and Hub lease lock inside one transaction.
CREATE OR REPLACE FUNCTION sop_internal_qa.consume_attempt(p_job integer,p_worker integer,p_attempt uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE b jsonb; fp text; event text; hub constant uuid:='10000000-0000-4000-8000-000000000091';
BEGIN
 IF p_job IS DISTINCT FROM 91 OR p_worker IS DISTINCT FROM 92 OR p_attempt IS NULL THEN RETURN false; END IF;
 PERFORM id FROM ai_platform.ai_jobs WHERE id=p_job AND job_code='SOP-READ-INTERNAL-QA'
   AND job_type='noop' AND status='running' AND payload_json->'_devSmoke'='true'::jsonb
   AND payload_json->'_claimedByWorkerId'=to_jsonb(p_worker) AND payload_json->>'_sopReadAttemptId'=p_attempt::text FOR UPDATE;
 IF NOT FOUND THEN RETURN false; END IF;
 event:='qa-internal-'||p_attempt::text;
 SELECT payload INTO b FROM ai_task_bridge.job_events WHERE job_id=hub
 AND event_id='sop-read-assignment:'||event AND kind='SOP_READ_QA_ASSIGNMENT' AND sender='sop-qa-authority';
 IF NOT FOUND OR b->'internalJobId' IS DISTINCT FROM to_jsonb(p_job) OR b->'internalWorkerId' IS DISTINCT FROM to_jsonb(p_worker)
    OR b->>'internalAttemptId' IS DISTINCT FROM p_attempt::text OR b->>'eventId' IS DISTINCT FROM event
    OR b->>'policyBlob' IS DISTINCT FROM '9cff9dc9aabb9328815904d76ec87371412d537b' THEN RETURN false; END IF;
 SELECT payload->>'fingerprint' INTO fp FROM ai_task_bridge.job_events WHERE job_id=hub
 AND event_id='sop-read-verified:'||event AND kind='SOP_READ_QA_VERIFIED' AND sender='sop-qa-authority';
 IF fp IS NULL THEN RETURN false; END IF;
 RETURN sop_entry_qa.record_entry(hub,b,fp)='SOP_ENTRY_LEDGER_MATCH_NOT_EXECUTION_AUTHORITY';
END $$;
-- Existing SQL EXECUTE grant retained only for the internal executor fixture role.
