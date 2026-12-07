-- CST-DEV only: allow the one exact B001-03 command through the EXISTING
-- restrictive DELL guard. Retain all previous policy expressions unchanged.
-- Apply atomically. Never affect PROD, other work or unrelated GPT02 sessions.
DO $b00103_guard$
DECLARE
  prior_using text;
  prior_check text;
  narrow_select text;
  guard_row pg_policy%ROWTYPE;
  scope_row pg_policy%ROWTYPE;
  role_oid oid := 'aicore_dev_runtime'::regrole::oid;
BEGIN
  SELECT * INTO guard_row FROM pg_policy
    WHERE polrelid='ai_platform.ai_coding_bridge_commands'::regclass
      AND polname='dev_dell_bound_commands_guard_20261020';
  IF NOT FOUND OR guard_row.polpermissive IS DISTINCT FROM false OR
      guard_row.polcmd <> '*' OR
      cardinality(guard_row.polroles) <> 1 OR guard_row.polroles[1] <> role_oid THEN
    RAISE EXCEPTION 'B00103_RESTRICTIVE_GUARD_CHANGED';
  END IF;
  prior_using := pg_get_expr(guard_row.polqual,guard_row.polrelid);
  prior_check := pg_get_expr(guard_row.polwithcheck,guard_row.polrelid);
  IF prior_using IS NULL OR prior_check IS NULL OR
      encode(pg_catalog.sha256(convert_to(prior_using,'UTF8')),'hex') <>
        '3c55b70816ae1d0faa48b7fce7dbf5b287594cc0f8714535490c9517f612e27c' OR
      encode(pg_catalog.sha256(convert_to(prior_check,'UTF8')),'hex') <>
        '3c55b70816ae1d0faa48b7fce7dbf5b287594cc0f8714535490c9517f612e27c' THEN
    RAISE EXCEPTION 'B00103_EXISTING_GUARD_HASH_DRIFT';
  END IF;

  SELECT * INTO scope_row FROM pg_policy
    WHERE polrelid='ai_platform.ai_coding_bridge_commands'::regclass
      AND polname='dev_b00103_exact_wake_select_20261201';
  IF NOT FOUND OR scope_row.polpermissive IS DISTINCT FROM true OR
      scope_row.polcmd <> 'r' OR
      cardinality(scope_row.polroles) <> 1 OR scope_row.polroles[1] <> role_oid THEN
    RAISE EXCEPTION 'B00103_EXACT_SCOPE_POLICY_CHANGED';
  END IF;
  narrow_select := pg_get_expr(scope_row.polqual,scope_row.polrelid);
  IF narrow_select IS NULL OR
      encode(pg_catalog.sha256(convert_to(narrow_select,'UTF8')),'hex') <>
        '625fa8104d881e1e837671121aeca062e1166c6b7a69dd4bcf8d577908dab89d' THEN
    RAISE EXCEPTION 'B00103_EXACT_SCOPE_HASH_DRIFT';
  END IF;

  -- Pinned project-specific evidence; no guessing a new owner, event, worker or job.
  IF NOT EXISTS (SELECT 1 FROM public.ai_execution_jobs e
      WHERE e.id='37550c80-4c24-4a11-9854-149e65a4fecb'::uuid
        AND e.company_id='default' AND e.task_id IS NULL
        AND e.status='received' AND e.command_id IS NULL
        AND e.source='AI_CORE_WAKE'
        AND e.external_id='dev-chatgpt-wake:4ecec1243b0748b1a627fd6ca7d2291fdcf097d934853886b67d7ee930366358'
        AND e.assigned_client_id='openclaw-dell-chatgpt-wake-dev'
        AND e.metadata->>'jobAlias'='B001-03'
        AND e.metadata->>'eventId'='ac157495d33cc498fe033832c9ce9a146afbdd6d29e196b7ec2c941109a87ce9'
        AND e.metadata->>'dispatchCorrelationId'='gpt02-partial:ac157495d33cc498fe033832c9ce9a146afbdd6d29e196b7'
        AND e.metadata->>'targetConversationId'='6b0ebc30-4bec-83ec-a8e5-8ffebd97f2fe'
        AND encode(pg_catalog.sha256(convert_to(e.instruction,'UTF8')),'hex')
          ='768395181748cce28f597ddf705ad5dd00f7704d6ead86cad8a5f765980743ef'
    ) OR EXISTS (SELECT 1 FROM ai_platform.ai_coding_bridge_commands cmd
      WHERE cmd.external_command_id='dev-chatgpt-wake:4ecec1243b0748b1a627fd6ca7d2291fdcf097d934853886b67d7ee930366358') THEN
    RAISE EXCEPTION 'B00103_ONEJOB_LINEAGE_OR_RETRY_CONFLICT';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM ai_platform.ai_coding_bridge_commands cmd
      WHERE cmd.id='9e51fbbf-2efb-46cc-9c66-ebc75881a5c3'::uuid
        AND cmd.status='COMPLETED'
        AND cmd.metadata_json->>'targetConversationId'='6b0ebc30-4bec-83ec-a8e5-8ffebd97f2fe')
     OR NOT EXISTS (SELECT 1 FROM public.autonomous_batch_jobs j
      JOIN public.autonomous_batches b ON b.id=j.batch_id
      WHERE j.batch_id='cca69bba-0582-474b-aec8-1c478afbf09e'::uuid
        AND j.job_key='B001-03' AND j.status='PENDING'
        AND b.company_id='default') THEN
    RAISE EXCEPTION 'B00103_DEV_BATCH_OR_PREVIOUS_COMPLETION_NOT_VERIFIED';
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE
    polrelid='ai_platform.ai_coding_bridge_responses'::regclass AND
    polname IN ('dev_b00103_exact_response_insert_20261201',
                'dev_b00103_exact_response_select_20261201',
                'dev_b00103_exact_response_update_20261201')) THEN
    RAISE EXCEPTION 'B00103_RESPONSE_POLICY_ALREADY_CHANGED';
  END IF;

  -- A restrictive guard is ANDed with permissive policies. Preserve its
  -- exact legacy terms and OR only the separately pinned exact B001-03 scope.
  EXECUTE format(
    'ALTER POLICY dev_dell_bound_commands_guard_20261020
       ON ai_platform.ai_coding_bridge_commands
       USING ((%s) OR (%s))
       WITH CHECK ((%s) OR (%s))',
    prior_using, narrow_select, prior_check, narrow_select
  );
