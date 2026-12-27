-- CST-DEV only: Owner email-OTP step-up and immutable DESIGN_ONLY decision receipts.
-- Source-only PR migration. Do not run against an active database until separately approved.
BEGIN;

CREATE TABLE IF NOT EXISTS ai_platform.owner_review_otp_challenges (
  id uuid PRIMARY KEY,
  owner_user_id integer NOT NULL REFERENCES ai_platform.internal_users(id),
  owner_email_fingerprint text NOT NULL CHECK (owner_email_fingerprint ~ '^[a-f0-9]{64}$'),
  session_fingerprint text NOT NULL CHECK (session_fingerprint ~ '^[a-f0-9]{64}$'),
  project text NOT NULL CHECK (project = 'CST-DEV'),
  environment text NOT NULL CHECK (environment = 'development'),
  review_id text NOT NULL CHECK (char_length(review_id) BETWEEN 1 AND 160),
  source_sha text NOT NULL CHECK (source_sha ~ '^[a-f0-9]{40}$'),
  manifest_sha256 text NOT NULL CHECK (manifest_sha256 ~ '^[a-f0-9]{64}$'),
  reviewer_report_sha256 text NOT NULL CHECK (reviewer_report_sha256 ~ '^[a-f0-9]{64}$'),
  reviewer_run_ref text NOT NULL CHECK (char_length(reviewer_run_ref) BETWEEN 1 AND 200),
  reviewer_verdict text NOT NULL CHECK (reviewer_verdict IN ('PASS_SOURCE_ONLY','REVISE','REJECTED','REVIEW_INCOMPLETE')),
  decision text NOT NULL CHECK (decision IN ('APPROVED_DESIGN_ONLY','REVISE','REJECTED')),
  purpose text NOT NULL DEFAULT 'DESIGN_ONLY' CHECK (purpose = 'DESIGN_ONLY'),
  otp_hmac text NOT NULL CHECK (otp_hmac ~ '^[a-f0-9]{64}$'),
  nonce_hash text NOT NULL UNIQUE CHECK (nonce_hash ~ '^[a-f0-9]{64}$'),
  attempts smallint NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 5),
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz,
  invalidated_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX IF NOT EXISTS owner_review_otp_challenges_owner_review_idx
  ON ai_platform.owner_review_otp_challenges(owner_user_id, review_id, created_at DESC);
CREATE INDEX IF NOT EXISTS owner_review_otp_challenges_expiry_idx
  ON ai_platform.owner_review_otp_challenges(expires_at)
  WHERE consumed_at IS NULL AND invalidated_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS owner_review_otp_challenges_active_key_uq
  ON ai_platform.owner_review_otp_challenges(owner_user_id, review_id, source_sha)
  WHERE consumed_at IS NULL AND invalidated_at IS NULL;

CREATE TABLE IF NOT EXISTS ai_platform.owner_review_decision_receipts (
  id uuid PRIMARY KEY,
  challenge_id uuid NOT NULL UNIQUE REFERENCES ai_platform.owner_review_otp_challenges(id),
  owner_user_id integer NOT NULL REFERENCES ai_platform.internal_users(id),
  decision text NOT NULL CHECK (decision IN ('APPROVED_DESIGN_ONLY','REVISE','REJECTED')),
  purpose text NOT NULL CHECK (purpose = 'DESIGN_ONLY'),
  source_sha text NOT NULL CHECK (source_sha ~ '^[a-f0-9]{40}$'),
  manifest_sha256 text NOT NULL CHECK (manifest_sha256 ~ '^[a-f0-9]{64}$'),
  reviewer_report_sha256 text NOT NULL CHECK (reviewer_report_sha256 ~ '^[a-f0-9]{64}$'),
  payload_canonical text NOT NULL,
  payload_sha256 text NOT NULL CHECK (payload_sha256 ~ '^[a-f0-9]{64}$'),
  issued_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE UNIQUE INDEX IF NOT EXISTS owner_review_decision_receipts_revision_uq
  ON ai_platform.owner_review_decision_receipts(source_sha, manifest_sha256, reviewer_report_sha256);

CREATE OR REPLACE FUNCTION ai_platform.reject_owner_review_receipt_mutation()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'owner review decision receipts are append-only';
END;
$$;

DROP TRIGGER IF EXISTS owner_review_receipt_no_update_delete ON ai_platform.owner_review_decision_receipts;
CREATE TRIGGER owner_review_receipt_no_update_delete
  BEFORE UPDATE OR DELETE ON ai_platform.owner_review_decision_receipts
  FOR EACH ROW EXECUTE FUNCTION ai_platform.reject_owner_review_receipt_mutation();

DROP TRIGGER IF EXISTS owner_review_receipt_no_truncate ON ai_platform.owner_review_decision_receipts;
CREATE TRIGGER owner_review_receipt_no_truncate
  BEFORE TRUNCATE ON ai_platform.owner_review_decision_receipts
  FOR EACH STATEMENT EXECUTE FUNCTION ai_platform.reject_owner_review_receipt_mutation();

ALTER TABLE ai_platform.owner_review_otp_challenges ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_platform.owner_review_decision_receipts ENABLE ROW LEVEL SECURITY;

DO $grants$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    EXECUTE 'GRANT SELECT, INSERT ON ai_platform.owner_review_otp_challenges TO service_role';
    EXECUTE 'REVOKE UPDATE ON ai_platform.owner_review_otp_challenges FROM service_role';
    EXECUTE 'GRANT UPDATE (attempts, invalidated_at, consumed_at, otp_hmac) ON ai_platform.owner_review_otp_challenges TO service_role';
    EXECUTE 'GRANT SELECT, INSERT ON ai_platform.owner_review_decision_receipts TO service_role';
    EXECUTE 'REVOKE UPDATE, DELETE, TRUNCATE ON ai_platform.owner_review_decision_receipts FROM service_role';
    EXECUTE 'DROP POLICY IF EXISTS owner_review_challenge_service_role ON ai_platform.owner_review_otp_challenges';
    EXECUTE 'CREATE POLICY owner_review_challenge_service_role ON ai_platform.owner_review_otp_challenges FOR ALL TO service_role USING (true) WITH CHECK (true)';
    EXECUTE 'DROP POLICY IF EXISTS owner_review_receipt_service_role ON ai_platform.owner_review_decision_receipts';
    EXECUTE 'CREATE POLICY owner_review_receipt_service_role ON ai_platform.owner_review_decision_receipts FOR SELECT TO service_role USING (true)';
    EXECUTE 'DROP POLICY IF EXISTS owner_review_receipt_insert_service_role ON ai_platform.owner_review_decision_receipts';
    EXECUTE 'CREATE POLICY owner_review_receipt_insert_service_role ON ai_platform.owner_review_decision_receipts FOR INSERT TO service_role WITH CHECK (true)';
  END IF;
END
$grants$;

REVOKE ALL ON ai_platform.owner_review_otp_challenges FROM PUBLIC;
REVOKE ALL ON ai_platform.owner_review_decision_receipts FROM PUBLIC;

COMMIT;

[executed on device: srv1792369 (0891e23a-6a6b-4f8c-a16a-962e888e2014)]