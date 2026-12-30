-- DEV-ONLY MANUAL MIGRATION. Apply only to the approved CST-DEV project after
-- the ledger, Owner RPC, preview RPC, and GPT02 recovery migrations. Never
-- apply to PROD. This migration briefly blocks command/response writers while
-- atomically switching all paths to the global-gate + per-command-fence protocol.

-- Drain legacy direct ledger writers in a committed privilege transition.
-- The Owner SECURITY DEFINER RPC remains able to append; if later DDL fails,
-- direct INSERT remains disabled. Quiesce DEV bridge writers before applying.
SET lock_timeout = '10s';
BEGIN;
-- Revoke table-level and column-level INSERT from every cluster role except
-- the postgres owner. Enumerating all roles also removes inherited grants from
-- group roles; CASCADE removes any downstream grant option. PUBLIC is handled
-- explicitly because it is not a pg_roles row.
DO $privilege$
DECLARE
  v_role record;
  v_column record;
  v_table oid := to_regclass('ai_platform.ai_coding_bridge_reconciliation_ledger');
BEGIN
  IF v_table IS NULL THEN
    RAISE EXCEPTION 'BRIDGE_RECONCILIATION_LEDGER_MISSING';
  END IF;

  EXECUTE 'REVOKE INSERT ON TABLE ai_platform.ai_coding_bridge_reconciliation_ledger FROM PUBLIC CASCADE';
  FOR v_column IN
    SELECT attname FROM pg_attribute
    WHERE attrelid = v_table AND attnum > 0 AND NOT attisdropped
  LOOP
    EXECUTE format(
      'REVOKE INSERT (%I) ON TABLE ai_platform.ai_coding_bridge_reconciliation_ledger FROM PUBLIC CASCADE',
      v_column.attname
    );
  END LOOP;

  FOR v_role IN
    SELECT rolname FROM pg_roles WHERE rolname <> 'postgres'
  LOOP
    EXECUTE format(
      'REVOKE INSERT ON TABLE ai_platform.ai_coding_bridge_reconciliation_ledger FROM %I CASCADE',
      v_role.rolname
    );
    FOR v_column IN
      SELECT attname FROM pg_attribute
      WHERE attrelid = v_table AND attnum > 0 AND NOT attisdropped
    LOOP
      EXECUTE format(
        'REVOKE INSERT (%I) ON TABLE ai_platform.ai_coding_bridge_reconciliation_ledger FROM %I CASCADE',
        v_column.attname, v_role.rolname
      );
    END LOOP;
  END LOOP;

  IF EXISTS (
    SELECT 1 FROM pg_roles r
    WHERE r.rolname NOT IN ('postgres', 'pg_write_all_data') AND NOT r.rolsuper
      AND (
        has_table_privilege(r.oid, v_table, 'INSERT')
        OR EXISTS (
          SELECT 1 FROM pg_attribute a
          WHERE a.attrelid = v_table AND a.attnum > 0 AND NOT a.attisdropped
            AND has_column_privilege(r.oid, v_table, a.attnum, 'INSERT')
        )
        OR pg_has_role(r.oid, 'pg_write_all_data', 'MEMBER')
      )
  ) OR EXISTS (
    SELECT 1
    FROM pg_class c
    CROSS JOIN LATERAL aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) acl
    WHERE c.oid = v_table AND acl.grantee = 0 AND acl.privilege_type = 'INSERT'
  ) OR EXISTS (
    SELECT 1
    FROM pg_attribute a
    CROSS JOIN LATERAL aclexplode(a.attacl) acl
    WHERE a.attrelid = v_table AND a.attnum > 0 AND NOT a.attisdropped
      AND acl.grantee = 0 AND acl.privilege_type = 'INSERT'
  ) THEN
    RAISE EXCEPTION 'BRIDGE_LEDGER_EFFECTIVE_INSERT_PRIVILEGE_NOT_REVOKED_PHASE1: %',
      (SELECT string_agg(r.rolname, ',')
       FROM pg_roles r
       WHERE r.rolname <> 'postgres' AND NOT r.rolsuper
         AND (
           has_table_privilege(r.oid, v_table, 'INSERT')
           OR EXISTS (
             SELECT 1 FROM pg_attribute a
             WHERE a.attrelid = v_table AND a.attnum > 0 AND NOT a.attisdropped
               AND has_column_privilege(r.oid, v_table, a.attnum, 'INSERT')
           )
         ));
  END IF;
