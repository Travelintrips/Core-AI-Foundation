-- MUST run inside isolated PostgreSQL 17 only, never CST-DEV live.
-- All synthetic changes are rolled back. Only known synthetic owner_id=1.
\set ON_ERROR_STOP on
DO $pre$
BEGIN
  IF (SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname='ai_platform' AND c.relname IN
      ('engineering_owner_otp_challenges','engineering_owner_otp_decisions')
      AND c.relrowsecurity AND c.relforcerowsecurity)<>2 THEN
    RAISE EXCEPTION 'RLS_FORCE_NOT_2';
  END IF;
  IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname='engineering_owner_otp_dev_login'
    AND (rolcanlogin OR rolbypassrls OR rolcreatedb OR rolcreaterole)) THEN
    RAISE EXCEPTION 'ROLE_NOT_INERT';
  END IF;
  IF has_table_privilege('anon','ai_platform.engineering_owner_otp_decisions','SELECT')
    OR has_table_privilege('authenticated','ai_platform.engineering_owner_otp_decisions','SELECT')
    OR has_table_privilege('aicore_dev_runtime','ai_platform.engineering_owner_otp_decisions','INSERT') THEN
    RAISE EXCEPTION 'PUBLIC_OR_SHARED_ROLE_GRANT';
  END IF;
  IF has_table_privilege('engineering_owner_otp_dev_login',
    'ai_platform.engineering_owner_otp_decisions','UPDATE')
    OR has_table_privilege('engineering_owner_otp_dev_login',
    'ai_platform.engineering_owner_otp_decisions','DELETE') THEN
    RAISE EXCEPTION 'RECEIPT_NOT_APPEND_ONLY';
  END IF;
END
$pre$;

BEGIN;
SET LOCAL ROLE engineering_owner_otp_dev_login;
DO $test$
DECLARE
  cid uuid:=gen_random_uuid();
  rid uuid:=gen_random_uuid();
BEGIN
  INSERT INTO ai_platform.engineering_owner_otp_challenges
    (challenge_id,owner_id,review_id,project,decision,source_sha,
     manifest_sha256,reviewer_report_sha256,reviewer_run_id,reviewer_verdict,
     session_sha256,email_hmac,context_sha256,otp_hmac,nonce_sha256,status,
     attempts,expires_at)
  VALUES
    (cid,1,'issue1947-stage2-owner-review','xssrfshdrtdfupgqwfdw',
     'APPROVED_DESIGN_ONLY',repeat('a',40),repeat('b',64),repeat('c',64),
     'synthetic-only','APPROVED',repeat('d',64),repeat('e',64),
     repeat('f',64),repeat('1',64),repeat('2',64),'PENDING',0,
     clock_timestamp()+interval '5 minutes');
  IF (SELECT count(*) FROM ai_platform.engineering_owner_otp_challenges
      WHERE challenge_id=cid)<>1 THEN
    RAISE EXCEPTION 'SYNTHETIC_ISSUE_NOT_VISIBLE';
  END IF;
  UPDATE ai_platform.engineering_owner_otp_challenges
  SET status='CONSUMED',consumed_at=clock_timestamp()
  WHERE challenge_id=cid AND owner_id=1 AND status='PENDING';
  IF NOT FOUND THEN RAISE EXCEPTION 'SYNTHETIC_CONSUME_NOT_ALLOWED'; END IF;
  INSERT INTO ai_platform.engineering_owner_otp_decisions
     (receipt_id,challenge_id,owner_id,decision,payload_text,payload_sha256)
  VALUES (rid,cid,1,'APPROVED_DESIGN_ONLY',
     '{"protocol":"CST_DEV_TEST_ONLY","synthetic":true}',repeat('3',64));
  IF (SELECT count(*) FROM ai_platform.engineering_owner_otp_decisions
      WHERE receipt_id=rid)<>1 THEN
    RAISE EXCEPTION 'SYNTHETIC_RECEIPT_NOT_VISIBLE';
  END IF;
  BEGIN
    UPDATE ai_platform.engineering_owner_otp_decisions SET decision='REVISE'
       WHERE receipt_id=rid;
    RAISE EXCEPTION 'SECURITY_FAIL_UPDATE_ALLOWED';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    DELETE FROM ai_platform.engineering_owner_otp_decisions
      WHERE receipt_id=rid;
    RAISE EXCEPTION 'SECURITY_FAIL_DELETE_ALLOWED';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    INSERT INTO ai_platform.engineering_owner_otp_decisions
      (receipt_id,challenge_id,owner_id,decision,payload_text,payload_sha256)
    VALUES (gen_random_uuid(),cid,1,'APPROVED_DESIGN_ONLY','{}',repeat('4',64));
    RAISE EXCEPTION 'SECURITY_FAIL_REPLAY_ALLOWED';
  EXCEPTION WHEN unique_violation THEN NULL;
  END;
END
$test$;
ROLLBACK;
DO $post$
BEGIN
  IF (SELECT count(*) FROM ai_platform.engineering_owner_otp_challenges)<>0
    OR (SELECT count(*) FROM ai_platform.engineering_owner_otp_decisions)<>0 THEN
    RAISE EXCEPTION 'ROLLBACK_NOT_CLEAN';
  END IF;
END
$post$;
SELECT 'CST_DEV_OWNER_OTP_PG17_SYNTHETIC_8_8_PASS' AS result;
