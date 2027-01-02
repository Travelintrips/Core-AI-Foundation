\set ON_ERROR_STOP on
CREATE FUNCTION sop_entry_qa.seed_release(n text, phase text DEFAULT 'start') RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE j uuid:=gen_random_uuid(); c uuid:=gen_random_uuid(); h uuid:=gen_random_uuid(); cl uuid:=gen_random_uuid(); e text:='qa-release-'||n; b jsonb; f text:=repeat('a',64);
BEGIN
  b:=jsonb_build_object('scope','SOP_READ_JOB_START_QA','environment','CST-DEV','policyVersion','1.2.2',
  'policyCommit','ba367396384838cf99d226d2b68236f690011170','phase',phase,'jobId',j::text,'eventId',e,
  'baseSha',repeat('1',40),'projectGuidanceBlob',repeat('2',40),'checkpointRef','qa-current','executorId','qa-executor',
  'leaseToken',h::text,'coreCommandId',c::text,'coreClaimToken',cl::text);
  INSERT INTO ai_task_bridge.jobs(id,source,external_id,idempotency_key,title,status,owner,lease_token,lease_until)
    VALUES(j,'AI_CORE','sop-job-entry-qa:'||j::text,'sop-job-entry-qa:'||j::text,'Synthetic release test','RUNNING','qa-executor',
      CASE WHEN n='stalehub' THEN gen_random_uuid() ELSE h END,clock_timestamp()+interval '1 minute');
  INSERT INTO ai_platform.ai_coding_bridge_commands(id,external_command_id,source,command_type,instruction,authority_json,metadata_json,status)
    VALUES(c,CASE WHEN n='recovery' THEN 'batch:qa:B001-06' ELSE 'sop-command-entry-qa:'||c::text END,'chatgpt','INSTRUCTION',
      CASE WHEN n='unsafeinstruction' THEN 'not a QA no-op' ELSE 'QA_NOOP_READ_ONLY' END,
      CASE WHEN n='wrongauthority' THEN '{}'::jsonb ELSE '{"approvedActions":["read"],"scope":"SOP_READ_COMMAND_RELEASE_QA_ONLY"}'::jsonb END,
      jsonb_build_object('qaHubJobId',CASE WHEN n='crossjob' THEN gen_random_uuid()::text ELSE j::text END,
        'assignedClientId','qa-executor','claimedBy',CASE WHEN n='wrongowner' THEN 'different' ELSE 'qa-executor' END,
        'claimToken',CASE WHEN n='stalecore' THEN gen_random_uuid()::text ELSE cl::text END,
        'claimLeaseExpiresAt',(clock_timestamp()+CASE WHEN n='expiredcore' THEN interval '-1 second' ELSE interval '1 minute' END)::text,
        'qaForceRollback',n='rollback'),'PROCESSING');
  INSERT INTO ai_task_bridge.job_events(job_id,event_id,kind,sender,payload) VALUES
    (j,'sop-read-assignment:'||e,'SOP_READ_QA_ASSIGNMENT','sop-qa-authority',b),
    (j,'sop-read-verified:'||e,'SOP_READ_QA_VERIFIED','sop-qa-authority',b||jsonb_build_object('fingerprint',f));
  IF n<>'missingack' THEN INSERT INTO ai_task_bridge.job_events(job_id,event_id,kind,sender,payload)
    VALUES(j,'sop-read-ack:'||e,'SOP_READ_QA_INDEPENDENT_ACK','sop-qa-independent-receiver',b||jsonb_build_object('fingerprint',f)); END IF;
  RETURN b;
