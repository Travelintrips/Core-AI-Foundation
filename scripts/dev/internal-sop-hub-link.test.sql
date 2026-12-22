\set ON_ERROR_STOP on
INSERT INTO ai_platform.ai_jobs VALUES (91,'SOP-READ-INTERNAL-QA','noop','running','{"_devSmoke":true,"_claimedByWorkerId":92,"_sopReadAttemptId":"33333333-3333-4333-8333-333333333333"}');
INSERT INTO ai_task_bridge.jobs(id,source,external_id,idempotency_key,title,status,owner,lease_token,lease_until) VALUES
('10000000-0000-4000-8000-000000000091','AI_CORE','sop-job-entry-qa:10000000-0000-4000-8000-000000000091','sop-job-entry-qa:10000000-0000-4000-8000-000000000091','Internal SOP QA','RUNNING','qa-internal','aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',clock_timestamp()+interval '5 minutes');
SELECT jsonb_build_object('environment','CST-DEV','policyVersion','1.2.2','policyCommit','ba367396384838cf99d226d2b68236f690011170','policyBlob','9cff9dc9aabb9328815904d76ec87371412d537b','scope','SOP_READ_JOB_START_QA','phase','start','jobId','10000000-0000-4000-8000-000000000091','eventId','qa-internal-33333333-3333-4333-8333-333333333333','baseSha',repeat('b',40),'projectGuidanceBlob',repeat('c',40),'checkpointRef','qa-new-attempt','executorId','qa-internal','leaseToken','aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa','internalJobId',91,'internalWorkerId',92,'internalAttemptId','33333333-3333-4333-8333-333333333333') AS binding \gset
SET ROLE sop_internal_executor;
DO $$BEGIN IF sop_internal_qa.consume_attempt(91,92,'33333333-3333-4333-8333-333333333333') THEN RAISE EXCEPTION 'missing assignment admitted'; END IF; END$$;
RESET ROLE;
SET ROLE sop_internal_hub_assigner;
INSERT INTO ai_task_bridge.job_events(job_id,event_id,kind,sender,payload) VALUES('10000000-0000-4000-8000-000000000091','sop-read-assignment:qa-internal-33333333-3333-4333-8333-333333333333','SOP_READ_QA_ASSIGNMENT','sop-qa-authority',:'binding'::jsonb);
RESET ROLE;
SET ROLE sop_internal_hub_verifier;
INSERT INTO ai_task_bridge.job_events(job_id,event_id,kind,sender,payload) VALUES('10000000-0000-4000-8000-000000000091','sop-read-verified:qa-internal-33333333-3333-4333-8333-333333333333','SOP_READ_QA_VERIFIED','sop-qa-authority',:'binding'::jsonb||jsonb_build_object('fingerprint',repeat('d',64)));
RESET ROLE;
SET ROLE sop_internal_executor;
DO $$BEGIN IF sop_internal_qa.consume_attempt(91,92,'33333333-3333-4333-8333-333333333333') THEN RAISE EXCEPTION 'receipt without independent ACK admitted'; END IF; END$$;
DO $$ BEGIN INSERT INTO ai_task_bridge.job_events(job_id,event_id,kind,sender,payload) VALUES('10000000-0000-4000-8000-000000000091','forged','SOP_READ_QA_INDEPENDENT_ACK','sop-qa-independent-receiver','{}'); RAISE EXCEPTION 'executor forged ack'; EXCEPTION WHEN insufficient_privilege THEN NULL; END$$;
RESET ROLE;
SET ROLE sop_internal_hub_receiver;
INSERT INTO ai_task_bridge.job_events(job_id,event_id,kind,sender,payload) VALUES('10000000-0000-4000-8000-000000000091','sop-read-ack:qa-internal-33333333-3333-4333-8333-333333333333','SOP_READ_QA_INDEPENDENT_ACK','sop-qa-independent-receiver',:'binding'::jsonb||jsonb_build_object('fingerprint',repeat('d',64)));
RESET ROLE;
SET ROLE sop_internal_executor;
DO $$BEGIN IF NOT sop_internal_qa.consume_attempt(91,92,'33333333-3333-4333-8333-333333333333') THEN RAISE EXCEPTION 'exact Hub evidence denied'; END IF; END$$;
DO $$BEGIN IF sop_internal_qa.consume_attempt(91,92,'33333333-3333-4333-8333-333333333333') THEN RAISE EXCEPTION 'Hub evidence replay admitted'; END IF; END$$;
RESET ROLE;
UPDATE ai_platform.ai_jobs SET payload_json=jsonb_set(payload_json,'{_sopReadAttemptId}','"44444444-4444-4444-8444-444444444444"');
SET ROLE sop_internal_executor;
DO $$BEGIN IF sop_internal_qa.consume_attempt(91,92,'33333333-3333-4333-8333-333333333333') OR sop_internal_qa.consume_attempt(91,92,'44444444-4444-4444-8444-444444444444') THEN RAISE EXCEPTION 'new attempt reused evidence'; END IF; END$$;
RESET ROLE;
SELECT 'INTERNAL_HUB_ATOMIC_LINK_6_OF_6_PASS';