END;
$privilege$;
COMMIT;

BEGIN;
-- The global gate is a database-local transaction advisory lock. The key pair
-- is reserved for DEV bridge reconciliation and is intentionally not hashed.
-- Drain the legacy Owner lock order: command -> response -> actor -> ledger.
-- DEV bridge writers must be quiesced for this manual protocol transition.
DO $preflight$
DECLARE
  v_table oid := to_regclass('ai_platform.ai_coding_bridge_reconciliation_ledger');
BEGIN
  IF v_table IS NULL OR EXISTS (
    SELECT 1 FROM pg_roles r
    WHERE r.rolname NOT IN ('postgres', 'pg_write_all_data') AND NOT r.rolsuper
      AND (
        has_table_privilege(r.oid, v_table, 'INSERT')
        OR EXISTS (
          SELECT 1 FROM pg_attribute a
          WHERE a.attrelid = v_table AND a.attnum > 0 AND NOT a.attisdropped
            AND has_column_privilege(r.oid, v_table, a.attnum, 'INSERT')
        )
        OR pg_has_role(r.oid, 'pg_write_all_data', 'MEMBER')
      )
  ) OR EXISTS (
    SELECT 1
    FROM pg_class c
    CROSS JOIN LATERAL aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) acl
    WHERE c.oid = v_table AND acl.grantee = 0 AND acl.privilege_type = 'INSERT'
  ) OR EXISTS (
    SELECT 1
    FROM pg_attribute a
    CROSS JOIN LATERAL aclexplode(a.attacl) acl
    WHERE a.attrelid = v_table AND a.attnum > 0 AND NOT a.attisdropped
      AND acl.grantee = 0 AND acl.privilege_type = 'INSERT'
  ) THEN
    RAISE EXCEPTION 'BRIDGE_LEDGER_EFFECTIVE_INSERT_PRIVILEGE_NOT_REVOKED_PHASE2';
  END IF;
END;
$preflight$;
LOCK TABLE ai_platform.ai_coding_bridge_commands IN EXCLUSIVE MODE;
LOCK TABLE ai_platform.ai_coding_bridge_responses IN EXCLUSIVE MODE;
LOCK TABLE ai_platform.internal_users IN EXCLUSIVE MODE;
LOCK TABLE ai_platform.ai_coding_bridge_reconciliation_ledger IN EXCLUSIVE MODE;

-- Durable per-command state. Historical rows are backfilled below while the
-- command/response tables are write-locked. New commands receive a pending row
-- from an AFTER INSERT trigger in the same transaction as the command.
CREATE TABLE IF NOT EXISTS ai_platform.ai_coding_bridge_command_fence (
  command_id uuid PRIMARY KEY
    REFERENCES ai_platform.ai_coding_bridge_commands(id) ON DELETE CASCADE,
  state text NOT NULL DEFAULT 'pending'
    CHECK (state IN ('pending', 'committed')),
  committed_at timestamptz,
  CONSTRAINT ai_coding_bridge_command_fence_state_timestamp_check
    CHECK ((state = 'pending' AND committed_at IS NULL) OR
           (state = 'committed' AND committed_at IS NOT NULL))
);

ALTER TABLE ai_platform.ai_coding_bridge_command_fence OWNER TO postgres;
ALTER TABLE ai_platform.ai_coding_bridge_command_fence ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE ai_platform.ai_coding_bridge_command_fence
  FROM PUBLIC, anon, authenticated, aicore_dev_runtime, service_role;

INSERT INTO ai_platform.ai_coding_bridge_command_fence (command_id, state, committed_at)
SELECT c.id,
       CASE WHEN l.command_id IS NULL THEN 'pending' ELSE 'committed' END,
       CASE WHEN l.command_id IS NULL THEN NULL ELSE COALESCE(l.created_at, now()) END
FROM ai_platform.ai_coding_bridge_commands AS c
LEFT JOIN ai_platform.ai_coding_bridge_reconciliation_ledger AS l
  ON l.command_id = c.id
