-- Owner-approved, one-time DEV-only delegation for historical MCP ACKs.
-- This does not rewrite command ownership. It grants a named OAuth channel
-- permission to acknowledge only exact, previously attested response IDs.
CREATE TABLE IF NOT EXISTS ai_platform.ai_core_mcp_ack_delegations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  response_id uuid NOT NULL REFERENCES ai_platform.ai_coding_bridge_responses(id) ON DELETE CASCADE,
  source_channel text NOT NULL CHECK (source_channel ~ '^ai-engine-oauth:[a-f0-9]{64}$'),
  delegate_channel text NOT NULL CHECK (delegate_channel ~ '^ai-engine-oauth:[a-f0-9]{64}$'),
  approved_by_user_id integer NOT NULL REFERENCES ai_platform.internal_users(id),
  approved_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz,
  revoked_at timestamptz,
  reason text NOT NULL DEFAULT 'Owner-approved historical MCP ACK',
  CONSTRAINT ai_core_mcp_ack_delegations_distinct_channels
    CHECK (source_channel <> delegate_channel),
  CONSTRAINT ai_core_mcp_ack_delegations_expiry
    CHECK (expires_at > approved_at)
);
CREATE UNIQUE INDEX IF NOT EXISTS ai_core_mcp_ack_delegations_response_delegate_uidx
  ON ai_platform.ai_core_mcp_ack_delegations (response_id, delegate_channel);
CREATE INDEX IF NOT EXISTS ai_core_mcp_ack_delegations_active_idx
  ON ai_platform.ai_core_mcp_ack_delegations (delegate_channel, expires_at)
  WHERE consumed_at IS NULL AND revoked_at IS NULL;
ALTER TABLE ai_platform.ai_core_mcp_ack_delegations ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON ai_platform.ai_core_mcp_ack_delegations FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON ai_platform.ai_core_mcp_ack_delegations TO service_role;
DROP POLICY IF EXISTS ai_core_mcp_ack_delegations_service_role ON ai_platform.ai_core_mcp_ack_delegations;
CREATE POLICY ai_core_mcp_ack_delegations_service_role
  ON ai_platform.ai_core_mcp_ack_delegations TO service_role
  USING (true) WITH CHECK (true);
