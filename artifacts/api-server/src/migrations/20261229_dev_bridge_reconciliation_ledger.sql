-- DEV-only source migration. Do not apply until exact-SHA review and Owner approval.
-- This ledger never updates the historical bridge command or its responses.
-- The ledger row and DB trigger form a durable terminal worker-claim fence.
BEGIN;

CREATE TABLE IF NOT EXISTS ai_platform.ai_coding_bridge_reconciliation_ledger (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  command_id uuid NOT NULL
    REFERENCES ai_platform.ai_coding_bridge_commands(id) ON DELETE RESTRICT,
  external_command_id text NOT NULL,
  snapshot_fingerprint char(64) NOT NULL
    CHECK (snapshot_fingerprint ~ '^[a-f0-9]{64}$'),
  outcome text NOT NULL
    CHECK (outcome = 'CANCELLED_NOT_EXECUTED'),
  reason_code text NOT NULL
    CHECK (reason_code = 'STALE_UNCLAIMED_DEV_WAKE'),
  reason text NOT NULL
    CHECK (length(btrim(reason)) BETWEEN 10 AND 500),
  actor_user_id integer NOT NULL,
  actor_email text NOT NULL,
  actor_role text NOT NULL
    CHECK (actor_role = 'owner'),
  evidence_json jsonb NOT NULL
    CHECK (jsonb_typeof(evidence_json) = 'object'),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT ai_coding_bridge_reconciliation_command_uidx UNIQUE (command_id)
);

CREATE INDEX IF NOT EXISTS ai_coding_bridge_reconciliation_fingerprint_idx
  ON ai_platform.ai_coding_bridge_reconciliation_ledger(snapshot_fingerprint);

ALTER TABLE ai_platform.ai_coding_bridge_reconciliation_ledger
  ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON ai_platform.ai_coding_bridge_reconciliation_ledger FROM PUBLIC;
REVOKE ALL ON ai_platform.ai_coding_bridge_reconciliation_ledger FROM anon;
REVOKE ALL ON ai_platform.ai_coding_bridge_reconciliation_ledger FROM authenticated;
GRANT USAGE ON SCHEMA ai_platform TO service_role;
GRANT SELECT, INSERT ON ai_platform.ai_coding_bridge_reconciliation_ledger TO service_role;

CREATE OR REPLACE FUNCTION ai_platform.reject_bridge_reconciliation_ledger_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'BRIDGE_RECONCILIATION_LEDGER_APPEND_ONLY';
END;
$$;

DROP TRIGGER IF EXISTS ai_coding_bridge_reconciliation_no_update_delete
  ON ai_platform.ai_coding_bridge_reconciliation_ledger;
CREATE TRIGGER ai_coding_bridge_reconciliation_no_update_delete
  BEFORE UPDATE OR DELETE
  ON ai_platform.ai_coding_bridge_reconciliation_ledger
  FOR EACH ROW
  EXECUTE FUNCTION ai_platform.reject_bridge_reconciliation_ledger_mutation();

DROP TRIGGER IF EXISTS ai_coding_bridge_reconciliation_no_truncate
  ON ai_platform.ai_coding_bridge_reconciliation_ledger;
CREATE TRIGGER ai_coding_bridge_reconciliation_no_truncate
  BEFORE TRUNCATE
  ON ai_platform.ai_coding_bridge_reconciliation_ledger
  FOR EACH STATEMENT
  EXECUTE FUNCTION ai_platform.reject_bridge_reconciliation_ledger_mutation();

-- The database itself enforces the fence, including if an older application
-- build is rolled back and no longer includes the candidate-query NOT EXISTS.
CREATE OR REPLACE FUNCTION ai_platform.reject_reconciled_bridge_command_claim()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, ai_platform
AS $$
BEGIN
  IF NEW.status = 'PROCESSING' AND EXISTS (
    SELECT 1
    FROM ai_platform.ai_coding_bridge_reconciliation_ledger AS reconciliation
    WHERE reconciliation.command_id = OLD.id
  ) THEN
    RAISE EXCEPTION 'BRIDGE_COMMAND_RECONCILED_NOT_EXECUTABLE';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS ai_coding_bridge_reconciliation_claim_fence
  ON ai_platform.ai_coding_bridge_commands;
CREATE TRIGGER ai_coding_bridge_reconciliation_claim_fence
  BEFORE UPDATE OF status
  ON ai_platform.ai_coding_bridge_commands
  FOR EACH ROW
  EXECUTE FUNCTION ai_platform.reject_reconciled_bridge_command_claim();

COMMIT;