ON CONFLICT (command_id) DO UPDATE
SET state = CASE
      WHEN EXISTS (
        SELECT 1
        FROM ai_platform.ai_coding_bridge_reconciliation_ledger AS l
        WHERE l.command_id = EXCLUDED.command_id
      ) THEN 'committed'
      ELSE ai_platform.ai_coding_bridge_command_fence.state
    END,
    committed_at = CASE
      WHEN EXISTS (
        SELECT 1
        FROM ai_platform.ai_coding_bridge_reconciliation_ledger AS l
        WHERE l.command_id = EXCLUDED.command_id
      ) THEN COALESCE(ai_platform.ai_coding_bridge_command_fence.committed_at, EXCLUDED.committed_at, now())
      ELSE ai_platform.ai_coding_bridge_command_fence.committed_at
    END;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM ai_platform.ai_coding_bridge_commands AS c
    LEFT JOIN ai_platform.ai_coding_bridge_command_fence AS f ON f.command_id = c.id
    WHERE f.command_id IS NULL
  ) THEN
    RAISE EXCEPTION 'BRIDGE_COMMAND_FENCE_BACKFILL_INCOMPLETE';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM ai_platform.ai_coding_bridge_command_fence AS f
    WHERE (f.state = 'committed') IS DISTINCT FROM EXISTS (
      SELECT 1
      FROM ai_platform.ai_coding_bridge_reconciliation_ledger AS l
      WHERE l.command_id = f.command_id
    )
  ) THEN
    RAISE EXCEPTION 'BRIDGE_COMMAND_FENCE_LEDGER_STATE_MISMATCH';
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION ai_platform.acquire_dev_bridge_reconciliation_write_gate()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, ai_platform
AS $$
BEGIN
  -- Reserved two-int advisory key: (2075, 20261230).
  PERFORM pg_advisory_xact_lock(2075, 20261230);
  RETURN NULL;
END;
$$;
ALTER FUNCTION ai_platform.acquire_dev_bridge_reconciliation_write_gate() OWNER TO postgres;
REVOKE ALL ON FUNCTION ai_platform.acquire_dev_bridge_reconciliation_write_gate()
  FROM PUBLIC, anon, authenticated, aicore_dev_runtime;
GRANT EXECUTE ON FUNCTION ai_platform.acquire_dev_bridge_reconciliation_write_gate()
  TO service_role;

CREATE OR REPLACE FUNCTION ai_platform.ensure_dev_bridge_command_fence()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, ai_platform
AS $$
BEGIN
  INSERT INTO ai_platform.ai_coding_bridge_command_fence (command_id, state)
  VALUES (NEW.id, 'pending')
  ON CONFLICT (command_id) DO NOTHING;
  RETURN NEW;
END;
$$;
ALTER FUNCTION ai_platform.ensure_dev_bridge_command_fence() OWNER TO postgres;
REVOKE ALL ON FUNCTION ai_platform.ensure_dev_bridge_command_fence()
  FROM PUBLIC, anon, authenticated, aicore_dev_runtime;
GRANT EXECUTE ON FUNCTION ai_platform.ensure_dev_bridge_command_fence()
  TO service_role;

DROP TRIGGER IF EXISTS ai_coding_bridge_command_fence_create
  ON ai_platform.ai_coding_bridge_commands;
CREATE TRIGGER ai_coding_bridge_command_fence_create
  AFTER INSERT ON ai_platform.ai_coding_bridge_commands
  FOR EACH ROW
  EXECUTE FUNCTION ai_platform.ensure_dev_bridge_command_fence();
ALTER TABLE ai_platform.ai_coding_bridge_commands
  ENABLE ALWAYS TRIGGER ai_coding_bridge_command_fence_create;

-- Serialize changes to the Owner identity fields with reconciliation. Owner
-- reads the identity under READ COMMITTED after taking the gate and does not
-- acquire a row lock that could invert with a pre-locked application transaction.
DROP TRIGGER IF EXISTS ai_coding_bridge_owner_identity_write_gate
  ON ai_platform.internal_users;
CREATE TRIGGER ai_coding_bridge_owner_identity_write_gate
  BEFORE INSERT OR DELETE ON ai_platform.internal_users
  FOR EACH STATEMENT
  EXECUTE FUNCTION ai_platform.acquire_dev_bridge_reconciliation_write_gate();
ALTER TABLE ai_platform.internal_users
  ENABLE ALWAYS TRIGGER ai_coding_bridge_owner_identity_write_gate;

DROP TRIGGER IF EXISTS ai_coding_bridge_owner_identity_update_gate
  ON ai_platform.internal_users;
