-- CST-DEV Issue #1947 — DISPOSABLE PostgreSQL 17 QA ONLY.
-- NEVER run on CST-DEV Supabase or any existing database.
-- Requires a fresh, isolated local PostgreSQL 17 cluster/database.
-- Everything in this file is synthetic; no Owner email/OTP credentials.
BEGIN;
CREATE SCHEMA IF NOT EXISTS cst_policy_b_qa;
CREATE ROLE cst_policy_b_qa_executor NOLOGIN NOSUPERUSER NOCREATEDB
  NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS CONNECTION LIMIT 0;
CREATE TABLE cst_policy_b_qa.challenges (
  challenge_id uuid PRIMARY KEY,
  owner_id integer NOT NULL CHECK (owner_id > 0),
  project text NOT NULL DEFAULT 'xssrfshdrtdfupgqwfdw'
    CHECK (project = 'xssrfshdrtdfupgqwfdw'),
  purpose text NOT NULL
    CHECK (purpose = 'ISSUE1947_STAGE2_P1_POLICY_AMENDMENT_REVIEW_ONLY'),
  decision text NOT NULL CHECK (decision IN
    ('ACCEPT_REDUCED_REVIEWER_PROVENANCE','REVISE','REJECTED')),
  proposal_sha256 text NOT NULL CHECK (proposal_sha256 ~ '^[a-f0-9]{64}$'),
  context_sha256 text NOT NULL CHECK (context_sha256 ~ '^[a-f0-9]{64}$'),
  session_sha256 text NOT NULL CHECK (session_sha256 ~ '^[a-f0-9]{64}$'),
  email_hmac text NOT NULL CHECK (email_hmac ~ '^[a-f0-9]{64}$'),
  otp_hmac text NOT NULL CHECK (otp_hmac ~ '^[a-f0-9]{64}$'),
  nonce_sha256 text NOT NULL UNIQUE CHECK (nonce_sha256 ~ '^[a-f0-9]{64}$'),
  status text NOT NULL DEFAULT 'PENDING'
    CHECK (status IN ('PENDING','SENT','INVALIDATED','CONSUMED')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 5),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL DEFAULT clock_timestamp()+interval '5 minutes',
  otp_sent_at timestamptz,
  consumed_at timestamptz,
  CONSTRAINT otp_time_bound CHECK (expires_at<=created_at+interval '5 minutes')
);
CREATE TABLE cst_policy_b_qa.receipts (
  receipt_id uuid PRIMARY KEY,
  challenge_id uuid NOT NULL UNIQUE REFERENCES cst_policy_b_qa.challenges(challenge_id),
  owner_id integer NOT NULL,
  decision text NOT NULL CHECK (decision IN
    ('ACCEPT_REDUCED_REVIEWER_PROVENANCE','REVISE','REJECTED')),
  purpose text NOT NULL
    CHECK (purpose = 'CST_DEV_STAGE2_POLICY_B_CONSENT_ONLY'),
  payload_sha256 text NOT NULL CHECK (payload_sha256 ~ '^[a-f0-9]{64}$'),
  receipt_mac_sha256 text NOT NULL CHECK (receipt_mac_sha256 ~ '^[a-f0-9]{64}$'),
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
ALTER TABLE cst_policy_b_qa.challenges ENABLE ROW LEVEL SECURITY;
ALTER TABLE cst_policy_b_qa.challenges FORCE ROW LEVEL SECURITY;
ALTER TABLE cst_policy_b_qa.receipts ENABLE ROW LEVEL SECURITY;
ALTER TABLE cst_policy_b_qa.receipts FORCE ROW LEVEL SECURITY;
CREATE POLICY qa_challenge_select ON cst_policy_b_qa.challenges
 FOR SELECT TO cst_policy_b_qa_executor
 USING (project='xssrfshdrtdfupgqwfdw');
CREATE POLICY qa_challenge_insert ON cst_policy_b_qa.challenges
 FOR INSERT TO cst_policy_b_qa_executor
 WITH CHECK (project='xssrfshdrtdfupgqwfdw');
CREATE POLICY qa_challenge_update ON cst_policy_b_qa.challenges
 FOR UPDATE TO cst_policy_b_qa_executor
 USING (project='xssrfshdrtdfupgqwfdw')
 WITH CHECK (project='xssrfshdrtdfupgqwfdw');
CREATE POLICY qa_receipt_select ON cst_policy_b_qa.receipts
 FOR SELECT TO cst_policy_b_qa_executor USING (true);
CREATE POLICY qa_receipt_insert ON cst_policy_b_qa.receipts
 FOR INSERT TO cst_policy_b_qa_executor WITH CHECK (
  purpose='CST_DEV_STAGE2_POLICY_B_CONSENT_ONLY');
GRANT USAGE ON SCHEMA cst_policy_b_qa TO cst_policy_b_qa_executor;
GRANT SELECT, INSERT ON cst_policy_b_qa.challenges TO cst_policy_b_qa_executor;
GRANT UPDATE(status,attempts,otp_sent_at,consumed_at)
  ON cst_policy_b_qa.challenges TO cst_policy_b_qa_executor;
GRANT SELECT, INSERT ON cst_policy_b_qa.receipts TO cst_policy_b_qa_executor;

-- No SECURITY DEFINER; the test role has only narrow column grants.
CREATE FUNCTION cst_policy_b_qa.consume_once(
  p_id uuid,p_owner integer,p_context text,p_session text,p_email text,
  p_otp_hmac text,p_receipt_id uuid,p_payload_sha text,p_receipt_mac text
) RETURNS text LANGUAGE plpgsql SECURITY INVOKER
 SET search_path=pg_catalog,cst_policy_b_qa AS $body$
DECLARE
  record cst_policy_b_qa.challenges%ROWTYPE;
BEGIN
  SELECT * INTO record FROM cst_policy_b_qa.challenges
   WHERE challenge_id=p_id FOR UPDATE;
  IF NOT FOUND THEN RETURN 'EXPIRED_OR_REPLAYED'; END IF;
  IF record.status<>'SENT' OR record.expires_at<=clock_timestamp() OR
     record.attempts>=5 THEN RETURN 'EXPIRED_OR_REPLAYED'; END IF;
  IF record.owner_id<>p_owner OR record.context_sha256<>p_context OR
     record.session_sha256<>p_session OR record.email_hmac<>p_email THEN
    RETURN 'CONTEXT_MISMATCH';
  END IF;
  UPDATE cst_policy_b_qa.challenges SET attempts=attempts+1
   WHERE challenge_id=p_id AND attempts<5;
  IF record.otp_hmac<>p_otp_hmac THEN
    RETURN 'OTP_INVALID';
  END IF;
  -- Explicit DB-time expiry guard in the winning UPDATE (not only in SELECT).
  UPDATE cst_policy_b_qa.challenges
   SET status='CONSUMED',consumed_at=clock_timestamp()
   WHERE challenge_id=p_id AND status='SENT'
     AND expires_at>clock_timestamp() AND attempts<=5;
  IF NOT FOUND THEN RETURN 'EXPIRED_OR_REPLAYED'; END IF;
  INSERT INTO cst_policy_b_qa.receipts
    (receipt_id,challenge_id,owner_id,decision,purpose,
     payload_sha256,receipt_mac_sha256)
  VALUES (p_receipt_id,p_id,record.owner_id,record.decision,
    'CST_DEV_STAGE2_POLICY_B_CONSENT_ONLY',p_payload_sha,p_receipt_mac);
  RETURN 'RECORDED';
END
$body$;
REVOKE ALL ON FUNCTION cst_policy_b_qa.consume_once(
  uuid,integer,text,text,text,text,uuid,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION cst_policy_b_qa.consume_once(
  uuid,integer,text,text,text,text,uuid,text,text)
 TO cst_policy_b_qa_executor;
-- Fixed deterministic synthetic case for isolated concurrency and replay.
INSERT INTO cst_policy_b_qa.challenges
 (challenge_id,owner_id,purpose,decision,proposal_sha256,
  context_sha256,session_sha256,email_hmac,otp_hmac,nonce_sha256,
  status,expires_at,otp_sent_at)
VALUES ('11111111-1111-4111-8111-111111111111',27,
 'ISSUE1947_STAGE2_P1_POLICY_AMENDMENT_REVIEW_ONLY',
 'ACCEPT_REDUCED_REVIEWER_PROVENANCE',repeat('a',64),
 repeat('b',64),repeat('c',64),repeat('d',64),repeat('e',64),
 repeat('f',64),'SENT',clock_timestamp()+interval '4 minutes',
 clock_timestamp());
COMMIT;

-- Local QA contract: no executor update/delete on receipts or immutable fields.
DO $body$
DECLARE
  can_delete boolean;
  can_update boolean;
  bypass boolean;
  policies integer;
BEGIN
  SELECT has_table_privilege('cst_policy_b_qa_executor',
    'cst_policy_b_qa.receipts','DELETE') INTO can_delete;
  SELECT has_table_privilege('cst_policy_b_qa_executor',
    'cst_policy_b_qa.receipts','UPDATE') INTO can_update;
  SELECT rolbypassrls INTO bypass FROM pg_roles
   WHERE rolname='cst_policy_b_qa_executor';
  SELECT count(*) INTO policies FROM pg_policies
   WHERE schemaname='cst_policy_b_qa';
  IF can_delete OR can_update OR bypass OR policies<>5 THEN
    RAISE EXCEPTION 'DISPOSABLE_PG17_LEAST_PRIVILEGE_NOT_VERIFIED';
  END IF;
END
$body$;