END $$;
-- Failure injection on synthetic Core metadata write proves evidence rollback.
CREATE FUNCTION sop_entry_qa.fail_core_update() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN IF OLD.metadata_json->>'qaForceRollback'='true' THEN RAISE EXCEPTION 'QA_FORCED_CORE_WRITE_FAILURE'; END IF; RETURN NEW; END $$;
CREATE TRIGGER qa_force_failure BEFORE UPDATE ON ai_platform.ai_coding_bridge_commands FOR EACH ROW EXECUTE FUNCTION sop_entry_qa.fail_core_update();
DO $$
DECLARE n text; expected boolean; b jsonb; a jsonb; j uuid; c uuid; writes int; f text:=repeat('a',64); failed boolean;
BEGIN
  FOR n,expected IN SELECT * FROM (VALUES ('start',true),('resume',true),('handoff',true),
    ('missingack',false),('stalehub',false),('stalecore',false),('expiredcore',false),('wrongowner',false),
    ('wrongauthority',false),('unsafeinstruction',false),('recovery',false),('crossjob',false)) AS cases(name,want)
  LOOP
    b:=sop_entry_qa.seed_release(n,CASE WHEN n IN ('resume','handoff') THEN n ELSE 'start' END);
    j:=(b->>'jobId')::uuid;c:=(b->>'coreCommandId')::uuid;
    a:=sop_entry_qa.release_core_command(j,c,b,f);
    IF (a->>'released')::boolean IS DISTINCT FROM expected OR (a ? 'instruction')<>expected THEN RAISE EXCEPTION 'unexpected release: % %',n,a; END IF;
    IF expected AND a->>'instruction'<>'QA_NOOP_READ_ONLY' THEN RAISE EXCEPTION 'wrong payload'; END IF;
    SELECT count(*) INTO writes FROM ai_task_bridge.job_events WHERE job_id=j AND kind='SOP_READ_QA_ENTRY_VERIFIED';
    IF writes<>(CASE WHEN expected THEN 1 ELSE 0 END) OR
      (SELECT metadata_json ? 'sopReadReleaseQa' FROM ai_platform.ai_coding_bridge_commands WHERE id=c)<>expected OR
      (SELECT status FROM ai_platform.ai_coding_bridge_commands WHERE id=c)<>'PROCESSING' OR
      (SELECT status FROM ai_task_bridge.jobs WHERE id=j)<>'RUNNING' THEN RAISE EXCEPTION 'wrong effect: %',n; END IF;
    RAISE NOTICE 'PASS %',n;
    IF n='start' THEN
      a:=sop_entry_qa.release_core_command(j,c,b,f);
      IF a->>'reason'<>'CORE_RELEASE_ALREADY_CONSUMED' OR a ? 'instruction' THEN RAISE EXCEPTION 'duplicate release'; END IF;
      RAISE NOTICE 'PASS duplicate_release_no_payload';
      b:=jsonb_set(b,'{eventId}','"qa-release-second"');
      INSERT INTO ai_task_bridge.job_events(job_id,event_id,kind,sender,payload) VALUES
        (j,'sop-read-assignment:qa-release-second','SOP_READ_QA_ASSIGNMENT','sop-qa-authority',b),
        (j,'sop-read-verified:qa-release-second','SOP_READ_QA_VERIFIED','sop-qa-authority',b||jsonb_build_object('fingerprint',f)),
        (j,'sop-read-ack:qa-release-second','SOP_READ_QA_INDEPENDENT_ACK','sop-qa-independent-receiver',b||jsonb_build_object('fingerprint',f));
      a:=sop_entry_qa.release_core_command(j,c,b,f);
      IF a->>'reason'<>'CORE_RELEASE_ALREADY_CONSUMED' OR a ? 'instruction' OR
        (SELECT count(*) FROM ai_task_bridge.job_events WHERE job_id=j AND kind='SOP_READ_QA_ENTRY_VERIFIED')<>1 THEN RAISE EXCEPTION 'second event bypass'; END IF;
      RAISE NOTICE 'PASS distinct_event_same_claim_denied';
    END IF;
  END LOOP;
  b:=sop_entry_qa.seed_release('rollback');j:=(b->>'jobId')::uuid;c:=(b->>'coreCommandId')::uuid;failed:=false;
  BEGIN a:=sop_entry_qa.release_core_command(j,c,b,f); EXCEPTION WHEN raise_exception THEN
    IF SQLERRM<>'QA_FORCED_CORE_WRITE_FAILURE' THEN RAISE; END IF;failed:=true; END;
  IF NOT failed OR (SELECT count(*) FROM ai_task_bridge.job_events WHERE job_id=j AND kind='SOP_READ_QA_ENTRY_VERIFIED')<>0 OR
     (SELECT metadata_json ? 'sopReadReleaseQa' FROM ai_platform.ai_coding_bridge_commands WHERE id=c) THEN
    RAISE EXCEPTION 'cross-ledger rollback failed'; END IF;
  RAISE NOTICE 'PASS core_failure_rolls_back_hub_entry';
END $$;
SELECT 'COMMAND_RELEASE_15_OF_15_PASS' AS outcome,count(*) AS entry_events FROM ai_task_bridge.job_events WHERE kind='SOP_READ_QA_ENTRY_VERIFIED';
