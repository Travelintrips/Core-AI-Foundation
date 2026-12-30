-- DEV-ONLY MANUAL MIGRATION.
-- Target CST-DEV Supabase project ref: xssrfshdrtdfupgqwfdw.
-- ADR-006 specifies that migrations are applied manually; there is no automatic runner.
-- Before execution, verify the active connection in Supabase Dashboard and use
-- SUPABASE_DATABASE_URL_DEV only. Never add this file to the production migration
-- inventory or execute it with SUPABASE_DATABASE_URL.
--
-- This ledger never updates the historical bridge command or its responses.
-- It records only CANCELLED_NOT_EXECUTED and fences all later command/response
-- mutations so the historical ACK and command remain immutable.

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
SECURITY DEFINER
SET search_path = pg_catalog, ai_platform
AS $$
BEGIN
  RAISE EXCEPTION 'BRIDGE_RECONCILIATION_LEDGER_APPEND_ONLY';
END;
$$;

ALTER FUNCTION ai_platform.reject_bridge_reconciliation_ledger_mutation() OWNER TO postgres;
REVOKE ALL ON FUNCTION ai_platform.reject_bridge_reconciliation_ledger_mutation() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION ai_platform.reject_bridge_reconciliation_ledger_mutation() TO service_role;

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

-- Once a ledger row exists, the historical command is immutable. This is
-- stronger than a status-only claim fence and remains effective after app rollback.
CREATE OR REPLACE FUNCTION ai_platform.reject_reconciled_bridge_command_claim()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, ai_platform
AS $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM ai_platform.ai_coding_bridge_reconciliation_ledger AS reconciliation
    WHERE reconciliation.command_id = OLD.id
  ) THEN
    RAISE EXCEPTION 'BRIDGE_COMMAND_RECONCILED_IMMUTABLE';
  END IF;
  RETURN NEW;
END;
$$;

ALTER FUNCTION ai_platform.reject_reconciled_bridge_command_claim() OWNER TO postgres;
REVOKE ALL ON FUNCTION ai_platform.reject_reconciled_bridge_command_claim() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION ai_platform.reject_reconciled_bridge_command_claim() TO service_role;

DROP TRIGGER IF EXISTS ai_coding_bridge_reconciliation_claim_fence
  ON ai_platform.ai_coding_bridge_commands;
CREATE TRIGGER ai_coding_bridge_reconciliation_claim_fence
  BEFORE UPDATE
  ON ai_platform.ai_coding_bridge_commands
  FOR EACH ROW
  EXECUTE FUNCTION ai_platform.reject_reconciled_bridge_command_claim();

-- Serialize new response inserts against the Owner's command-row lock. Existing
-- response updates/deletes are serialized by FOR UPDATE on response rows in the
-- reconciliation transaction. After the ledger commits, all response mutations
-- are rejected so an ACK cannot be consumed after CANCELLED_NOT_EXECUTED.
CREATE OR REPLACE FUNCTION ai_platform.reject_reconciled_bridge_response_mutation()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, ai_platform
AS $$
DECLARE
  target_command_id uuid;
BEGIN
  IF TG_OP = 'INSERT' THEN
    target_command_id := NEW.command_id;
    PERFORM 1
    FROM ai_platform.ai_coding_bridge_commands AS command
    WHERE command.id = target_command_id
    FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'BRIDGE_RESPONSE_COMMAND_NOT_FOUND';
    END IF;
    IF EXISTS (
      SELECT 1
      FROM ai_platform.ai_coding_bridge_reconciliation_ledger AS reconciliation
      WHERE reconciliation.command_id = target_command_id
    ) THEN
      RAISE EXCEPTION 'BRIDGE_RESPONSE_RECONCILED_IMMUTABLE';
    END IF;
    RETURN NEW;
  ELSIF TG_OP = 'UPDATE' THEN
    IF NEW.command_id IS DISTINCT FROM OLD.command_id THEN
      RAISE EXCEPTION 'BRIDGE_RESPONSE_COMMAND_ID_IMMUTABLE';
    END IF;
    target_command_id := OLD.command_id;
    IF EXISTS (
      SELECT 1
      FROM ai_platform.ai_coding_bridge_reconciliation_ledger AS reconciliation
      WHERE reconciliation.command_id = target_command_id
    ) THEN
      RAISE EXCEPTION 'BRIDGE_RESPONSE_RECONCILED_IMMUTABLE';
    END IF;
    RETURN NEW;
  ELSE
    target_command_id := OLD.command_id;
    IF EXISTS (
      SELECT 1
      FROM ai_platform.ai_coding_bridge_reconciliation_ledger AS reconciliation
      WHERE reconciliation.command_id = target_command_id
    ) THEN
      RAISE EXCEPTION 'BRIDGE_RESPONSE_RECONCILED_IMMUTABLE';
    END IF;
    RETURN OLD;
  END IF;
END;
$$;

ALTER FUNCTION ai_platform.reject_reconciled_bridge_response_mutation() OWNER TO postgres;
REVOKE ALL ON FUNCTION ai_platform.reject_reconciled_bridge_response_mutation() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION ai_platform.reject_reconciled_bridge_response_mutation() TO service_role;

DROP TRIGGER IF EXISTS ai_coding_bridge_reconciliation_response_fence
  ON ai_platform.ai_coding_bridge_responses;
CREATE TRIGGER ai_coding_bridge_reconciliation_response_fence
  BEFORE INSERT OR UPDATE OR DELETE
  ON ai_platform.ai_coding_bridge_responses
  FOR EACH ROW
  EXECUTE FUNCTION ai_platform.reject_reconciled_bridge_response_mutation();

COMMIT;

-- ROLLBACK:
-- Do not drop or truncate the reconciliation ledger after any record exists.
-- Routine application rollback must preserve the ledger and all command/response
-- fences. If the ledger is empty and no deployed code references these objects,
-- a separately reviewed DEV-only rollback may drop the three triggers, their
-- functions, and the empty ledger table. Never apply that rollback to PROD.
