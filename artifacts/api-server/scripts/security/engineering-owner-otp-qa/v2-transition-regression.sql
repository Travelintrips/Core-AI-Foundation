-- Disposable PG17 only; run AFTER initial synthetic QA and AFTER V2 migration.
\set ON_ERROR_STOP on
BEGIN;
SET LOCAL ROLE engineering_owner_otp_dev_login;
DO $qa$
DECLARE
  cid uuid:=gen_random_uuid();
  blocked boolean;
BEGIN
  INSERT INTO ai_platform.engineering_owner_otp_challenges
    (challenge_id,owner_id,review_id,project,decision,source_sha,
     manifest_sha256,reviewer_report_sha256,reviewer_run_id,reviewer_verdict,
     session_sha256,email_hmac,context_sha256,otp_hmac,nonce_sha256,
     status,attempts,expires_at)
  VALUES (cid,1,'issue1947-stage2-owner-review','xssrfshdrtdfupgqwfdw',
    'APPROVED_DESIGN_ONLY',repeat('a',40),repeat('b',64),repeat('c',64),
    'synthetic-v2','APPROVED',repeat('d',64),repeat('e',64),repeat('f',64),
    repeat('1',64),repeat('2',64),'PENDING',0,clock_timestamp()+interval '5 minutes');

  blocked:=false;
  BEGIN
    INSERT INTO ai_platform.engineering_owner_otp_challenges
      (challenge_id,owner_id,review_id,project,decision,source_sha,
       manifest_sha256,reviewer_report_sha256,reviewer_run_id,reviewer_verdict,
       session_sha256,email_hmac,context_sha256,otp_hmac,nonce_sha256,
       status,attempts,expires_at,consumed_at)
    SELECT gen_random_uuid(),owner_id,review_id,project,decision,source_sha,
       manifest_sha256,reviewer_report_sha256,reviewer_run_id,reviewer_verdict,
       session_sha256,email_hmac,context_sha256,otp_hmac,repeat('9',64),
       'CONSUMED',1,expires_at,clock_timestamp()
      FROM ai_platform.engineering_owner_otp_challenges WHERE challenge_id=cid;
  EXCEPTION WHEN raise_exception THEN blocked:=true;
  END;
  IF NOT blocked THEN RAISE EXCEPTION 'V2_QA_CONSUMED_INSERT_ALLOWED'; END IF;

  UPDATE ai_platform.engineering_owner_otp_challenges
    SET otp_sent_at=clock_timestamp() WHERE challenge_id=cid;
  UPDATE ai_platform.engineering_owner_otp_challenges
    SET attempts=attempts+1 WHERE challenge_id=cid;

  blocked:=false;
  BEGIN
    UPDATE ai_platform.engineering_owner_otp_challenges
      SET attempts=0 WHERE challenge_id=cid;
  EXCEPTION WHEN raise_exception THEN blocked:=true;
  END;
  IF NOT blocked THEN RAISE EXCEPTION 'V2_QA_RESET_ATTEMPTS_ALLOWED'; END IF;

  blocked:=false;
  BEGIN
    UPDATE ai_platform.engineering_owner_otp_challenges
      SET attempts=4 WHERE challenge_id=cid;
  EXCEPTION WHEN raise_exception THEN blocked:=true;
  END;
  IF NOT blocked THEN RAISE EXCEPTION 'V2_QA_ATTEMPT_JUMP_ALLOWED'; END IF;

  blocked:=false;
  BEGIN
    UPDATE ai_platform.engineering_owner_otp_challenges
      SET otp_sent_at=clock_timestamp()+interval '1 second'
      WHERE challenge_id=cid;
  EXCEPTION WHEN raise_exception THEN blocked:=true;
  END;
  IF NOT blocked THEN RAISE EXCEPTION 'V2_QA_SENT_TIMESTAMP_OVERWRITE_ALLOWED'; END IF;

  UPDATE ai_platform.engineering_owner_otp_challenges
    SET status='CONSUMED',consumed_at=clock_timestamp() WHERE challenge_id=cid;
  IF NOT FOUND THEN RAISE EXCEPTION 'V2_QA_CONSUME_FAILED'; END IF;

  blocked:=false;
  BEGIN
    UPDATE ai_platform.engineering_owner_otp_challenges
      SET status='PENDING',consumed_at=NULL WHERE challenge_id=cid;
  EXCEPTION WHEN raise_exception THEN blocked:=true;
  END;
  IF NOT blocked THEN RAISE EXCEPTION 'V2_QA_REPLAY_REOPEN_ALLOWED'; END IF;

  blocked:=false;
  BEGIN
    UPDATE ai_platform.engineering_owner_otp_challenges
      SET attempts=2 WHERE challenge_id=cid;
  EXCEPTION WHEN raise_exception THEN blocked:=true;
  END;
  IF NOT blocked THEN RAISE EXCEPTION 'V2_QA_TERMINAL_CHANGE_ALLOWED'; END IF;

  blocked:=false;
  BEGIN
    INSERT INTO ai_platform.engineering_owner_otp_decisions
      (receipt_id,challenge_id,owner_id,decision,payload_text,payload_sha256)
    VALUES (gen_random_uuid(),cid,1,'APPROVED_DESIGN_ONLY','{}',repeat('f',64));
  EXCEPTION WHEN not_null_violation THEN blocked:=true;
  END;
  IF NOT blocked THEN RAISE EXCEPTION 'V2_QA_MAC_COLUMN_NOT_REQUIRED'; END IF;

  INSERT INTO ai_platform.engineering_owner_otp_decisions
    (receipt_id,challenge_id,owner_id,decision,payload_text,payload_sha256,receipt_mac)
  VALUES (gen_random_uuid(),cid,1,'APPROVED_DESIGN_ONLY','{}',repeat('f',64),repeat('0',64));
  -- DB can store an arbitrary MAC but cannot forge a valid app-only HMAC;
  -- acceptance/rejection on readback is tested by the TypeScript negative suite.
END $qa$;
ROLLBACK;
DO $post$
BEGIN
  IF (SELECT count(*) FROM ai_platform.engineering_owner_otp_challenges)<>0
     OR (SELECT count(*) FROM ai_platform.engineering_owner_otp_decisions)<>0
  THEN RAISE EXCEPTION 'V2_QA_NOT_ROLLED_BACK'; END IF;
END $post$;
SELECT 'CST_DEV_OWNER_OTP_V2_TRANSITIONS_PASS' AS result;