END;
$b00103_guard$;

-- Responses cannot be inserted until the exact command is visible.
-- Different independent receiver proofs remain mandatory for Batch PASS.
CREATE POLICY dev_b00103_exact_response_insert_20261201
ON ai_platform.ai_coding_bridge_responses AS PERMISSIVE
FOR INSERT TO aicore_dev_runtime
WITH CHECK (EXISTS (
  SELECT 1 FROM ai_platform.ai_coding_bridge_commands cmd
   WHERE cmd.id=ai_coding_bridge_responses.command_id
     AND cmd.source='ai-core' AND cmd.command_type='EXTERNAL_AGENT_WORK'
     AND cmd.external_command_id='dev-chatgpt-wake:4ecec1243b0748b1a627fd6ca7d2291fdcf097d934853886b67d7ee930366358'
     AND cmd.metadata_json->>'jobAlias'='B001-03'
     AND cmd.metadata_json->>'eventId'='ac157495d33cc498fe033832c9ce9a146afbdd6d29e196b7ec2c941109a87ce9'
     AND cmd.metadata_json->>'targetConversationId'='6b0ebc30-4bec-83ec-a8e5-8ffebd97f2fe'
     AND cmd.metadata_json->>'assignedClientId'='openclaw-dell-chatgpt-wake-dev'
));

CREATE POLICY dev_b00103_exact_response_select_20261201
ON ai_platform.ai_coding_bridge_responses AS PERMISSIVE
FOR SELECT TO aicore_dev_runtime
USING (EXISTS (
  SELECT 1 FROM ai_platform.ai_coding_bridge_commands cmd
   WHERE cmd.id=ai_coding_bridge_responses.command_id
     AND cmd.source='ai-core' AND cmd.command_type='EXTERNAL_AGENT_WORK'
     AND cmd.external_command_id='dev-chatgpt-wake:4ecec1243b0748b1a627fd6ca7d2291fdcf097d934853886b67d7ee930366358'
     AND cmd.metadata_json->>'jobAlias'='B001-03'
     AND cmd.metadata_json->>'eventId'='ac157495d33cc498fe033832c9ce9a146afbdd6d29e196b7ec2c941109a87ce9'
     AND cmd.metadata_json->>'targetConversationId'='6b0ebc30-4bec-83ec-a8e5-8ffebd97f2fe'
     AND cmd.metadata_json->>'assignedClientId'='openclaw-dell-chatgpt-wake-dev'
));

CREATE POLICY dev_b00103_exact_response_update_20261201
ON ai_platform.ai_coding_bridge_responses AS PERMISSIVE
FOR UPDATE TO aicore_dev_runtime
USING (EXISTS (
  SELECT 1 FROM ai_platform.ai_coding_bridge_commands cmd
   WHERE cmd.id=ai_coding_bridge_responses.command_id
     AND cmd.source='ai-core' AND cmd.command_type='EXTERNAL_AGENT_WORK'
     AND cmd.external_command_id='dev-chatgpt-wake:4ecec1243b0748b1a627fd6ca7d2291fdcf097d934853886b67d7ee930366358'
     AND cmd.metadata_json->>'jobAlias'='B001-03'
     AND cmd.metadata_json->>'eventId'='ac157495d33cc498fe033832c9ce9a146afbdd6d29e196b7ec2c941109a87ce9'
     AND cmd.metadata_json->>'targetConversationId'='6b0ebc30-4bec-83ec-a8e5-8ffebd97f2fe'
     AND cmd.metadata_json->>'assignedClientId'='openclaw-dell-chatgpt-wake-dev'
))
WITH CHECK (EXISTS (
  SELECT 1 FROM ai_platform.ai_coding_bridge_commands cmd
   WHERE cmd.id=ai_coding_bridge_responses.command_id
     AND cmd.source='ai-core' AND cmd.command_type='EXTERNAL_AGENT_WORK'
     AND cmd.external_command_id='dev-chatgpt-wake:4ecec1243b0748b1a627fd6ca7d2291fdcf097d934853886b67d7ee930366358'
     AND cmd.metadata_json->>'jobAlias'='B001-03'
     AND cmd.metadata_json->>'eventId'='ac157495d33cc498fe033832c9ce9a146afbdd6d29e196b7ec2c941109a87ce9'
     AND cmd.metadata_json->>'targetConversationId'='6b0ebc30-4bec-83ec-a8e5-8ffebd97f2fe'
     AND cmd.metadata_json->>'assignedClientId'='openclaw-dell-chatgpt-wake-dev'
));
