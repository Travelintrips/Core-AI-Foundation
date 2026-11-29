-- CST-DEV only. Allows the bounded Owner E2E review endpoint to read back
-- exactly its own audit record for INSERT ... RETURNING and idempotency.
-- Does not expose any other audit modules/actions or any MCP event/ACK records.
DO $guard$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'aicore_dev_runtime') THEN
    RAISE EXCEPTION 'GPT02_OWNER_REVIEW_RUNTIME_ROLE_MISSING';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'ai_platform'
      AND c.relname = 'ai_audit_logs'
      AND c.relrowsecurity
  ) THEN
    RAISE EXCEPTION 'GPT02_OWNER_REVIEW_AUDIT_RLS_NOT_ENABLED';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'ai_platform'
      AND tablename = 'ai_audit_logs'
      AND policyname = 'ai_audit_logs_dev_runtime_insert'
      AND cmd = 'INSERT'
      AND 'aicore_dev_runtime' = ANY (roles)
  ) THEN
    RAISE EXCEPTION 'GPT02_OWNER_REVIEW_EXPECTED_INSERT_POLICY_MISSING';
  END IF;
END
$guard$;

DO $policy$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'ai_platform'
      AND tablename = 'ai_audit_logs'
      AND policyname = 'gpt02_owner_e2e_review_select_20261129'
  ) THEN
    CREATE POLICY gpt02_owner_e2e_review_select_20261129
      ON ai_platform.ai_audit_logs
      FOR SELECT
      TO aicore_dev_runtime
      USING (
        module = 'gpt02_owner_reconciliation'
        AND action = 'owner_reviewed_e2e_not_mcp_ack'
        AND resource_id = '6ae4dd6b-a5f4-83ec-8fbc-dc9526e21a96'
        AND resource_type = 'gpt02_historical_e2e_review'
        AND status = 'success'
        AND details->>'classification' = 'OWNER_REVIEWED_E2E_NOT_MCP_ACK'
        AND details->>'ownerEmail' = 'admcst001@gmail.com'
        AND details->>'mcpAckVerified' = 'false'
        AND details->>'acknowledgedAtWritten' = 'false'
        AND details->'responseIds' = '[
          "19a5f595-6a33-4fa0-a598-ae3fccb667d5",
          "ca371626-7345-4f50-883a-d789237a60df",
          "85ababa3-9ece-4d6d-8644-229d8b4eb95c"
        ]'::jsonb
      );
  END IF;
END
$policy$;

DO $verify$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'ai_platform'
      AND tablename = 'ai_audit_logs'
      AND policyname = 'gpt02_owner_e2e_review_select_20261129'
      AND cmd = 'SELECT'
      AND 'aicore_dev_runtime' = ANY (roles)
      AND qual LIKE '%gpt02_owner_reconciliation%'
      AND qual LIKE '%OWNER_REVIEWED_E2E_NOT_MCP_ACK%'
      AND qual LIKE '%admcst001@gmail.com%'
      AND qual LIKE '%mcpAckVerified%'
  ) THEN
    RAISE EXCEPTION 'GPT02_OWNER_REVIEW_SELECT_POLICY_VERIFICATION_FAILED';
  END IF;
END
$verify$;