CREATE TRIGGER ai_coding_bridge_owner_identity_update_gate
  BEFORE UPDATE OF email, role, account_type, status, must_change_password
  ON ai_platform.internal_users
  FOR EACH STATEMENT
  EXECUTE FUNCTION ai_platform.acquire_dev_bridge_reconciliation_write_gate();
ALTER TABLE ai_platform.internal_users
  ENABLE ALWAYS TRIGGER ai_coding_bridge_owner_identity_update_gate;

-- Ledger insertion is part of the same protected protocol. Runtime roles may
-- read the ledger for claim exclusion but only the Owner SECURITY DEFINER RPC
-- may append it.
DROP TRIGGER IF EXISTS ai_coding_bridge_reconciliation_ledger_write_gate
  ON ai_platform.ai_coding_bridge_reconciliation_ledger;
CREATE TRIGGER ai_coding_bridge_reconciliation_ledger_write_gate
  BEFORE INSERT ON ai_platform.ai_coding_bridge_reconciliation_ledger
  FOR EACH STATEMENT
  EXECUTE FUNCTION ai_platform.acquire_dev_bridge_reconciliation_write_gate();
ALTER TABLE ai_platform.ai_coding_bridge_reconciliation_ledger
  ENABLE ALWAYS TRIGGER ai_coding_bridge_reconciliation_ledger_write_gate;
REVOKE INSERT ON ai_platform.ai_coding_bridge_reconciliation_ledger
  FROM service_role, anon, authenticated, aicore_dev_runtime;
-- A conventional FK from ledger.command_id to commands.id acquires a KEY
-- SHARE tuple lock on the command during ledger INSERT. That lock conflicts
-- with a transaction which previously took FOR UPDATE on the command and is
-- now waiting for this global gate: it would recreate a lock-order cycle.
-- The global gate + immutable command trigger provide the lifecycle guarantee;
-- replace the FK with a non-locking existence check under the same gate.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM ai_platform.ai_coding_bridge_reconciliation_ledger AS l
    LEFT JOIN ai_platform.ai_coding_bridge_commands AS c ON c.id = l.command_id
    WHERE c.id IS NULL
  ) THEN
    RAISE EXCEPTION 'BRIDGE_RECONCILIATION_LEDGER_ORPHAN_PREFLIGHT_FAILED';
  END IF;
END;
$$;

ALTER TABLE ai_platform.ai_coding_bridge_reconciliation_ledger
  DROP CONSTRAINT IF EXISTS ai_coding_bridge_reconciliation_ledger_command_id_fkey;

CREATE OR REPLACE FUNCTION ai_platform.assert_dev_bridge_reconciliation_command_exists()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, ai_platform
AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM ai_platform.ai_coding_bridge_commands AS c
    WHERE c.id = NEW.command_id
  ) THEN
    RAISE EXCEPTION 'BRIDGE_RECONCILIATION_COMMAND_NOT_FOUND';
  END IF;
  RETURN NEW;
END;
$$;
ALTER FUNCTION ai_platform.assert_dev_bridge_reconciliation_command_exists() OWNER TO postgres;
REVOKE ALL ON FUNCTION ai_platform.assert_dev_bridge_reconciliation_command_exists()
  FROM PUBLIC, anon, authenticated, aicore_dev_runtime;
GRANT EXECUTE ON FUNCTION ai_platform.assert_dev_bridge_reconciliation_command_exists()
  TO service_role;

DROP TRIGGER IF EXISTS ai_coding_bridge_reconciliation_command_exists
  ON ai_platform.ai_coding_bridge_reconciliation_ledger;
CREATE TRIGGER ai_coding_bridge_reconciliation_command_exists
  BEFORE INSERT ON ai_platform.ai_coding_bridge_reconciliation_ledger
  FOR EACH ROW
  EXECUTE FUNCTION ai_platform.assert_dev_bridge_reconciliation_command_exists();
ALTER TABLE ai_platform.ai_coding_bridge_reconciliation_ledger
  ENABLE ALWAYS TRIGGER ai_coding_bridge_reconciliation_command_exists;
-- Statement-level gate runs before the executor can acquire target row locks.
-- It is installed on every direct DML path, not merely the Owner API.
DROP TRIGGER IF EXISTS ai_coding_bridge_reconciliation_write_gate
  ON ai_platform.ai_coding_bridge_commands;
