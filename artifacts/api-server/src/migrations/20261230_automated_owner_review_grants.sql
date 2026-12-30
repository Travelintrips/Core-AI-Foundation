CREATE TABLE IF NOT EXISTS ai_platform.ai_automated_owner_review_grants (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  repository TEXT NOT NULL CHECK (repository ~ '^Travelintrips/[A-Za-z0-9._-]+$'),
  pull_request_number INTEGER NOT NULL CHECK (pull_request_number > 0),
  base_sha TEXT NOT NULL CHECK (base_sha ~ '^[a-f0-9]{40}$'),
  head_sha TEXT NOT NULL CHECK (head_sha ~ '^[a-f0-9]{40}$'),
  diff_sha256 TEXT NOT NULL CHECK (diff_sha256 ~ '^[a-f0-9]{64}$'),
  created_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL,
  consumed_at TIMESTAMPTZ,
  command_id UUID,
  CONSTRAINT ai_automated_owner_review_grants_expiry_check CHECK (expires_at > created_at),
  CONSTRAINT ai_automated_owner_review_grants_consumption_check CHECK (
    (consumed_at IS NULL AND command_id IS NULL) OR
    (consumed_at IS NOT NULL AND command_id IS NOT NULL)
  )
);
CREATE INDEX IF NOT EXISTS ai_automated_owner_review_grants_expiry_idx
  ON ai_platform.ai_automated_owner_review_grants(expires_at);
CREATE INDEX IF NOT EXISTS ai_automated_owner_review_grants_target_idx
  ON ai_platform.ai_automated_owner_review_grants(repository, pull_request_number, head_sha);

ALTER TABLE ai_platform.ai_automated_owner_review_grants ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE ai_platform.ai_automated_owner_review_grants FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON TABLE ai_platform.ai_automated_owner_review_grants TO service_role;
DROP POLICY IF EXISTS automated_owner_review_grants_service_role_only
  ON ai_platform.ai_automated_owner_review_grants;
CREATE POLICY automated_owner_review_grants_service_role_only
  ON ai_platform.ai_automated_owner_review_grants
  FOR ALL TO service_role
  USING (true)
  WITH CHECK (true);
