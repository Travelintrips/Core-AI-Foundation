-- CST-DEV only: permit GPT02 partial-batch browser wake execution ledger writes.
-- The existing aicore_dev_runtime policies permit only AI_TASK Task 167, so the
-- authorized AI_CORE_WAKE continuation previously failed at INSERT under RLS.
-- This migration does NOT relax RLS or permit arbitrary owner, worker, source,
-- target conversation, environment, or forged completion receipts.
-- Existing task-specific policies remain in place. No PROD deployment.
DO $dev_migration$
BEGIN
  IF to_regclass('public.ai_execution_jobs') IS NULL
     OR to_regclass('ai_platform.ai_settings') IS NULL
     OR NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='aicore_dev_runtime') THEN
    RAISE NOTICE 'GPT02 wake policy skipped: DEV tables or runtime role absent';
    RETURN;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM ai_platform.ai_settings
    WHERE key='dev.chatgpt_wake.enabled'
      AND category='guardrail' AND is_secret IS FALSE AND value='true'
  ) THEN
    RAISE NOTICE 'GPT02 wake policy skipped: DEV wake guardrail not enabled';
    RETURN;
  END IF;

  EXECUTE 'DROP POLICY IF EXISTS aicore_dev_gpt02_partial_wake_select ON public.ai_execution_jobs';
  EXECUTE 'DROP POLICY IF EXISTS aicore_dev_gpt02_partial_wake_insert ON public.ai_execution_jobs';
  EXECUTE 'DROP POLICY IF EXISTS aicore_dev_gpt02_partial_wake_update ON public.ai_execution_jobs';

  EXECUTE $policy$
    CREATE POLICY aicore_dev_gpt02_partial_wake_select
    ON public.ai_execution_jobs FOR SELECT TO aicore_dev_runtime
    USING (
    company_id='default'
    AND task_id IS NULL
    AND source='AI_CORE_WAKE'
    AND external_id ~ '^dev-chatgpt-wake:[a-f0-9]{64}$'
    AND idempotency_key = 'ai-core-wake-execution:' || external_id
    AND assigned_client_id='openclaw-dell-chatgpt-wake-dev'
    AND worker_id=assigned_client_id
    AND worker_type='chatgpt_browser'
    AND metadata->>'environment'='development'
    AND metadata->>'executionType'='chatgpt_wake'
    AND metadata->>'productionAllowed'='false'
    AND metadata->>'jobAlias' ~ '^B[0-9]{3}-[0-9]{2}$'
    AND metadata->>'eventId' ~ '^[a-f0-9]{64}$'
    AND metadata->>'dispatchCorrelationId' = 'gpt02-partial:' || left(metadata->>'eventId',48)
    AND session_id=metadata->>'dispatchCorrelationId'
    AND EXISTS (
      SELECT 1
      FROM ai_platform.ai_settings s
      CROSS JOIN LATERAL jsonb_array_elements(s.value::jsonb->'bindings') AS b(binding)
      WHERE s.key='dev.chatgpt_wake.account_bindings'
        AND s.category='guardrail' AND s.is_secret IS FALSE
        AND b.binding->>'enabled'='true'
        AND b.binding->>'accountAlias'='GPT02'
        AND b.binding->>'workerId'=assigned_client_id
        AND b.binding->>'browserProfile'='gpt02-dell-dev'
        AND b.binding->>'ownerChannel'=metadata->>'ownerChannel'
        AND b.binding->>'targetConversationId'=metadata->>'targetConversationId'
    )
    AND EXISTS (
      SELECT 1 FROM ai_platform.ai_settings s
      WHERE s.key='dev.chatgpt_wake.enabled'
        AND s.category='guardrail' AND s.is_secret IS FALSE AND s.value='true'
    )
    )
  $policy$;
  EXECUTE $policy$
    CREATE POLICY aicore_dev_gpt02_partial_wake_insert
    ON public.ai_execution_jobs FOR INSERT TO aicore_dev_runtime
    WITH CHECK (
    company_id='default'
    AND task_id IS NULL
    AND source='AI_CORE_WAKE'
    AND external_id ~ '^dev-chatgpt-wake:[a-f0-9]{64}$'
    AND idempotency_key = 'ai-core-wake-execution:' || external_id
    AND assigned_client_id='openclaw-dell-chatgpt-wake-dev'
    AND worker_id=assigned_client_id
    AND worker_type='chatgpt_browser'
    AND metadata->>'environment'='development'
    AND metadata->>'executionType'='chatgpt_wake'
    AND metadata->>'productionAllowed'='false'
    AND metadata->>'jobAlias' ~ '^B[0-9]{3}-[0-9]{2}$'
    AND metadata->>'eventId' ~ '^[a-f0-9]{64}$'
    AND metadata->>'dispatchCorrelationId' = 'gpt02-partial:' || left(metadata->>'eventId',48)
    AND session_id=metadata->>'dispatchCorrelationId'
    AND EXISTS (
      SELECT 1
      FROM ai_platform.ai_settings s
      CROSS JOIN LATERAL jsonb_array_elements(s.value::jsonb->'bindings') AS b(binding)
      WHERE s.key='dev.chatgpt_wake.account_bindings'
        AND s.category='guardrail' AND s.is_secret IS FALSE
        AND b.binding->>'enabled'='true'
        AND b.binding->>'accountAlias'='GPT02'
        AND b.binding->>'workerId'=assigned_client_id
        AND b.binding->>'browserProfile'='gpt02-dell-dev'
        AND b.binding->>'ownerChannel'=metadata->>'ownerChannel'
        AND b.binding->>'targetConversationId'=metadata->>'targetConversationId'
    )
    AND EXISTS (
      SELECT 1 FROM ai_platform.ai_settings s
      WHERE s.key='dev.chatgpt_wake.enabled'
        AND s.category='guardrail' AND s.is_secret IS FALSE AND s.value='true'
    )
      AND status='received' AND progress=0 AND command_id IS NULL
      AND callback_verified IS FALSE AND attestation_verified IS FALSE
      AND final_ack_verified IS FALSE
    )
  $policy$;
  EXECUTE $policy$
    CREATE POLICY aicore_dev_gpt02_partial_wake_update
    ON public.ai_execution_jobs FOR UPDATE TO aicore_dev_runtime
    USING (
    company_id='default'
    AND task_id IS NULL
    AND source='AI_CORE_WAKE'
    AND external_id ~ '^dev-chatgpt-wake:[a-f0-9]{64}$'
    AND idempotency_key = 'ai-core-wake-execution:' || external_id
    AND assigned_client_id='openclaw-dell-chatgpt-wake-dev'
    AND worker_id=assigned_client_id
    AND worker_type='chatgpt_browser'
    AND metadata->>'environment'='development'
    AND metadata->>'executionType'='chatgpt_wake'
    AND metadata->>'productionAllowed'='false'
    AND metadata->>'jobAlias' ~ '^B[0-9]{3}-[0-9]{2}$'
    AND metadata->>'eventId' ~ '^[a-f0-9]{64}$'
    AND metadata->>'dispatchCorrelationId' = 'gpt02-partial:' || left(metadata->>'eventId',48)
    AND session_id=metadata->>'dispatchCorrelationId'
    AND EXISTS (
      SELECT 1
      FROM ai_platform.ai_settings s
      CROSS JOIN LATERAL jsonb_array_elements(s.value::jsonb->'bindings') AS b(binding)
      WHERE s.key='dev.chatgpt_wake.account_bindings'
        AND s.category='guardrail' AND s.is_secret IS FALSE
        AND b.binding->>'enabled'='true'
        AND b.binding->>'accountAlias'='GPT02'
        AND b.binding->>'workerId'=assigned_client_id
        AND b.binding->>'browserProfile'='gpt02-dell-dev'
        AND b.binding->>'ownerChannel'=metadata->>'ownerChannel'
        AND b.binding->>'targetConversationId'=metadata->>'targetConversationId'
    )
    AND EXISTS (
      SELECT 1 FROM ai_platform.ai_settings s
      WHERE s.key='dev.chatgpt_wake.enabled'
        AND s.category='guardrail' AND s.is_secret IS FALSE AND s.value='true'
    )
    ) WITH CHECK (
    company_id='default'
    AND task_id IS NULL
    AND source='AI_CORE_WAKE'
    AND external_id ~ '^dev-chatgpt-wake:[a-f0-9]{64}$'
    AND idempotency_key = 'ai-core-wake-execution:' || external_id
    AND assigned_client_id='openclaw-dell-chatgpt-wake-dev'
    AND worker_id=assigned_client_id
    AND worker_type='chatgpt_browser'
    AND metadata->>'environment'='development'
    AND metadata->>'executionType'='chatgpt_wake'
    AND metadata->>'productionAllowed'='false'
    AND metadata->>'jobAlias' ~ '^B[0-9]{3}-[0-9]{2}$'
    AND metadata->>'eventId' ~ '^[a-f0-9]{64}$'
    AND metadata->>'dispatchCorrelationId' = 'gpt02-partial:' || left(metadata->>'eventId',48)
    AND session_id=metadata->>'dispatchCorrelationId'
    AND EXISTS (
      SELECT 1
      FROM ai_platform.ai_settings s
      CROSS JOIN LATERAL jsonb_array_elements(s.value::jsonb->'bindings') AS b(binding)
      WHERE s.key='dev.chatgpt_wake.account_bindings'
        AND s.category='guardrail' AND s.is_secret IS FALSE
        AND b.binding->>'enabled'='true'
        AND b.binding->>'accountAlias'='GPT02'
        AND b.binding->>'workerId'=assigned_client_id
        AND b.binding->>'browserProfile'='gpt02-dell-dev'
        AND b.binding->>'ownerChannel'=metadata->>'ownerChannel'
        AND b.binding->>'targetConversationId'=metadata->>'targetConversationId'
    )
    AND EXISTS (
      SELECT 1 FROM ai_platform.ai_settings s
      WHERE s.key='dev.chatgpt_wake.enabled'
        AND s.category='guardrail' AND s.is_secret IS FALSE AND s.value='true'
    )
    )
  $policy$;
END
$dev_migration$;
