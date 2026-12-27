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
  transport_accepted_at timestamptz,
  consumed_at timestamptz,
  invalidated_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK (decision <> 'APPROVED_DESIGN_ONLY' OR reviewer_verdict = 'PASS_SOURCE_ONLY'),
  CHECK (transport_accepted_at IS NULL OR transport_accepted_at >= created_at),
  CHECK (consumed_at IS NULL OR (
    transport_accepted_at IS NOT NULL AND consumed_at >= transport_accepted_at
    AND invalidated_at IS NULL AND otp_hmac = repeat('0', 64)
  )),
  CHECK (invalidated_at IS NULL OR otp_hmac = repeat('0', 64))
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

-- Both sides of consumption must exist in the same committed transaction.
-- Service-role inserts cannot bypass the receipt/challenge tuple binding.
CREATE OR REPLACE FUNCTION ai_platform.check_owner_review_receipt_binding()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  c ai_platform.owner_review_otp_challenges%ROWTYPE;
  p jsonb;
BEGIN
  SELECT * INTO c FROM ai_platform.owner_review_otp_challenges
    WHERE id = NEW.challenge_id;
  IF NOT FOUND OR c.consumed_at IS NULL OR c.transport_accepted_at IS NULL
    OR c.invalidated_at IS NOT NULL
    OR ROW(c.owner_user_id, c.decision, c.purpose, c.source_sha, c.manifest_sha256, c.reviewer_report_sha256)
       IS DISTINCT FROM ROW(NEW.owner_user_id, NEW.decision, NEW.purpose, NEW.source_sha, NEW.manifest_sha256, NEW.reviewer_report_sha256)
  THEN
    RAISE EXCEPTION 'owner review receipt challenge binding mismatch';
  END IF;
  p := NEW.payload_canonical::jsonb;
  IF jsonb_typeof(p) IS DISTINCT FROM 'object'
    OR (SELECT count(*) FROM jsonb_object_keys(p)) <> 20
    OR jsonb_typeof(p->'ownerUserId') IS DISTINCT FROM 'number'
    OR jsonb_typeof(p->'schemaVersion') IS DISTINCT FROM 'number'
    OR NEW.payload_sha256 IS DISTINCT FROM encode(sha256(convert_to(NEW.payload_canonical, 'UTF8')), 'hex')
    OR p->>'challengeId' IS DISTINCT FROM c.id::text
    OR p->>'receiptId' IS DISTINCT FROM NEW.id::text
    OR p->>'ownerUserId' IS DISTINCT FROM c.owner_user_id::text
    OR p->>'decision' IS DISTINCT FROM c.decision
    OR p->>'purpose' IS DISTINCT FROM c.purpose
    OR p->>'sourceSha' IS DISTINCT FROM c.source_sha
    OR p->>'manifestSha256' IS DISTINCT FROM c.manifest_sha256
    OR p->>'reviewerReportSha256' IS DISTINCT FROM c.reviewer_report_sha256
    OR p->>'reviewId' IS DISTINCT FROM c.review_id
    OR p->>'reviewerRunRef' IS DISTINCT FROM c.reviewer_run_ref
    OR p->>'reviewerVerdict' IS DISTINCT FROM c.reviewer_verdict
    OR p->>'project' IS DISTINCT FROM c.project
    OR p->>'environment' IS DISTINCT FROM c.environment
    OR p->>'nonceHash' IS DISTINCT FROM c.nonce_hash
    OR p->>'ownerEmailFingerprint' IS DISTINCT FROM c.owner_email_fingerprint
    OR p->>'sessionFingerprint' IS DISTINCT FROM c.session_fingerprint
    OR p->>'authMethod' IS DISTINCT FROM 'email_otp_step_up'
    OR p->>'verifier' IS DISTINCT FROM 'owner-review-receipt-v1'
    OR p->>'schemaVersion' IS DISTINCT FROM '1'
    OR (p->>'issuedAt')::timestamptz IS DISTINCT FROM NEW.issued_at
  THEN
    RAISE EXCEPTION 'owner review receipt payload binding mismatch';
  END IF;
  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION ai_platform.check_owner_review_consumption_binding()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.consumed_at IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM ai_platform.owner_review_decision_receipts WHERE challenge_id = NEW.id
  ) THEN
    RAISE EXCEPTION 'owner review consumption requires committed receipt';
  END IF;
  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION ai_platform.guard_owner_review_challenge_transition()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.transport_accepted_at IS NOT NULL OR NEW.consumed_at IS NOT NULL
      OR NEW.invalidated_at IS NOT NULL OR NEW.attempts <> 0 THEN
      RAISE EXCEPTION 'owner review challenge must start pending';
    END IF;
  ELSE
    IF OLD.consumed_at IS NOT NULL OR OLD.invalidated_at IS NOT NULL THEN
      RAISE EXCEPTION 'owner review terminal challenge is immutable';
    END IF;
    IF OLD.transport_accepted_at IS NOT NULL
       AND NEW.transport_accepted_at IS DISTINCT FROM OLD.transport_accepted_at THEN
      RAISE EXCEPTION 'owner review transport acceptance is immutable';
    END IF;
    IF NEW.attempts < OLD.attempts THEN
      RAISE EXCEPTION 'owner review challenge attempts cannot decrease';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS owner_review_receipt_binding ON ai_platform.owner_review_decision_receipts;
CREATE CONSTRAINT TRIGGER owner_review_receipt_binding
  AFTER INSERT ON ai_platform.owner_review_decision_receipts
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  EXECUTE FUNCTION ai_platform.check_owner_review_receipt_binding();
DROP TRIGGER IF EXISTS owner_review_consumption_binding ON ai_platform.owner_review_otp_challenges;
CREATE CONSTRAINT TRIGGER owner_review_consumption_binding
  AFTER INSERT OR UPDATE ON ai_platform.owner_review_otp_challenges
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  EXECUTE FUNCTION ai_platform.check_owner_review_consumption_binding();
DROP TRIGGER IF EXISTS owner_review_challenge_transition ON ai_platform.owner_review_otp_challenges;
CREATE TRIGGER owner_review_challenge_transition
  BEFORE INSERT OR UPDATE ON ai_platform.owner_review_otp_challenges
  FOR EACH ROW EXECUTE FUNCTION ai_platform.guard_owner_review_challenge_transition();

ALTER TABLE ai_platform.owner_review_otp_challenges ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_platform.owner_review_decision_receipts ENABLE ROW LEVEL SECURITY;

DO $grants$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    EXECUTE 'GRANT SELECT, INSERT ON ai_platform.owner_review_otp_challenges TO service_role';
    EXECUTE 'REVOKE UPDATE ON ai_platform.owner_review_otp_challenges FROM service_role';
    EXECUTE 'GRANT UPDATE (attempts, invalidated_at, consumed_at, otp_hmac, transport_accepted_at) ON ai_platform.owner_review_otp_challenges TO service_role';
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
