-- New ledger acceptance tests only; prior native receipt/transport tests not repeated.
\set ON_ERROR_STOP on
CREATE FUNCTION sop_entry_qa.seed_case(p_case text, p_phase text DEFAULT 'start')
RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE j uuid:=gen_random_uuid(); lease uuid:=gen_random_uuid(); e text:='qa-'||p_case; b jsonb;
  fp text:=repeat('a',64); other uuid;
BEGIN
  b:=jsonb_build_object('scope','SOP_READ_JOB_START_QA','environment','CST-DEV','policyVersion','1.2.2',
    'policyCommit','ba367396384838cf99d226d2b68236f690011170','phase',p_phase,'jobId',j::text,
    'eventId',e,'baseSha',repeat('1',40),'projectGuidanceBlob',repeat('2',40),'checkpointRef','qa-current',
    'executorId','qa-executor','leaseToken',lease::text);
  INSERT INTO ai_task_bridge.jobs(id,source,external_id,idempotency_key,title,status,owner,lease_token,lease_until)
   VALUES(j,'AI_CORE',CASE WHEN p_case='recovery' THEN 'batch:qa:B001-06' ELSE 'sop-job-entry-qa:'||j::text END,
     'sop-job-entry-qa:'||j::text,'Synthetic ledger test',CASE WHEN p_case='terminal' THEN 'COMPLETED' ELSE 'RUNNING' END,
     'qa-executor',CASE WHEN p_case='stale' THEN gen_random_uuid() ELSE lease END,
     clock_timestamp()+CASE WHEN p_case='expired' THEN interval '-1 second' ELSE interval '1 minute' END);
  INSERT INTO ai_task_bridge.job_events(job_id,event_id,kind,sender,payload)
    VALUES(j,'sop-read-assignment:'||e,'SOP_READ_QA_ASSIGNMENT','sop-qa-authority',b),
      (j,'sop-read-verified:'||e,'SOP_READ_QA_VERIFIED','sop-qa-authority',b||jsonb_build_object('fingerprint',fp));
  IF p_case='crossjob' THEN
    other:=gen_random_uuid();
    INSERT INTO ai_task_bridge.jobs(id,source,external_id,idempotency_key,title) VALUES(other,'AI_CORE','sop-job-entry-qa:'||other::text,'sop-job-entry-qa:'||other::text,'Synthetic cross-job');
  ELSE other:=j; END IF;
  IF p_case<>'missing' THEN
    INSERT INTO ai_task_bridge.job_events(job_id,event_id,kind,sender,payload)
    VALUES(other,'sop-read-ack:'||e,CASE WHEN p_case='wrongkind' THEN 'CALLBACK_ACK' ELSE 'SOP_READ_QA_INDEPENDENT_ACK' END,
      CASE WHEN p_case='forged' THEN 'qa-executor' ELSE 'sop-qa-independent-receiver' END,
      b||jsonb_build_object('fingerprint',CASE WHEN p_case='badfingerprint' THEN repeat('b',64) ELSE fp END));
  END IF;
  IF p_case='oldpolicy' THEN b:=jsonb_set(b,'{policyVersion}','"1.2.0"'); END IF;
  IF p_case='wrongcheckpoint' THEN b:=jsonb_set(b,'{checkpointRef}','"qa-different"'); END IF;
  RETURN b;
END $$;
DO $$
DECLARE b jsonb; case_name text; expected text; actual text; j uuid; count_created int; original_status text;
BEGIN
  FOR case_name, expected IN SELECT * FROM (VALUES
    ('start','SOP_ENTRY_LEDGER_MATCH_NOT_EXECUTION_AUTHORITY'),
    ('resume','SOP_ENTRY_LEDGER_MATCH_NOT_EXECUTION_AUTHORITY'),
    ('handoff','SOP_ENTRY_LEDGER_MATCH_NOT_EXECUTION_AUTHORITY'),
    ('missing','SOP_ENTRY_RECEIPT_DENIED'),('badfingerprint','SOP_ENTRY_RECEIPT_DENIED'),
    ('forged','SOP_ENTRY_RECEIPT_DENIED'),('crossjob','SOP_ENTRY_RECEIPT_DENIED'),
    ('wrongkind','SOP_ENTRY_RECEIPT_DENIED'),('wrongcheckpoint','SOP_ENTRY_RECEIPT_DENIED'),
    ('oldpolicy','SOP_ENTRY_SCOPE_DENIED'),('stale','SOP_ENTRY_JOB_OR_LEASE_DENIED'),
    ('expired','SOP_ENTRY_JOB_OR_LEASE_DENIED'),('recovery','SOP_ENTRY_JOB_OR_LEASE_DENIED'),
    ('terminal','SOP_ENTRY_JOB_OR_LEASE_DENIED')) AS cases(n,want)
  LOOP
    b:=sop_entry_qa.seed_case(case_name,CASE WHEN case_name IN ('resume','handoff') THEN case_name ELSE 'start' END);j:=(b->>'jobId')::uuid;
    SELECT status INTO original_status FROM ai_task_bridge.jobs WHERE id=j;
    actual:=sop_entry_qa.record_entry(j,b,repeat('a',64));
    IF actual IS DISTINCT FROM expected THEN RAISE EXCEPTION '% expected %, got %',case_name,expected,actual; END IF;
    SELECT count(*) INTO count_created FROM ai_task_bridge.job_events WHERE job_id=j AND kind='SOP_READ_QA_ENTRY_VERIFIED';
    IF count_created <> (CASE WHEN expected='SOP_ENTRY_LEDGER_MATCH_NOT_EXECUTION_AUTHORITY' THEN 1 ELSE 0 END) THEN RAISE EXCEPTION 'wrong write count: %',case_name; END IF;
    IF (SELECT status FROM ai_task_bridge.jobs WHERE id=j) IS DISTINCT FROM original_status THEN RAISE EXCEPTION 'job status changed: %',case_name; END IF;
    RAISE NOTICE 'PASS %',case_name;
    IF case_name='start' THEN
      actual:=sop_entry_qa.record_entry(j,b,repeat('a',64));
      IF actual<>'SOP_ENTRY_ALREADY_CONSUMED_OR_COLLISION' OR (SELECT count(*) FROM ai_task_bridge.job_events WHERE job_id=j AND kind='SOP_READ_QA_ENTRY_VERIFIED')<>1 THEN RAISE EXCEPTION 'duplicate accepted'; END IF;
      RAISE NOTICE 'PASS duplicate_no_new_entry';
    END IF;
  END LOOP;
END $$;
SELECT 'LEDGER_QA_15_OF_15_PASS' AS outcome,count(*) AS verified_entry_events FROM ai_task_bridge.job_events WHERE kind='SOP_READ_QA_ENTRY_VERIFIED';