CREATE TRIGGER ai_coding_bridge_reconciliation_write_gate
  BEFORE INSERT OR UPDATE OR DELETE ON ai_platform.ai_coding_bridge_commands
  FOR EACH STATEMENT
  EXECUTE FUNCTION ai_platform.acquire_dev_bridge_reconciliation_write_gate();
ALTER TABLE ai_platform.ai_coding_bridge_commands
  ENABLE ALWAYS TRIGGER ai_coding_bridge_reconciliation_write_gate;

DROP TRIGGER IF EXISTS ai_coding_bridge_response_reconciliation_write_gate
  ON ai_platform.ai_coding_bridge_responses;
CREATE TRIGGER ai_coding_bridge_response_reconciliation_write_gate
  BEFORE INSERT OR UPDATE OR DELETE ON ai_platform.ai_coding_bridge_responses
  FOR EACH STATEMENT
  EXECUTE FUNCTION ai_platform.acquire_dev_bridge_reconciliation_write_gate();
ALTER TABLE ai_platform.ai_coding_bridge_responses
  ENABLE ALWAYS TRIGGER ai_coding_bridge_response_reconciliation_write_gate;

CREATE OR REPLACE FUNCTION ai_platform.reject_dev_bridge_command_response_truncate()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, ai_platform
AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(2075, 20261230);
  RAISE EXCEPTION 'BRIDGE_COMMAND_RESPONSE_TRUNCATE_FORBIDDEN';
END;
$$;
ALTER FUNCTION ai_platform.reject_dev_bridge_command_response_truncate() OWNER TO postgres;
REVOKE ALL ON FUNCTION ai_platform.reject_dev_bridge_command_response_truncate()
  FROM PUBLIC, anon, authenticated, aicore_dev_runtime;
GRANT EXECUTE ON FUNCTION ai_platform.reject_dev_bridge_command_response_truncate()
  TO service_role;

DROP TRIGGER IF EXISTS ai_coding_bridge_commands_no_truncate
  ON ai_platform.ai_coding_bridge_commands;
CREATE TRIGGER ai_coding_bridge_commands_no_truncate
  BEFORE TRUNCATE ON ai_platform.ai_coding_bridge_commands
  FOR EACH STATEMENT
  EXECUTE FUNCTION ai_platform.reject_dev_bridge_command_response_truncate();
ALTER TABLE ai_platform.ai_coding_bridge_commands
  ENABLE ALWAYS TRIGGER ai_coding_bridge_commands_no_truncate;

DROP TRIGGER IF EXISTS ai_coding_bridge_responses_no_truncate
  ON ai_platform.ai_coding_bridge_responses;
CREATE TRIGGER ai_coding_bridge_responses_no_truncate
  BEFORE TRUNCATE ON ai_platform.ai_coding_bridge_responses
  FOR EACH STATEMENT
  EXECUTE FUNCTION ai_platform.reject_dev_bridge_command_response_truncate();
ALTER TABLE ai_platform.ai_coding_bridge_responses
  ENABLE ALWAYS TRIGGER ai_coding_bridge_responses_no_truncate;

CREATE OR REPLACE FUNCTION ai_platform.reject_reconciled_bridge_command_claim()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, ai_platform
AS $$
DECLARE
  v_state text;
BEGIN
  -- Defense in depth. The statement-level gate has already serialized this
  -- writer before the executor acquired OLD's tuple lock.
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'BRIDGE_RECONCILIATION_REQUIRES_READ_COMMITTED'
      USING ERRCODE = '25001';
  END IF;

  SELECT state INTO v_state
  FROM ai_platform.ai_coding_bridge_command_fence
  WHERE command_id = OLD.id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'BRIDGE_COMMAND_FENCE_MISSING';
  END IF;

  IF v_state = 'committed' OR EXISTS (
    SELECT 1
    FROM ai_platform.ai_coding_bridge_reconciliation_ledger AS reconciliation
    WHERE reconciliation.command_id = OLD.id
  ) THEN
    RAISE EXCEPTION 'BRIDGE_COMMAND_RECONCILED_IMMUTABLE';
  END IF;

  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$;
ALTER FUNCTION ai_platform.reject_reconciled_bridge_command_claim() OWNER TO postgres;
REVOKE ALL ON FUNCTION ai_platform.reject_reconciled_bridge_command_claim()
  FROM PUBLIC, anon, authenticated, aicore_dev_runtime;
