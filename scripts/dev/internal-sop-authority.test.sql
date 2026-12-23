\set ON_ERROR_STOP on
INSERT INTO ai_platform.ai_jobs VALUES (91,'SOP-READ-INTERNAL-QA','noop','running',
 '{"_devSmoke":true,"_claimedByWorkerId":92,"_sopReadAttemptId":"12345678-1234-4234-9234-123456789abc"}');
SET ROLE sop_internal_executor;
DO $$ BEGIN IF sop_internal_qa.consume_attempt(91,92,'12345678-1234-4234-9234-123456789abc') THEN RAISE EXCEPTION 'missing receipt allowed'; END IF; END $$;
DO $$ BEGIN INSERT INTO sop_internal_qa.receipts(job_id,worker_id,attempt,sop_version,source_commit,source_blob) VALUES(91,92,'12345678-1234-4234-9234-123456789abc','1.2.2','ba367396384838cf99d226d2b68236f690011170','9cff9dc9aabb9328815904d76ec87371412d537b'); RAISE EXCEPTION 'executor forged receipt'; EXCEPTION WHEN insufficient_privilege THEN NULL; END $$;
RESET ROLE;
SET ROLE sop_internal_verifier;
INSERT INTO sop_internal_qa.receipts(job_id,worker_id,attempt,sop_version,source_commit,source_blob) VALUES
 (91,92,'12345678-1234-4234-9234-123456789abc','1.2.2','ba367396384838cf99d226d2b68236f690011170','9cff9dc9aabb9328815904d76ec87371412d537b');
RESET ROLE;
SET ROLE sop_internal_executor;
DO $$ BEGIN IF sop_internal_qa.consume_attempt(91,93,'12345678-1234-4234-9234-123456789abc') THEN RAISE EXCEPTION 'wrong worker'; END IF; END $$;
DO $$ BEGIN IF NOT sop_internal_qa.consume_attempt(91,92,'12345678-1234-4234-9234-123456789abc') THEN RAISE EXCEPTION 'valid receipt denied'; END IF; END $$;
DO $$ BEGIN IF sop_internal_qa.consume_attempt(91,92,'12345678-1234-4234-9234-123456789abc') THEN RAISE EXCEPTION 'replay allowed'; END IF; END $$;
RESET ROLE;
UPDATE ai_platform.ai_jobs SET payload_json=jsonb_set(payload_json,'{_sopReadAttemptId}','"22345678-1234-4234-9234-123456789abc"');
SET ROLE sop_internal_executor;
DO $$ BEGIN IF sop_internal_qa.consume_attempt(91,92,'12345678-1234-4234-9234-123456789abc') OR sop_internal_qa.consume_attempt(91,92,'22345678-1234-4234-9234-123456789abc') THEN RAISE EXCEPTION 'old receipt reused after retry'; END IF; END $$;
RESET ROLE;
SELECT 'INTERNAL_SOP_AUTHORITY_6_OF_6_PASS';
