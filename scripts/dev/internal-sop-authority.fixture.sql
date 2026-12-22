-- DISPOSABLE PG17 ONLY; not a migration. No live schema or role changes.
CREATE SCHEMA ai_platform;
CREATE TABLE ai_platform.ai_jobs(id integer PRIMARY KEY, job_code text, job_type text, status text, payload_json jsonb);
CREATE ROLE sop_internal_gate NOLOGIN NOSUPERUSER NOBYPASSRLS;
CREATE ROLE sop_internal_executor NOLOGIN NOSUPERUSER NOBYPASSRLS;
CREATE ROLE sop_internal_verifier NOLOGIN NOSUPERUSER NOBYPASSRLS;
CREATE SCHEMA sop_internal_qa;
REVOKE ALL ON SCHEMA sop_internal_qa FROM PUBLIC;
GRANT USAGE ON SCHEMA sop_internal_qa TO sop_internal_gate,sop_internal_executor,sop_internal_verifier;
GRANT USAGE ON SCHEMA ai_platform TO sop_internal_gate;
GRANT SELECT,UPDATE(payload_json) ON ai_platform.ai_jobs TO sop_internal_gate;
ALTER TABLE ai_platform.ai_jobs ENABLE ROW LEVEL SECURITY;
CREATE POLICY scoped_job_read ON ai_platform.ai_jobs FOR SELECT TO sop_internal_gate USING
 (id=91 AND job_code='SOP-READ-INTERNAL-QA' AND job_type='noop');
CREATE POLICY scoped_job_lock ON ai_platform.ai_jobs FOR UPDATE TO sop_internal_gate USING
 (id=91 AND job_code='SOP-READ-INTERNAL-QA' AND job_type='noop') WITH CHECK(false);
CREATE TABLE sop_internal_qa.receipts(
 job_id integer NOT NULL CHECK(job_id=91), worker_id integer NOT NULL CHECK(worker_id=92),
 attempt uuid PRIMARY KEY, sop_version text NOT NULL CHECK(sop_version='1.2.2'),
 source_commit text NOT NULL CHECK(source_commit='ba367396384838cf99d226d2b68236f690011170'),
 source_blob text NOT NULL CHECK(source_blob='9cff9dc9aabb9328815904d76ec87371412d537b'),
 verified_at timestamptz NOT NULL DEFAULT clock_timestamp());
CREATE TABLE sop_internal_qa.consumed(attempt uuid PRIMARY KEY REFERENCES sop_internal_qa.receipts(attempt),
 consumed_at timestamptz NOT NULL DEFAULT clock_timestamp());
GRANT INSERT(job_id,worker_id,attempt,sop_version,source_commit,source_blob) ON sop_internal_qa.receipts TO sop_internal_verifier;
GRANT SELECT ON sop_internal_qa.receipts TO sop_internal_gate;
GRANT INSERT(attempt),SELECT ON sop_internal_qa.consumed TO sop_internal_gate;
CREATE FUNCTION sop_internal_qa.consume_attempt(p_job integer,p_worker integer,p_attempt uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE admitted uuid;
BEGIN
 IF p_job IS DISTINCT FROM 91 OR p_worker IS DISTINCT FROM 92 OR p_attempt IS NULL THEN RETURN false; END IF;
 PERFORM id FROM ai_platform.ai_jobs WHERE id=p_job AND job_code='SOP-READ-INTERNAL-QA'
   AND job_type='noop' AND status='running' AND payload_json->'_devSmoke'='true'::jsonb
   AND payload_json->'_claimedByWorkerId'=to_jsonb(p_worker) AND payload_json->>'_sopReadAttemptId'=p_attempt::text
   FOR UPDATE;
 IF NOT FOUND THEN RETURN false; END IF;
 INSERT INTO sop_internal_qa.consumed(attempt)
 SELECT r.attempt FROM sop_internal_qa.receipts r WHERE r.attempt=p_attempt AND r.job_id=p_job AND r.worker_id=p_worker
   AND r.verified_at BETWEEN clock_timestamp()-interval '4 minutes' AND clock_timestamp()
 ON CONFLICT DO NOTHING RETURNING attempt INTO admitted;
 RETURN admitted IS NOT NULL;
END $$;
ALTER FUNCTION sop_internal_qa.consume_attempt(integer,integer,uuid) OWNER TO sop_internal_gate;
REVOKE ALL ON FUNCTION sop_internal_qa.consume_attempt(integer,integer,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION sop_internal_qa.consume_attempt(integer,integer,uuid) TO sop_internal_executor;