GRANT EXECUTE ON FUNCTION ai_platform.reject_reconciled_bridge_command_claim()
  TO service_role;

DROP TRIGGER IF EXISTS ai_coding_bridge_reconciliation_claim_fence
  ON ai_platform.ai_coding_bridge_commands;
CREATE TRIGGER ai_coding_bridge_reconciliation_claim_fence
  BEFORE UPDATE OR DELETE ON ai_platform.ai_coding_bridge_commands
  FOR EACH ROW
  EXECUTE FUNCTION ai_platform.reject_reconciled_bridge_command_claim();
ALTER TABLE ai_platform.ai_coding_bridge_commands
  ENABLE ALWAYS TRIGGER ai_coding_bridge_reconciliation_claim_fence;

CREATE OR REPLACE FUNCTION ai_platform.reject_reconciled_bridge_response_mutation()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, ai_platform
AS $$
DECLARE
  target_command_id uuid;
  v_state text;
BEGIN
  -- The statement-level gate is acquired before the executor locks the row.
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'BRIDGE_RECONCILIATION_REQUIRES_READ_COMMITTED'
      USING ERRCODE = '25001';
  END IF;

  IF TG_OP = 'INSERT' THEN
    target_command_id := NEW.command_id;
  ELSE
    target_command_id := OLD.command_id;
  END IF;

  IF TG_OP = 'UPDATE' AND NEW.command_id IS DISTINCT FROM OLD.command_id THEN
    RAISE EXCEPTION 'BRIDGE_RESPONSE_COMMAND_ID_IMMUTABLE';
  END IF;

  SELECT state INTO v_state
  FROM ai_platform.ai_coding_bridge_command_fence
  WHERE command_id = target_command_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'BRIDGE_COMMAND_FENCE_MISSING';
  END IF;

  IF v_state = 'committed' OR EXISTS (
    SELECT 1
    FROM ai_platform.ai_coding_bridge_reconciliation_ledger AS reconciliation
    WHERE reconciliation.command_id = target_command_id
  ) THEN
    RAISE EXCEPTION 'BRIDGE_RESPONSE_RECONCILED_IMMUTABLE';
  END IF;

  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$;
ALTER FUNCTION ai_platform.reject_reconciled_bridge_response_mutation() OWNER TO postgres;
REVOKE ALL ON FUNCTION ai_platform.reject_reconciled_bridge_response_mutation()
  FROM PUBLIC, anon, authenticated, aicore_dev_runtime;
GRANT EXECUTE ON FUNCTION ai_platform.reject_reconciled_bridge_response_mutation()
  TO service_role;

DROP TRIGGER IF EXISTS ai_coding_bridge_reconciliation_response_fence
  ON ai_platform.ai_coding_bridge_responses;
CREATE TRIGGER ai_coding_bridge_reconciliation_response_fence
  BEFORE INSERT OR UPDATE OR DELETE ON ai_platform.ai_coding_bridge_responses
  FOR EACH ROW
  EXECUTE FUNCTION ai_platform.reject_reconciled_bridge_response_mutation();
ALTER TABLE ai_platform.ai_coding_bridge_responses
  ENABLE ALWAYS TRIGGER ai_coding_bridge_reconciliation_response_fence;

