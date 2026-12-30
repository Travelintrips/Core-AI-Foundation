BEGIN;

-- DEV-only read path for the Owner reconciliation preview.
-- The API calls this only after requireAuth + owner-role + password-change gates.
-- The wrapper is SECURITY INVOKER and callable only by server-side service_role.
-- This deliberately avoids broadening aicore_dev_runtime command SELECT or weakening RLS.

CREATE OR REPLACE FUNCTION ai_platform.preview_dev_bridge_command_reconciliation(p_command_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, ai_platform
AS $$
DECLARE
  v_command ai_platform.ai_coding_bridge_commands%ROWTYPE;
  v_snapshot jsonb;
  v_ledger_entry_id text;
BEGIN
  IF p_command_id IS NULL THEN
    RETURN jsonb_build_object('found', false, 'commandId', NULL);
  END IF;

  SELECT * INTO v_command
  FROM ai_platform.ai_coding_bridge_commands
  WHERE id = p_command_id;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('found', false, 'commandId', p_command_id::text);
  END IF;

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

  SELECT id::text INTO v_ledger_entry_id
  FROM ai_platform.ai_coding_bridge_reconciliation_ledger
  WHERE command_id = p_command_id
  LIMIT 1;

  RETURN jsonb_build_object(
    'found', true,
    'commandId', p_command_id::text,
    'snapshot', v_snapshot,
    'ledgerEntryId', v_ledger_entry_id
  );
END;
$$;

ALTER FUNCTION ai_platform.preview_dev_bridge_command_reconciliation(uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION ai_platform.preview_dev_bridge_command_reconciliation(uuid) FROM PUBLIC, anon, authenticated, aicore_dev_runtime;
GRANT EXECUTE ON FUNCTION ai_platform.preview_dev_bridge_command_reconciliation(uuid) TO service_role;

CREATE OR REPLACE FUNCTION public.preview_dev_bridge_command_reconciliation_rpc(p_command_id uuid)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = pg_catalog, public
AS $$
  SELECT ai_platform.preview_dev_bridge_command_reconciliation(p_command_id);
$$;

ALTER FUNCTION public.preview_dev_bridge_command_reconciliation_rpc(uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.preview_dev_bridge_command_reconciliation_rpc(uuid) FROM PUBLIC, anon, authenticated, aicore_dev_runtime;
GRANT EXECUTE ON FUNCTION public.preview_dev_bridge_command_reconciliation_rpc(uuid) TO service_role;

DO $acl$
DECLARE
  v_function record;
  v_grantee record;
BEGIN
  FOR v_function IN
    SELECT p.oid, p.oid::regprocedure AS signature
    FROM pg_proc p
    WHERE p.oid IN (
      'ai_platform.preview_dev_bridge_command_reconciliation(uuid)'::regprocedure,
      'public.preview_dev_bridge_command_reconciliation_rpc(uuid)'::regprocedure
    )
  LOOP
    -- Enumerate every cluster role, not only direct ACL entries. This
    -- also normalizes grants inherited through group roles and handles
    -- legacy ACL entries regardless of how CREATE OR REPLACE preserved them.
    FOR v_grantee IN
      SELECT r.rolname
      FROM pg_roles r
      WHERE r.rolname NOT IN ('postgres', 'service_role')
    LOOP
      EXECUTE format('REVOKE ALL ON FUNCTION %s FROM %I', v_function.signature, v_grantee.rolname);
    END LOOP;
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', v_function.signature);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', v_function.signature);
  END LOOP;

  IF EXISTS (
    SELECT 1
    FROM pg_roles r
    CROSS JOIN pg_proc p
    WHERE p.oid IN (
      'ai_platform.preview_dev_bridge_command_reconciliation(uuid)'::regprocedure,
      'public.preview_dev_bridge_command_reconciliation_rpc(uuid)'::regprocedure
    )
      -- PostgreSQL superusers inherently execute every function. The
      -- PostgREST authenticator is the one trusted connection broker allowed
      -- to SET ROLE service_role; it receives no direct function ACL grant.
      -- Application roles may neither execute nor become service_role.
      AND r.rolname NOT IN ('postgres', 'service_role', 'authenticator')
      AND NOT r.rolsuper
      AND (
        has_function_privilege(r.oid, p.oid, 'EXECUTE')
        OR pg_has_role(r.oid, 'service_role', 'MEMBER')
      )
  ) THEN
    RAISE EXCEPTION 'OWNER_RECONCILIATION_RPC_EFFECTIVE_EXECUTE_ALLOWLIST_VIOLATION';
  END IF;
END;
$acl$;

COMMIT;

NOTIFY pgrst, 'reload schema';
