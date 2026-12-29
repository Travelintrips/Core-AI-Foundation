-- DEV-only owner reconciliation RPC. The exposed public wrappers are SECURITY INVOKER;
-- privileged reads/writes remain in non-exposed ai_platform SECURITY DEFINER functions.
-- Only the server-side service_role may execute the wrappers.

CREATE OR REPLACE FUNCTION ai_platform.read_dev_bridge_reconciliation_entry(p_command_id uuid)
RETURNS text
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, ai_platform
AS $$
  SELECT id::text
  FROM ai_platform.ai_coding_bridge_reconciliation_ledger
  WHERE command_id = p_command_id
  LIMIT 1;
$$;
ALTER FUNCTION ai_platform.read_dev_bridge_reconciliation_entry(uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION ai_platform.read_dev_bridge_reconciliation_entry(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION ai_platform.read_dev_bridge_reconciliation_entry(uuid) TO service_role;

CREATE OR REPLACE FUNCTION public.read_dev_bridge_reconciliation_entry(p_command_id uuid)
RETURNS text
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = pg_catalog, public
AS $$
  SELECT ai_platform.read_dev_bridge_reconciliation_entry(p_command_id);
$$;
REVOKE ALL ON FUNCTION public.read_dev_bridge_reconciliation_entry(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.read_dev_bridge_reconciliation_entry(uuid) TO service_role;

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
  v_snapshot jsonb;
  v_existing ai_platform.ai_coding_bridge_reconciliation_ledger%ROWTYPE;
  v_ledger_id uuid;
  v_response_count integer;
  v_response_kind text;
  v_acknowledged_at timestamptz;
BEGIN
  IF p_command_id IS NULL OR p_expected_snapshot IS NULL OR
     p_expected_fingerprint IS NULL OR p_expected_fingerprint !~ '^[a-f0-9]{64}$' OR
     length(btrim(coalesce(p_reason, ''))) NOT BETWEEN 10 AND 500 OR
     p_actor_user_id IS NULL OR p_actor_user_id < 1 OR
     length(btrim(coalesce(p_actor_email, ''))) = 0 OR
     jsonb_typeof(coalesce(p_evidence, '{}'::jsonb)) <> 'object' THEN
    RETURN jsonb_build_object('recorded', false, 'code', 'HOLD', 'reasonCode', 'OWNER_INPUT_INVALID');
  END IF;

  SELECT * INTO v_actor
  FROM ai_platform.internal_users
  WHERE id = p_actor_user_id
  FOR SHARE;
  IF NOT FOUND OR v_actor.role <> 'owner' OR v_actor.account_type <> 'internal' OR
     v_actor.status <> 'active' OR v_actor.must_change_password OR
     lower(v_actor.email) <> lower(btrim(p_actor_email)) THEN
    RETURN jsonb_build_object('recorded', false, 'code', 'HOLD', 'reasonCode', 'OWNER_IDENTITY_REJECTED');
  END IF;

  SELECT * INTO v_command
  FROM ai_platform.ai_coding_bridge_commands
  WHERE id = p_command_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('recorded', false, 'code', 'NOT_FOUND');
  END IF;

  PERFORM 1
  FROM ai_platform.ai_coding_bridge_responses
  WHERE command_id = p_command_id
  ORDER BY created_at, id
  FOR UPDATE;

  SELECT count(*)::integer,
         min(kind),
         min(acknowledged_at)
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

  -- Recheck the core eligibility invariants under the same command/response locks.
  IF v_command.source <> 'ai-core' OR v_command.command_type <> 'EXTERNAL_AGENT_WORK' OR
     v_command.status <> 'RECEIVED' OR v_command.task_id IS NOT NULL OR
     v_command.metadata_json->>'assignedClientId' <> 'openclaw-dell-chatgpt-wake-dev' OR
     v_command.metadata_json->>'capability' <> 'chatgpt:wake' OR
     v_command.metadata_json->>'devOnly' <> 'true' OR
     v_command.metadata_json->>'explicitWorkerTarget' <> 'true' OR
     v_command.metadata_json ? 'claimToken' OR
     v_command.metadata_json ? 'claimLeaseExpiresAt' OR
     v_command.metadata_json ? 'claimedBy' OR
     v_command.metadata_json ? 'claimedAt' OR
     v_response_count <> 1 OR v_response_kind <> 'ACK' OR v_acknowledged_at IS NOT NULL OR
     v_command.created_at > now() - interval '24 hours' THEN
    RETURN jsonb_build_object('recorded', false, 'code', 'HOLD', 'reasonCode', 'DATABASE_ELIGIBILITY_REJECTED');
  END IF;

  SELECT * INTO v_existing
  FROM ai_platform.ai_coding_bridge_reconciliation_ledger
  WHERE command_id = p_command_id
  LIMIT 1;
  IF FOUND THEN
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

  INSERT INTO ai_platform.ai_coding_bridge_reconciliation_ledger (
    command_id, external_command_id, snapshot_fingerprint, outcome,
    reason_code, reason, actor_user_id, actor_email, actor_role, evidence_json
  ) VALUES (
    p_command_id, v_command.external_command_id, p_expected_fingerprint,
    'CANCELLED_NOT_EXECUTED', 'STALE_UNCLAIMED_DEV_WAKE', btrim(p_reason),
    v_actor.id, v_actor.email, 'owner', p_evidence
  ) RETURNING id INTO v_ledger_id;

  RETURN jsonb_build_object('recorded', true, 'alreadyRecorded', false,
    'ledgerEntryId', v_ledger_id::text, 'commandId', p_command_id::text,
    'outcome', 'CANCELLED_NOT_EXECUTED', 'fingerprint', p_expected_fingerprint);
END;
$$;
ALTER FUNCTION ai_platform.record_dev_bridge_command_reconciliation(uuid, jsonb, text, text, integer, text, jsonb) OWNER TO postgres;
REVOKE ALL ON FUNCTION ai_platform.record_dev_bridge_command_reconciliation(uuid, jsonb, text, text, integer, text, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION ai_platform.record_dev_bridge_command_reconciliation(uuid, jsonb, text, text, integer, text, jsonb) TO service_role;

CREATE OR REPLACE FUNCTION public.record_dev_bridge_command_reconciliation_rpc(
  p_command_id uuid,
  p_expected_snapshot jsonb,
  p_expected_fingerprint text,
  p_reason text,
  p_actor_user_id integer,
  p_actor_email text,
  p_evidence jsonb
)
RETURNS jsonb
LANGUAGE sql
SECURITY INVOKER
SET search_path = pg_catalog, public
AS $$
  SELECT ai_platform.record_dev_bridge_command_reconciliation(
    p_command_id, p_expected_snapshot, p_expected_fingerprint,
    p_reason, p_actor_user_id, p_actor_email, p_evidence
  );
$$;
REVOKE ALL ON FUNCTION public.record_dev_bridge_command_reconciliation_rpc(uuid, jsonb, text, text, integer, text, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_dev_bridge_command_reconciliation_rpc(uuid, jsonb, text, text, integer, text, jsonb) TO service_role;
) OR
     length(btrim(coalesce(p_reason, ''))) NOT BETWEEN 10 AND 500 OR
     p_actor_user_id IS NULL OR p_actor_user_id < 1 OR
     length(btrim(coalesce(p_actor_email, ''))) = 0 OR
     jsonb_typeof(coalesce(p_evidence, '{}'::jsonb)) <> 'object' THEN
    RETURN jsonb_build_object('recorded', false, 'code', 'HOLD', 'reasonCode', 'OWNER_INPUT_INVALID');
  END IF;

  SELECT * INTO v_actor
  FROM ai_platform.internal_users
  WHERE id = p_actor_user_id
  FOR SHARE;
  IF NOT FOUND OR v_actor.role <> 'owner' OR v_actor.account_type <> 'internal' OR
     v_actor.status <> 'active' OR v_actor.must_change_password OR
     lower(v_actor.email) <> lower(btrim(p_actor_email)) THEN
    RETURN jsonb_build_object('recorded', false, 'code', 'HOLD', 'reasonCode', 'OWNER_IDENTITY_REJECTED');
  END IF;

  SELECT * INTO v_command
  FROM ai_platform.ai_coding_bridge_commands
  WHERE id = p_command_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('recorded', false, 'code', 'NOT_FOUND');
  END IF;

  PERFORM 1
  FROM ai_platform.ai_coding_bridge_responses
  WHERE command_id = p_command_id
  ORDER BY created_at, id
  FOR UPDATE;

  SELECT count(*)::integer,
         min(kind),
         min(acknowledged_at)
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

  -- Recheck the core eligibility invariants under the same command/response locks.
  IF v_command.source <> 'ai-core' OR v_command.command_type <> 'EXTERNAL_AGENT_WORK' OR
     v_command.status <> 'RECEIVED' OR v_command.task_id IS NOT NULL OR
     v_command.metadata_json->>'assignedClientId' <> 'openclaw-dell-chatgpt-wake-dev' OR
     v_command.metadata_json->>'capability' <> 'chatgpt:wake' OR
     v_command.metadata_json->>'devOnly' <> 'true' OR
     v_command.metadata_json->>'explicitWorkerTarget' <> 'true' OR
     v_command.metadata_json ? 'claimToken' OR
     v_command.metadata_json ? 'claimLeaseExpiresAt' OR
     v_command.metadata_json ? 'claimedBy' OR
     v_command.metadata_json ? 'claimedAt' OR
     v_response_count <> 1 OR v_response_kind <> 'ACK' OR v_acknowledged_at IS NOT NULL OR
     v_command.created_at > now() - interval '24 hours' THEN
    RETURN jsonb_build_object('recorded', false, 'code', 'HOLD', 'reasonCode', 'DATABASE_ELIGIBILITY_REJECTED');
  END IF;

  SELECT * INTO v_existing
  FROM ai_platform.ai_coding_bridge_reconciliation_ledger
  WHERE command_id = p_command_id
  LIMIT 1;
  IF FOUND THEN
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

  INSERT INTO ai_platform.ai_coding_bridge_reconciliation_ledger (
    command_id, external_command_id, snapshot_fingerprint, outcome,
    reason_code, reason, actor_user_id, actor_email, actor_role, evidence_json
  ) VALUES (
    p_command_id, v_command.external_command_id, p_expected_fingerprint,
    'CANCELLED_NOT_EXECUTED', 'STALE_UNCLAIMED_DEV_WAKE', btrim(p_reason),
    v_actor.id, v_actor.email, 'owner', p_evidence
  ) RETURNING id INTO v_ledger_id;

  RETURN jsonb_build_object('recorded', true, 'alreadyRecorded', false,
    'ledgerEntryId', v_ledger_id::text, 'commandId', p_command_id::text,
    'outcome', 'CANCELLED_NOT_EXECUTED', 'fingerprint', p_expected_fingerprint);
END;
$$;
ALTER FUNCTION ai_platform.record_dev_bridge_command_reconciliation(uuid, jsonb, text, text, integer, text, jsonb) OWNER TO postgres;
REVOKE ALL ON FUNCTION ai_platform.record_dev_bridge_command_reconciliation(uuid, jsonb, text, text, integer, text, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION ai_platform.record_dev_bridge_command_reconciliation(uuid, jsonb, text, text, integer, text, jsonb) TO service_role;

CREATE OR REPLACE FUNCTION public.record_dev_bridge_command_reconciliation_rpc(
  p_command_id uuid,
  p_expected_snapshot jsonb,
  p_expected_fingerprint text,
  p_reason text,
  p_actor_user_id integer,
  p_actor_email text,
  p_evidence jsonb
)
RETURNS jsonb
LANGUAGE sql
SECURITY INVOKER
SET search_path = pg_catalog, public
AS $$
  SELECT ai_platform.record_dev_bridge_command_reconciliation(
    p_command_id, p_expected_snapshot, p_expected_fingerprint,
    p_reason, p_actor_user_id, p_actor_email, p_evidence
  );
$$;
REVOKE ALL ON FUNCTION public.record_dev_bridge_command_reconciliation_rpc(uuid, jsonb, text, text, integer, text, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_dev_bridge_command_reconciliation_rpc(uuid, jsonb, text, text, integer, text, jsonb) TO service_role;

NOTIFY pgrst, 'reload schema';
 OR
     length(btrim(coalesce(p_reason, ''))) NOT BETWEEN 10 AND 500 OR
     p_actor_user_id IS NULL OR p_actor_user_id < 1 OR
     length(btrim(coalesce(p_actor_email, ''))) = 0 OR
     jsonb_typeof(coalesce(p_evidence, '{}'::jsonb)) <> 'object' THEN
    RETURN jsonb_build_object('recorded', false, 'code', 'HOLD', 'reasonCode', 'OWNER_INPUT_INVALID');
  END IF;

  SELECT * INTO v_actor
  FROM ai_platform.internal_users
  WHERE id = p_actor_user_id
  FOR SHARE;
  IF NOT FOUND OR v_actor.role <> 'owner' OR v_actor.account_type <> 'internal' OR
     v_actor.status <> 'active' OR v_actor.must_change_password OR
     lower(v_actor.email) <> lower(btrim(p_actor_email)) THEN
    RETURN jsonb_build_object('recorded', false, 'code', 'HOLD', 'reasonCode', 'OWNER_IDENTITY_REJECTED');
  END IF;

  SELECT * INTO v_command
  FROM ai_platform.ai_coding_bridge_commands
  WHERE id = p_command_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('recorded', false, 'code', 'NOT_FOUND');
  END IF;

  PERFORM 1
  FROM ai_platform.ai_coding_bridge_responses
  WHERE command_id = p_command_id
  ORDER BY created_at, id
  FOR UPDATE;

  SELECT count(*)::integer,
         min(kind),
         min(acknowledged_at)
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

  -- Recheck the core eligibility invariants under the same command/response locks.
  IF v_command.source <> 'ai-core' OR v_command.command_type <> 'EXTERNAL_AGENT_WORK' OR
     v_command.status <> 'RECEIVED' OR v_command.task_id IS NOT NULL OR
     v_command.metadata_json->>'assignedClientId' <> 'openclaw-dell-chatgpt-wake-dev' OR
     v_command.metadata_json->>'capability' <> 'chatgpt:wake' OR
     v_command.metadata_json->>'devOnly' <> 'true' OR
     v_command.metadata_json->>'explicitWorkerTarget' <> 'true' OR
     v_command.metadata_json ? 'claimToken' OR
     v_command.metadata_json ? 'claimLeaseExpiresAt' OR
     v_command.metadata_json ? 'claimedBy' OR
     v_command.metadata_json ? 'claimedAt' OR
     v_response_count <> 1 OR v_response_kind <> 'ACK' OR v_acknowledged_at IS NOT NULL OR
     v_command.created_at > now() - interval '24 hours' THEN
    RETURN jsonb_build_object('recorded', false, 'code', 'HOLD', 'reasonCode', 'DATABASE_ELIGIBILITY_REJECTED');
  END IF;

  SELECT * INTO v_existing
  FROM ai_platform.ai_coding_bridge_reconciliation_ledger
  WHERE command_id = p_command_id
  LIMIT 1;
  IF FOUND THEN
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

  INSERT INTO ai_platform.ai_coding_bridge_reconciliation_ledger (
    command_id, external_command_id, snapshot_fingerprint, outcome,
    reason_code, reason, actor_user_id, actor_email, actor_role, evidence_json
  ) VALUES (
    p_command_id, v_command.external_command_id, p_expected_fingerprint,
    'CANCELLED_NOT_EXECUTED', 'STALE_UNCLAIMED_DEV_WAKE', btrim(p_reason),
    v_actor.id, v_actor.email, 'owner', p_evidence
  ) RETURNING id INTO v_ledger_id;

  RETURN jsonb_build_object('recorded', true, 'alreadyRecorded', false,
    'ledgerEntryId', v_ledger_id::text, 'commandId', p_command_id::text,
    'outcome', 'CANCELLED_NOT_EXECUTED', 'fingerprint', p_expected_fingerprint);
END;
$$;
ALTER FUNCTION ai_platform.record_dev_bridge_command_reconciliation(uuid, jsonb, text, text, integer, text, jsonb) OWNER TO postgres;
REVOKE ALL ON FUNCTION ai_platform.record_dev_bridge_command_reconciliation(uuid, jsonb, text, text, integer, text, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION ai_platform.record_dev_bridge_command_reconciliation(uuid, jsonb, text, text, integer, text, jsonb) TO service_role;

CREATE OR REPLACE FUNCTION public.record_dev_bridge_command_reconciliation_rpc(
  p_command_id uuid,
  p_expected_snapshot jsonb,
  p_expected_fingerprint text,
  p_reason text,
  p_actor_user_id integer,
  p_actor_email text,
  p_evidence jsonb
)
RETURNS jsonb
LANGUAGE sql
SECURITY INVOKER
SET search_path = pg_catalog, public
AS $$
  SELECT ai_platform.record_dev_bridge_command_reconciliation(
    p_command_id, p_expected_snapshot, p_expected_fingerprint,
    p_reason, p_actor_user_id, p_actor_email, p_evidence
  );
$$;
REVOKE ALL ON FUNCTION public.record_dev_bridge_command_reconciliation_rpc(uuid, jsonb, text, text, integer, text, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_dev_bridge_command_reconciliation_rpc(uuid, jsonb, text, text, integer, text, jsonb) TO service_role;
) OR
     length(btrim(coalesce(p_reason, ''))) NOT BETWEEN 10 AND 500 OR
     p_actor_user_id IS NULL OR p_actor_user_id < 1 OR
     length(btrim(coalesce(p_actor_email, ''))) = 0 OR
     jsonb_typeof(coalesce(p_evidence, '{}'::jsonb)) <> 'object' THEN
    RETURN jsonb_build_object('recorded', false, 'code', 'HOLD', 'reasonCode', 'OWNER_INPUT_INVALID');
  END IF;

  SELECT * INTO v_actor
  FROM ai_platform.internal_users
  WHERE id = p_actor_user_id
  FOR SHARE;
  IF NOT FOUND OR v_actor.role <> 'owner' OR v_actor.account_type <> 'internal' OR
     v_actor.status <> 'active' OR v_actor.must_change_password OR
     lower(v_actor.email) <> lower(btrim(p_actor_email)) THEN
    RETURN jsonb_build_object('recorded', false, 'code', 'HOLD', 'reasonCode', 'OWNER_IDENTITY_REJECTED');
  END IF;

  SELECT * INTO v_command
  FROM ai_platform.ai_coding_bridge_commands
  WHERE id = p_command_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('recorded', false, 'code', 'NOT_FOUND');
  END IF;

  PERFORM 1
  FROM ai_platform.ai_coding_bridge_responses
  WHERE command_id = p_command_id
  ORDER BY created_at, id
  FOR UPDATE;

  SELECT count(*)::integer,
         min(kind),
         min(acknowledged_at)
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

  -- Recheck the core eligibility invariants under the same command/response locks.
  IF v_command.source <> 'ai-core' OR v_command.command_type <> 'EXTERNAL_AGENT_WORK' OR
     v_command.status <> 'RECEIVED' OR v_command.task_id IS NOT NULL OR
     v_command.metadata_json->>'assignedClientId' <> 'openclaw-dell-chatgpt-wake-dev' OR
     v_command.metadata_json->>'capability' <> 'chatgpt:wake' OR
     v_command.metadata_json->>'devOnly' <> 'true' OR
     v_command.metadata_json->>'explicitWorkerTarget' <> 'true' OR
     v_command.metadata_json ? 'claimToken' OR
     v_command.metadata_json ? 'claimLeaseExpiresAt' OR
     v_command.metadata_json ? 'claimedBy' OR
     v_command.metadata_json ? 'claimedAt' OR
     v_response_count <> 1 OR v_response_kind <> 'ACK' OR v_acknowledged_at IS NOT NULL OR
     v_command.created_at > now() - interval '24 hours' THEN
    RETURN jsonb_build_object('recorded', false, 'code', 'HOLD', 'reasonCode', 'DATABASE_ELIGIBILITY_REJECTED');
  END IF;

  SELECT * INTO v_existing
  FROM ai_platform.ai_coding_bridge_reconciliation_ledger
  WHERE command_id = p_command_id
  LIMIT 1;
  IF FOUND THEN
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

  INSERT INTO ai_platform.ai_coding_bridge_reconciliation_ledger (
    command_id, external_command_id, snapshot_fingerprint, outcome,
    reason_code, reason, actor_user_id, actor_email, actor_role, evidence_json
  ) VALUES (
    p_command_id, v_command.external_command_id, p_expected_fingerprint,
    'CANCELLED_NOT_EXECUTED', 'STALE_UNCLAIMED_DEV_WAKE', btrim(p_reason),
    v_actor.id, v_actor.email, 'owner', p_evidence
  ) RETURNING id INTO v_ledger_id;

  RETURN jsonb_build_object('recorded', true, 'alreadyRecorded', false,
    'ledgerEntryId', v_ledger_id::text, 'commandId', p_command_id::text,
    'outcome', 'CANCELLED_NOT_EXECUTED', 'fingerprint', p_expected_fingerprint);
END;
$$;
ALTER FUNCTION ai_platform.record_dev_bridge_command_reconciliation(uuid, jsonb, text, text, integer, text, jsonb) OWNER TO postgres;
REVOKE ALL ON FUNCTION ai_platform.record_dev_bridge_command_reconciliation(uuid, jsonb, text, text, integer, text, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION ai_platform.record_dev_bridge_command_reconciliation(uuid, jsonb, text, text, integer, text, jsonb) TO service_role;

CREATE OR REPLACE FUNCTION public.record_dev_bridge_command_reconciliation_rpc(
  p_command_id uuid,
  p_expected_snapshot jsonb,
  p_expected_fingerprint text,
  p_reason text,
  p_actor_user_id integer,
  p_actor_email text,
  p_evidence jsonb
)
RETURNS jsonb
LANGUAGE sql
SECURITY INVOKER
SET search_path = pg_catalog, public
AS $$
  SELECT ai_platform.record_dev_bridge_command_reconciliation(
    p_command_id, p_expected_snapshot, p_expected_fingerprint,
    p_reason, p_actor_user_id, p_actor_email, p_evidence
  );
$$;
REVOKE ALL ON FUNCTION public.record_dev_bridge_command_reconciliation_rpc(uuid, jsonb, text, text, integer, text, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_dev_bridge_command_reconciliation_rpc(uuid, jsonb, text, text, integer, text, jsonb) TO service_role;

NOTIFY pgrst, 'reload schema';