CREATE OR REPLACE FUNCTION ai_platform.record_dev_bridge_command_reconciliation(
  p_command_id uuid,
  p_expected_snapshot jsonb,
  p_expected_fingerprint text,
  p_reason text,
  p_actor_user_id integer,
  p_actor_email text,
  p_evidence jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, ai_platform
AS $$
DECLARE
  v_actor ai_platform.internal_users%ROWTYPE;
  v_command ai_platform.ai_coding_bridge_commands%ROWTYPE;
  v_fence ai_platform.ai_coding_bridge_command_fence%ROWTYPE;
  v_snapshot jsonb;
  v_existing ai_platform.ai_coding_bridge_reconciliation_ledger%ROWTYPE;
  v_ledger_id uuid;
  v_response_count integer;
  v_response_kind text;
  v_acknowledged_at timestamptz;
  v_evidence jsonb;
  v_fence_updated integer;
BEGIN
  IF p_command_id IS NULL OR p_expected_snapshot IS NULL OR
     p_expected_fingerprint IS NULL OR p_expected_fingerprint !~ '^[a-f0-9]{64}$' OR
     length(btrim(coalesce(p_reason, ''))) NOT BETWEEN 10 AND 500 OR
     p_actor_user_id IS NULL OR p_actor_user_id < 1 OR
     length(btrim(coalesce(p_actor_email, ''))) = 0 OR
     (p_evidence IS NOT NULL AND jsonb_typeof(p_evidence) <> 'object') THEN
    RETURN jsonb_build_object('recorded', false, 'code', 'HOLD', 'reasonCode', 'OWNER_INPUT_INVALID');
  END IF;

  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RETURN jsonb_build_object('recorded', false, 'code', 'HOLD', 'reasonCode', 'OWNER_REQUIRES_READ_COMMITTED');
  END IF;

  v_evidence := coalesce(p_evidence, '{}'::jsonb);

  -- Must be the first lock acquired by Owner reconciliation. Every direct
  -- command/response DML acquires this same gate in BEFORE STATEMENT triggers.
  -- Owner uses READ COMMITTED + MVCC reads and deliberately takes no tuple
  -- locks on command/response/actor rows after acquiring the gate.
  PERFORM pg_advisory_xact_lock(2075, 20261230);

  -- Check existence before the cascading fence lookup. A command deleted
  -- after preview is a normal NOT_FOUND, not a missing-fence invariant failure.
  -- This remains an MVCC read and takes no command/response tuple lock.
  SELECT * INTO v_command
  FROM ai_platform.ai_coding_bridge_commands
  WHERE id = p_command_id;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('recorded', false, 'code', 'NOT_FOUND');
  END IF;

  SELECT * INTO v_fence
  FROM ai_platform.ai_coding_bridge_command_fence
  WHERE command_id = p_command_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'BRIDGE_COMMAND_FENCE_MISSING';
  END IF;

  SELECT * INTO v_actor
  FROM ai_platform.internal_users
  WHERE id = p_actor_user_id;
  IF NOT FOUND OR v_actor.role IS DISTINCT FROM 'owner' OR v_actor.account_type IS DISTINCT FROM 'internal' OR
     v_actor.status IS DISTINCT FROM 'active' OR v_actor.must_change_password IS DISTINCT FROM false OR
     v_actor.email IS NULL OR lower(btrim(v_actor.email)) <> lower(btrim(p_actor_email)) THEN
    RETURN jsonb_build_object('recorded', false, 'code', 'HOLD', 'reasonCode', 'OWNER_IDENTITY_REJECTED');
  END IF;

  SELECT count(*)::integer,
         (array_agg(kind ORDER BY created_at, id))[1],
         (array_agg(acknowledged_at ORDER BY created_at, id))[1]
    INTO v_response_count, v_response_kind, v_acknowledged_at
  FROM ai_platform.ai_coding_bridge_responses
  WHERE command_id = p_command_id;

  SELECT jsonb_build_object(
    'id', c.id::text,
    'externalCommandId', c.external_command_id,
    'source', c.source,
    'commandType', c.command_type,
    'status', c.status,
    'taskId', c.task_id::text,
    'instruction', c.instruction,
    'createdAt', to_char(c.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'metadata', coalesce(c.metadata_json, '{}'::jsonb),
    'authority', coalesce(c.authority_json, '{}'::jsonb),
    'responses', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
        'id', r.id::text,
        'kind', r.kind,
        'acknowledgedAt', CASE WHEN r.acknowledged_at IS NULL THEN NULL
          ELSE to_char(r.acknowledged_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') END
      ) ORDER BY r.created_at, r.id)
      FROM ai_platform.ai_coding_bridge_responses r
      WHERE r.command_id = c.id
    ), '[]'::jsonb)
  ) INTO v_snapshot
  FROM ai_platform.ai_coding_bridge_commands c
  WHERE c.id = p_command_id;

  IF v_snapshot IS DISTINCT FROM p_expected_snapshot THEN
    RETURN jsonb_build_object('recorded', false, 'code', 'STALE_SNAPSHOT');
  END IF;

  IF v_command.source IS DISTINCT FROM 'ai-core' OR v_command.command_type IS DISTINCT FROM 'EXTERNAL_AGENT_WORK' OR
     v_command.status IS DISTINCT FROM 'RECEIVED' OR v_command.task_id IS NOT NULL OR
     v_command.metadata_json->>'assignedClientId' IS DISTINCT FROM 'openclaw-dell-chatgpt-wake-dev' OR
     v_command.metadata_json->>'capability' IS DISTINCT FROM 'chatgpt:wake' OR
     v_command.metadata_json->'devOnly' IS DISTINCT FROM 'true'::jsonb OR
     v_command.metadata_json->'explicitWorkerTarget' IS DISTINCT FROM 'true'::jsonb OR
     v_command.metadata_json ? 'claimToken' OR
     v_command.metadata_json ? 'claimLeaseExpiresAt' OR
     v_command.metadata_json ? 'claimedBy' OR
     v_command.metadata_json ? 'claimedAt' OR
     v_response_count <> 1 OR v_response_kind IS DISTINCT FROM 'ACK' OR v_acknowledged_at IS NOT NULL OR
     v_command.created_at IS NULL OR v_command.created_at > now() - interval '24 hours' THEN
    RETURN jsonb_build_object('recorded', false, 'code', 'HOLD', 'reasonCode', 'DATABASE_ELIGIBILITY_REJECTED');
  END IF;

  SELECT * INTO v_existing
  FROM ai_platform.ai_coding_bridge_reconciliation_ledger
  WHERE command_id = p_command_id
  LIMIT 1;
  IF FOUND THEN
    IF v_fence.state IS DISTINCT FROM 'committed' THEN
      RAISE EXCEPTION 'BRIDGE_COMMAND_FENCE_LEDGER_STATE_MISMATCH';
    END IF;
    IF v_existing.snapshot_fingerprint = p_expected_fingerprint AND
       v_existing.outcome = 'CANCELLED_NOT_EXECUTED' AND
       v_existing.reason = btrim(p_reason) AND
       v_existing.actor_user_id = p_actor_user_id AND
       lower(v_existing.actor_email) = lower(v_actor.email) AND
       v_existing.actor_role = 'owner' THEN
      RETURN jsonb_build_object('recorded', true, 'alreadyRecorded', true,
        'ledgerEntryId', v_existing.id::text, 'commandId', p_command_id::text,
        'outcome', 'CANCELLED_NOT_EXECUTED', 'fingerprint', p_expected_fingerprint);
    END IF;
    RETURN jsonb_build_object('recorded', false, 'code', 'ALREADY_RECONCILED');
  END IF;

  IF v_fence.state IS DISTINCT FROM 'pending' THEN
    RAISE EXCEPTION 'BRIDGE_COMMAND_FENCE_LEDGER_STATE_MISMATCH';
  END IF;

  INSERT INTO ai_platform.ai_coding_bridge_reconciliation_ledger (
    command_id, external_command_id, snapshot_fingerprint, outcome,
    reason_code, reason, actor_user_id, actor_email, actor_role, evidence_json
  ) VALUES (
    p_command_id, v_command.external_command_id, p_expected_fingerprint,
    'CANCELLED_NOT_EXECUTED', 'STALE_UNCLAIMED_DEV_WAKE', btrim(p_reason),
    v_actor.id, v_actor.email, 'owner', v_evidence
  ) RETURNING id INTO v_ledger_id;

  UPDATE ai_platform.ai_coding_bridge_command_fence
  SET state = 'committed', committed_at = clock_timestamp()
  WHERE command_id = p_command_id AND state = 'pending';
  GET DIAGNOSTICS v_fence_updated = ROW_COUNT;
  IF v_fence_updated <> 1 THEN
    RAISE EXCEPTION 'BRIDGE_COMMAND_FENCE_COMMIT_FAILED';
  END IF;

  RETURN jsonb_build_object('recorded', true, 'alreadyRecorded', false,
    'ledgerEntryId', v_ledger_id::text, 'commandId', p_command_id::text,
    'outcome', 'CANCELLED_NOT_EXECUTED', 'fingerprint', p_expected_fingerprint);
END;
$$;
ALTER FUNCTION ai_platform.record_dev_bridge_command_reconciliation(uuid, jsonb, text, text, integer, text, jsonb) OWNER TO postgres;
REVOKE ALL ON FUNCTION ai_platform.record_dev_bridge_command_reconciliation(uuid, jsonb, text, text, integer, text, jsonb)
  FROM PUBLIC, anon, authenticated, aicore_dev_runtime;
GRANT EXECUTE ON FUNCTION ai_platform.record_dev_bridge_command_reconciliation(uuid, jsonb, text, text, integer, text, jsonb)
  TO service_role;

COMMIT;

NOTIFY pgrst, 'reload schema';
