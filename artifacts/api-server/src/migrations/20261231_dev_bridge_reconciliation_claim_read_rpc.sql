-- DEV-ONLY MANUAL FORWARD MIGRATION.
-- The generic worker claim path must exclude reconciled commands without
-- granting runtime roles direct SELECT access to the append-only evidence ledger.
-- Apply only to CST-DEV after the reconciliation ledger and P1 hardening migrations.
BEGIN;

CREATE OR REPLACE FUNCTION ai_platform.is_dev_bridge_command_reconciled(
  p_command_id uuid
)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, ai_platform
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM ai_platform.ai_coding_bridge_reconciliation_ledger AS ledger
    WHERE ledger.command_id = p_command_id
  );
$$;

ALTER FUNCTION ai_platform.is_dev_bridge_command_reconciled(uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION ai_platform.is_dev_bridge_command_reconciled(uuid)
  FROM PUBLIC, anon, authenticated, aicore_dev_runtime, service_role;
GRANT EXECUTE ON FUNCTION ai_platform.is_dev_bridge_command_reconciled(uuid)
  TO aicore_dev_runtime;

COMMIT;
