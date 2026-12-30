-- Automated Owner Review receipt replay ledger.
-- Source-only candidate migration: do not apply to a live database without
-- the separately reviewed DEV migration/privilege plan.
CREATE TABLE IF NOT EXISTS ai_platform.ai_automated_owner_review_receipts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  reviewer_principal TEXT NOT NULL,
  nonce_hash TEXT NOT NULL CHECK (nonce_hash ~ '^[a-f0-9]{64}$'),
  receipt_digest TEXT NOT NULL CHECK (receipt_digest ~ '^[a-f0-9]{64}$'),
  repository TEXT NOT NULL,
  pull_request_number INTEGER NOT NULL CHECK (pull_request_number > 0),
  base_sha TEXT NOT NULL CHECK (base_sha ~ '^[a-f0-9]{40}$'),
  head_sha TEXT NOT NULL CHECK (head_sha ~ '^[a-f0-9]{40}$'),
  diff_sha256 TEXT NOT NULL CHECK (diff_sha256 ~ '^[a-f0-9]{64}$'),
  verdict TEXT NOT NULL CHECK (verdict IN ('APPROVED','REVISE','REJECTED')),
  issued_at TIMESTAMPTZ NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  consumed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT ai_automated_owner_review_receipts_expiry_check CHECK (expires_at > issued_at)
);

CREATE UNIQUE INDEX IF NOT EXISTS ai_automated_owner_review_receipts_nonce_uidx
  ON ai_platform.ai_automated_owner_review_receipts(reviewer_principal, nonce_hash);
CREATE UNIQUE INDEX IF NOT EXISTS ai_automated_owner_review_receipts_digest_uidx
  ON ai_platform.ai_automated_owner_review_receipts(receipt_digest);
CREATE INDEX IF NOT EXISTS ai_automated_owner_review_receipts_expiry_idx
  ON ai_platform.ai_automated_owner_review_receipts(expires_at);
CREATE INDEX IF NOT EXISTS ai_automated_owner_review_receipts_target_idx
  ON ai_platform.ai_automated_owner_review_receipts(repository, pull_request_number, head_sha);

COMMENT ON TABLE ai_platform.ai_automated_owner_review_receipts IS
  'Append-only replay ledger for signed automated Owner review receipts; nonce values are stored only as SHA-256 hashes.';

-- The receipt ledger is append-only. Application roles must not mutate a
-- previously consumed nonce or receipt digest to make a replay valid again.
CREATE OR REPLACE FUNCTION ai_platform.reject_automated_owner_review_receipt_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'automated Owner review receipt ledger is append-only'
    USING ERRCODE = '55000';
END;
$$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_trigger
    WHERE tgname = 'ai_automated_owner_review_receipts_append_only'
      AND tgrelid = 'ai_platform.ai_automated_owner_review_receipts'::regclass
      AND NOT tgisinternal
  ) THEN
    CREATE TRIGGER ai_automated_owner_review_receipts_append_only
      BEFORE UPDATE OR DELETE ON ai_platform.ai_automated_owner_review_receipts
      FOR EACH ROW
      EXECUTE FUNCTION ai_platform.reject_automated_owner_review_receipt_mutation();
  END IF;
END;
$$;

-- Server-only access. The browser-facing Supabase roles cannot inspect or
-- mutate review receipts. The API service role may append; the trigger above
-- rejects UPDATE/DELETE even for service_role.
ALTER TABLE ai_platform.ai_automated_owner_review_receipts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE ai_platform.ai_automated_owner_review_receipts FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT ON TABLE ai_platform.ai_automated_owner_review_receipts TO service_role;

DROP POLICY IF EXISTS automated_owner_review_service_role_only
  ON ai_platform.ai_automated_owner_review_receipts;
CREATE POLICY automated_owner_review_service_role_only
  ON ai_platform.ai_automated_owner_review_receipts
  FOR ALL TO service_role
  USING (true)
  WITH CHECK (true);
