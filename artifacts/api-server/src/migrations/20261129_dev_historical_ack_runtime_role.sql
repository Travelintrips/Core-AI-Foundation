-- The AI Core API connects to CST-DEV as aicore_dev_runtime.
-- The initial delegation migration granted access only to service_role,
-- which is not the role used by the API pool. Keep this grant DEV-specific
-- and limited to the single delegation ledger.
GRANT SELECT, INSERT, UPDATE
  ON TABLE ai_platform.ai_core_mcp_ack_delegations
  TO aicore_dev_runtime;

DROP POLICY IF EXISTS ai_core_mcp_ack_delegations_runtime_dev
  ON ai_platform.ai_core_mcp_ack_delegations;

CREATE POLICY ai_core_mcp_ack_delegations_runtime_dev
  ON ai_platform.ai_core_mcp_ack_delegations
  FOR ALL
  TO aicore_dev_runtime
  USING (true)
  WITH CHECK (true);

-- Explicitly preserve the no-delete boundary for the DEV runtime.
REVOKE DELETE, TRUNCATE, REFERENCES, TRIGGER
  ON TABLE ai_platform.ai_core_mcp_ack_delegations
  FROM aicore_dev_runtime;
