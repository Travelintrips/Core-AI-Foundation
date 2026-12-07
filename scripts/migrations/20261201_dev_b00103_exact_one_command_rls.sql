-- CST-DEV B001-03 single bounded GPT02 wake, no PROD, no bypass.
-- Safe constraints: one event, exact owner/session/worker and SHA-256 of test-only text.

-- Narrow, no blanket grants. CST-DEV only.
DO $guard$
BEGIN
 IF NOT EXISTS (
   SELECT 1 FROM ai_platform.ai_settings s
   CROSS JOIN LATERAL jsonb_array_elements((s.value::jsonb)->'bindings') b(binding)
   WHERE s.key='dev.chatgpt_wake.account_bindings' AND s.category='guardrail'
   AND s.is_secret IS FALSE AND b.binding->>'enabled'='true'
   AND b.binding->>'accountAlias'='GPT02'
   AND b.binding->>'targetConversationId'='6b0ebc30-4bec-83ec-a8e5-8ffebd97f2fe'
   AND b.binding->>'workerId'='openclaw-dell-chatgpt-wake-dev'
 ) THEN RAISE EXCEPTION 'B00103_DEV_GPT02_BINDING_NOT_ACTIVE'; END IF;
 IF NOT EXISTS (
   SELECT 1 FROM ai_platform.ai_coding_bridge_commands c
   WHERE c.id='9e51fbbf-2efb-46cc-9c66-ebc75881a5c3'::uuid
     AND c.source='ai-core' AND c.status='COMPLETED'
     AND c.metadata_json->>'targetConversationId'='6b0ebc30-4bec-83ec-a8e5-8ffebd97f2fe'
 ) THEN RAISE EXCEPTION 'B00103_DEV_PROVENANCE_BASELINE_ABSENT'; END IF;
 IF EXISTS (
   SELECT 1 FROM pg_policy p
   WHERE p.polrelid='ai_platform.ai_coding_bridge_commands'::regclass
   AND p.polname IN ('dev_b00103_exact_wake_insert_20261201',
     'dev_b00103_exact_wake_select_20261201',
     'dev_b00103_exact_wake_update_20261201')
 ) THEN RAISE EXCEPTION 'B00103_DEV_POLICY_NAME_COLLISION'; END IF;
END;
$guard$;

CREATE POLICY dev_b00103_exact_wake_insert_20261201
ON ai_platform.ai_coding_bridge_commands AS PERMISSIVE
FOR INSERT TO aicore_dev_runtime
WITH CHECK ((
  source = 'ai-core'
  AND command_type = 'EXTERNAL_AGENT_WORK'
  AND task_id IS NULL
  AND external_command_id = 'dev-chatgpt-wake:4ecec1243b0748b1a627fd6ca7d2291fdcf097d934853886b67d7ee930366358'
  AND metadata_json->>'assignedClientId' = 'openclaw-dell-chatgpt-wake-dev'
  AND metadata_json->>'capability' = 'chatgpt:wake'
  AND metadata_json->>'explicitWorkerTarget' = 'true'
  AND metadata_json->>'devOnly' = 'true'
  AND metadata_json->>'conversationId' = 'ai-engine-oauth:48625572f3596a5eb60e1021b7dba25a26063a95583a991118f4d1d6c1861d86'
  AND metadata_json->>'targetConversationId' = '6b0ebc30-4bec-83ec-a8e5-8ffebd97f2fe'
  AND metadata_json->>'eventId' = 'ac157495d33cc498fe033832c9ce9a146afbdd6d29e196b7ec2c941109a87ce9'
  AND metadata_json->>'jobAlias' = 'B001-03'
  AND metadata_json->>'correlationId' = 'gpt02-partial:ac157495d33cc498fe033832c9ce9a146afbdd6d29e196b7'
  AND metadata_json->>'requestedInstructionHash' = '768395181748cce28f597ddf705ad5dd00f7704d6ead86cad8a5f765980743ef'
  AND metadata_json->>'assistantAttestationChallenge' ~ '^[a-f0-9]{64}$'
  AND metadata_json->'wakeBinding' = jsonb_build_object(
     'version', 1, 'accountAlias', 'GPT02',
     'ownerChannel', 'ai-engine-oauth:48625572f3596a5eb60e1021b7dba25a26063a95583a991118f4d1d6c1861d86',
     'targetConversationId', '6b0ebc30-4bec-83ec-a8e5-8ffebd97f2fe',
     'workerId', 'openclaw-dell-chatgpt-wake-dev',
     'browserProfile', 'gpt02-dell-dev',
     'bindingFingerprint', '808ac8faf6909e6e2ebfc011fe37df0ee6113cace5bbee3bb47d8f663d6b0d33'
  )
  AND authority_json->>'authority' = 'ai-core'
  AND authority_json->>'clientId' = 'openclaw-dell-chatgpt-wake-dev'
  AND authority_json->>'role' = 'bounded_device_executor'
  AND authority_json #>> '{permissions,productionDeploy}' = 'false'
  AND instruction ~ '^DEV_CHATGPT_WAKE_V2 conversation=6b0ebc30-4bec-83ec-a8e5-8ffebd97f2fe event=ac157495d33cc498fe033832c9ce9a146afbdd6d29e196b7ec2c941109a87ce9 challenge=[a-f0-9]{64} task=[A-Za-z0-9_-]+$'
  AND split_part(split_part(instruction, ' challenge=', 2), ' task=', 1) = metadata_json->>'assistantAttestationChallenge'
  AND encode(pg_catalog.sha256(
        decode(
          translate(split_part(instruction, ' task=', 2), '-_', '+/')
            || repeat('=', (4 - length(split_part(instruction, ' task=', 2)) % 4) % 4),
          'base64')), 'hex') = '768395181748cce28f597ddf705ad5dd00f7704d6ead86cad8a5f765980743ef'
  AND EXISTS (
     SELECT 1 FROM ai_platform.ai_settings s
     CROSS JOIN LATERAL jsonb_array_elements((s.value::jsonb)->'bindings') b(binding)
     WHERE s.key='dev.chatgpt_wake.account_bindings'
       AND s.category='guardrail' AND s.is_secret IS FALSE
       AND b.binding->>'enabled' = 'true'
       AND b.binding->>'accountAlias' = 'GPT02'
       AND b.binding->>'ownerChannel' = 'ai-engine-oauth:48625572f3596a5eb60e1021b7dba25a26063a95583a991118f4d1d6c1861d86'
       AND b.binding->>'targetConversationId' = '6b0ebc30-4bec-83ec-a8e5-8ffebd97f2fe'
       AND b.binding->>'workerId' = 'openclaw-dell-chatgpt-wake-dev'
       AND b.binding->>'browserProfile' = 'gpt02-dell-dev'
  )
  AND EXISTS (SELECT 1 FROM ai_platform.ai_settings s
     WHERE s.key='dev.chatgpt_wake.enabled'
       AND s.category='guardrail' AND s.is_secret IS FALSE AND s.value='true')
  AND EXISTS (
     SELECT 1 FROM public.ai_execution_jobs e
     WHERE e.id::text = metadata_json->>'executionJobId'
       AND e.company_id='default' AND e.task_id IS NULL
       AND e.source='AI_CORE_WAKE'
       AND e.external_id=external_command_id
       AND e.idempotency_key = 'ai-core-wake-execution:' || external_command_id
       AND e.assigned_client_id = 'openclaw-dell-chatgpt-wake-dev'
       AND e.metadata->>'jobAlias'='B001-03'
       AND e.metadata->>'eventId'='ac157495d33cc498fe033832c9ce9a146afbdd6d29e196b7ec2c941109a87ce9'
       AND e.metadata->>'targetConversationId'='6b0ebc30-4bec-83ec-a8e5-8ffebd97f2fe'
       AND e.metadata->>'ownerChannel'='ai-engine-oauth:48625572f3596a5eb60e1021b7dba25a26063a95583a991118f4d1d6c1861d86'
       AND e.metadata->>'dispatchCorrelationId'='gpt02-partial:ac157495d33cc498fe033832c9ce9a146afbdd6d29e196b7'
  )
) AND status='RECEIVED');

CREATE POLICY dev_b00103_exact_wake_select_20261201
ON ai_platform.ai_coding_bridge_commands AS PERMISSIVE
FOR SELECT TO aicore_dev_runtime
USING (
  source = 'ai-core'
  AND command_type = 'EXTERNAL_AGENT_WORK'
  AND task_id IS NULL
  AND external_command_id = 'dev-chatgpt-wake:4ecec1243b0748b1a627fd6ca7d2291fdcf097d934853886b67d7ee930366358'
  AND metadata_json->>'assignedClientId' = 'openclaw-dell-chatgpt-wake-dev'
  AND metadata_json->>'capability' = 'chatgpt:wake'
  AND metadata_json->>'explicitWorkerTarget' = 'true'
  AND metadata_json->>'devOnly' = 'true'
  AND metadata_json->>'conversationId' = 'ai-engine-oauth:48625572f3596a5eb60e1021b7dba25a26063a95583a991118f4d1d6c1861d86'
  AND metadata_json->>'targetConversationId' = '6b0ebc30-4bec-83ec-a8e5-8ffebd97f2fe'
  AND metadata_json->>'eventId' = 'ac157495d33cc498fe033832c9ce9a146afbdd6d29e196b7ec2c941109a87ce9'
  AND metadata_json->>'jobAlias' = 'B001-03'
  AND metadata_json->>'correlationId' = 'gpt02-partial:ac157495d33cc498fe033832c9ce9a146afbdd6d29e196b7'
  AND metadata_json->>'requestedInstructionHash' = '768395181748cce28f597ddf705ad5dd00f7704d6ead86cad8a5f765980743ef'
  AND metadata_json->>'assistantAttestationChallenge' ~ '^[a-f0-9]{64}$'
  AND metadata_json->'wakeBinding' = jsonb_build_object(
     'version', 1, 'accountAlias', 'GPT02',
     'ownerChannel', 'ai-engine-oauth:48625572f3596a5eb60e1021b7dba25a26063a95583a991118f4d1d6c1861d86',
     'targetConversationId', '6b0ebc30-4bec-83ec-a8e5-8ffebd97f2fe',
     'workerId', 'openclaw-dell-chatgpt-wake-dev',
     'browserProfile', 'gpt02-dell-dev',
     'bindingFingerprint', '808ac8faf6909e6e2ebfc011fe37df0ee6113cace5bbee3bb47d8f663d6b0d33'
  )
  AND authority_json->>'authority' = 'ai-core'
  AND authority_json->>'clientId' = 'openclaw-dell-chatgpt-wake-dev'
  AND authority_json->>'role' = 'bounded_device_executor'
  AND authority_json #>> '{permissions,productionDeploy}' = 'false'
  AND instruction ~ '^DEV_CHATGPT_WAKE_V2 conversation=6b0ebc30-4bec-83ec-a8e5-8ffebd97f2fe event=ac157495d33cc498fe033832c9ce9a146afbdd6d29e196b7ec2c941109a87ce9 challenge=[a-f0-9]{64} task=[A-Za-z0-9_-]+$'
  AND split_part(split_part(instruction, ' challenge=', 2), ' task=', 1) = metadata_json->>'assistantAttestationChallenge'
  AND encode(pg_catalog.sha256(
        decode(
          translate(split_part(instruction, ' task=', 2), '-_', '+/')
            || repeat('=', (4 - length(split_part(instruction, ' task=', 2)) % 4) % 4),
          'base64')), 'hex') = '768395181748cce28f597ddf705ad5dd00f7704d6ead86cad8a5f765980743ef'
  AND EXISTS (
     SELECT 1 FROM ai_platform.ai_settings s
     CROSS JOIN LATERAL jsonb_array_elements((s.value::jsonb)->'bindings') b(binding)
     WHERE s.key='dev.chatgpt_wake.account_bindings'
       AND s.category='guardrail' AND s.is_secret IS FALSE
       AND b.binding->>'enabled' = 'true'
       AND b.binding->>'accountAlias' = 'GPT02'
       AND b.binding->>'ownerChannel' = 'ai-engine-oauth:48625572f3596a5eb60e1021b7dba25a26063a95583a991118f4d1d6c1861d86'
       AND b.binding->>'targetConversationId' = '6b0ebc30-4bec-83ec-a8e5-8ffebd97f2fe'
       AND b.binding->>'workerId' = 'openclaw-dell-chatgpt-wake-dev'
       AND b.binding->>'browserProfile' = 'gpt02-dell-dev'
  )
  AND EXISTS (SELECT 1 FROM ai_platform.ai_settings s
     WHERE s.key='dev.chatgpt_wake.enabled'
       AND s.category='guardrail' AND s.is_secret IS FALSE AND s.value='true')
  AND EXISTS (
     SELECT 1 FROM public.ai_execution_jobs e
     WHERE e.id::text = metadata_json->>'executionJobId'
       AND e.company_id='default' AND e.task_id IS NULL
       AND e.source='AI_CORE_WAKE'
       AND e.external_id=external_command_id
       AND e.idempotency_key = 'ai-core-wake-execution:' || external_command_id
       AND e.assigned_client_id = 'openclaw-dell-chatgpt-wake-dev'
       AND e.metadata->>'jobAlias'='B001-03'
       AND e.metadata->>'eventId'='ac157495d33cc498fe033832c9ce9a146afbdd6d29e196b7ec2c941109a87ce9'
       AND e.metadata->>'targetConversationId'='6b0ebc30-4bec-83ec-a8e5-8ffebd97f2fe'
       AND e.metadata->>'ownerChannel'='ai-engine-oauth:48625572f3596a5eb60e1021b7dba25a26063a95583a991118f4d1d6c1861d86'
       AND e.metadata->>'dispatchCorrelationId'='gpt02-partial:ac157495d33cc498fe033832c9ce9a146afbdd6d29e196b7'
  )
);

CREATE POLICY dev_b00103_exact_wake_update_20261201
ON ai_platform.ai_coding_bridge_commands AS PERMISSIVE
FOR UPDATE TO aicore_dev_runtime
USING (
  source = 'ai-core'
  AND command_type = 'EXTERNAL_AGENT_WORK'
  AND task_id IS NULL
  AND external_command_id = 'dev-chatgpt-wake:4ecec1243b0748b1a627fd6ca7d2291fdcf097d934853886b67d7ee930366358'
  AND metadata_json->>'assignedClientId' = 'openclaw-dell-chatgpt-wake-dev'
  AND metadata_json->>'capability' = 'chatgpt:wake'
  AND metadata_json->>'explicitWorkerTarget' = 'true'
  AND metadata_json->>'devOnly' = 'true'
  AND metadata_json->>'conversationId' = 'ai-engine-oauth:48625572f3596a5eb60e1021b7dba25a26063a95583a991118f4d1d6c1861d86'
  AND metadata_json->>'targetConversationId' = '6b0ebc30-4bec-83ec-a8e5-8ffebd97f2fe'
  AND metadata_json->>'eventId' = 'ac157495d33cc498fe033832c9ce9a146afbdd6d29e196b7ec2c941109a87ce9'
  AND metadata_json->>'jobAlias' = 'B001-03'
  AND metadata_json->>'correlationId' = 'gpt02-partial:ac157495d33cc498fe033832c9ce9a146afbdd6d29e196b7'
  AND metadata_json->>'requestedInstructionHash' = '768395181748cce28f597ddf705ad5dd00f7704d6ead86cad8a5f765980743ef'
  AND metadata_json->>'assistantAttestationChallenge' ~ '^[a-f0-9]{64}$'
  AND metadata_json->'wakeBinding' = jsonb_build_object(
     'version', 1, 'accountAlias', 'GPT02',
     'ownerChannel', 'ai-engine-oauth:48625572f3596a5eb60e1021b7dba25a26063a95583a991118f4d1d6c1861d86',
     'targetConversationId', '6b0ebc30-4bec-83ec-a8e5-8ffebd97f2fe',
     'workerId', 'openclaw-dell-chatgpt-wake-dev',
     'browserProfile', 'gpt02-dell-dev',
     'bindingFingerprint', '808ac8faf6909e6e2ebfc011fe37df0ee6113cace5bbee3bb47d8f663d6b0d33'
  )
  AND authority_json->>'authority' = 'ai-core'
  AND authority_json->>'clientId' = 'openclaw-dell-chatgpt-wake-dev'
  AND authority_json->>'role' = 'bounded_device_executor'
  AND authority_json #>> '{permissions,productionDeploy}' = 'false'
  AND instruction ~ '^DEV_CHATGPT_WAKE_V2 conversation=6b0ebc30-4bec-83ec-a8e5-8ffebd97f2fe event=ac157495d33cc498fe033832c9ce9a146afbdd6d29e196b7ec2c941109a87ce9 challenge=[a-f0-9]{64} task=[A-Za-z0-9_-]+$'
  AND split_part(split_part(instruction, ' challenge=', 2), ' task=', 1) = metadata_json->>'assistantAttestationChallenge'
  AND encode(pg_catalog.sha256(
        decode(
          translate(split_part(instruction, ' task=', 2), '-_', '+/')
            || repeat('=', (4 - length(split_part(instruction, ' task=', 2)) % 4) % 4),
          'base64')), 'hex') = '768395181748cce28f597ddf705ad5dd00f7704d6ead86cad8a5f765980743ef'
  AND EXISTS (
     SELECT 1 FROM ai_platform.ai_settings s
     CROSS JOIN LATERAL jsonb_array_elements((s.value::jsonb)->'bindings') b(binding)
     WHERE s.key='dev.chatgpt_wake.account_bindings'
       AND s.category='guardrail' AND s.is_secret IS FALSE
       AND b.binding->>'enabled' = 'true'
       AND b.binding->>'accountAlias' = 'GPT02'
       AND b.binding->>'ownerChannel' = 'ai-engine-oauth:48625572f3596a5eb60e1021b7dba25a26063a95583a991118f4d1d6c1861d86'
       AND b.binding->>'targetConversationId' = '6b0ebc30-4bec-83ec-a8e5-8ffebd97f2fe'
       AND b.binding->>'workerId' = 'openclaw-dell-chatgpt-wake-dev'
       AND b.binding->>'browserProfile' = 'gpt02-dell-dev'
  )
  AND EXISTS (SELECT 1 FROM ai_platform.ai_settings s
     WHERE s.key='dev.chatgpt_wake.enabled'
       AND s.category='guardrail' AND s.is_secret IS FALSE AND s.value='true')
  AND EXISTS (
     SELECT 1 FROM public.ai_execution_jobs e
     WHERE e.id::text = metadata_json->>'executionJobId'
       AND e.company_id='default' AND e.task_id IS NULL
       AND e.source='AI_CORE_WAKE'
       AND e.external_id=external_command_id
       AND e.idempotency_key = 'ai-core-wake-execution:' || external_command_id
       AND e.assigned_client_id = 'openclaw-dell-chatgpt-wake-dev'
       AND e.metadata->>'jobAlias'='B001-03'
       AND e.metadata->>'eventId'='ac157495d33cc498fe033832c9ce9a146afbdd6d29e196b7ec2c941109a87ce9'
       AND e.metadata->>'targetConversationId'='6b0ebc30-4bec-83ec-a8e5-8ffebd97f2fe'
       AND e.metadata->>'ownerChannel'='ai-engine-oauth:48625572f3596a5eb60e1021b7dba25a26063a95583a991118f4d1d6c1861d86'
       AND e.metadata->>'dispatchCorrelationId'='gpt02-partial:ac157495d33cc498fe033832c9ce9a146afbdd6d29e196b7'
  )
)
WITH CHECK (
  source = 'ai-core'
  AND command_type = 'EXTERNAL_AGENT_WORK'
  AND task_id IS NULL
  AND external_command_id = 'dev-chatgpt-wake:4ecec1243b0748b1a627fd6ca7d2291fdcf097d934853886b67d7ee930366358'
  AND metadata_json->>'assignedClientId' = 'openclaw-dell-chatgpt-wake-dev'
  AND metadata_json->>'capability' = 'chatgpt:wake'
  AND metadata_json->>'explicitWorkerTarget' = 'true'
  AND metadata_json->>'devOnly' = 'true'
  AND metadata_json->>'conversationId' = 'ai-engine-oauth:48625572f3596a5eb60e1021b7dba25a26063a95583a991118f4d1d6c1861d86'
  AND metadata_json->>'targetConversationId' = '6b0ebc30-4bec-83ec-a8e5-8ffebd97f2fe'
  AND metadata_json->>'eventId' = 'ac157495d33cc498fe033832c9ce9a146afbdd6d29e196b7ec2c941109a87ce9'
  AND metadata_json->>'jobAlias' = 'B001-03'
  AND metadata_json->>'correlationId' = 'gpt02-partial:ac157495d33cc498fe033832c9ce9a146afbdd6d29e196b7'
  AND metadata_json->>'requestedInstructionHash' = '768395181748cce28f597ddf705ad5dd00f7704d6ead86cad8a5f765980743ef'
  AND metadata_json->>'assistantAttestationChallenge' ~ '^[a-f0-9]{64}$'
  AND metadata_json->'wakeBinding' = jsonb_build_object(
     'version', 1, 'accountAlias', 'GPT02',
     'ownerChannel', 'ai-engine-oauth:48625572f3596a5eb60e1021b7dba25a26063a95583a991118f4d1d6c1861d86',
     'targetConversationId', '6b0ebc30-4bec-83ec-a8e5-8ffebd97f2fe',
     'workerId', 'openclaw-dell-chatgpt-wake-dev',
     'browserProfile', 'gpt02-dell-dev',
     'bindingFingerprint', '808ac8faf6909e6e2ebfc011fe37df0ee6113cace5bbee3bb47d8f663d6b0d33'
  )
  AND authority_json->>'authority' = 'ai-core'
  AND authority_json->>'clientId' = 'openclaw-dell-chatgpt-wake-dev'
  AND authority_json->>'role' = 'bounded_device_executor'
  AND authority_json #>> '{permissions,productionDeploy}' = 'false'
  AND instruction ~ '^DEV_CHATGPT_WAKE_V2 conversation=6b0ebc30-4bec-83ec-a8e5-8ffebd97f2fe event=ac157495d33cc498fe033832c9ce9a146afbdd6d29e196b7ec2c941109a87ce9 challenge=[a-f0-9]{64} task=[A-Za-z0-9_-]+$'
  AND split_part(split_part(instruction, ' challenge=', 2), ' task=', 1) = metadata_json->>'assistantAttestationChallenge'
  AND encode(pg_catalog.sha256(
        decode(
          translate(split_part(instruction, ' task=', 2), '-_', '+/')
            || repeat('=', (4 - length(split_part(instruction, ' task=', 2)) % 4) % 4),
          'base64')), 'hex') = '768395181748cce28f597ddf705ad5dd00f7704d6ead86cad8a5f765980743ef'
  AND EXISTS (
     SELECT 1 FROM ai_platform.ai_settings s
     CROSS JOIN LATERAL jsonb_array_elements((s.value::jsonb)->'bindings') b(binding)
     WHERE s.key='dev.chatgpt_wake.account_bindings'
       AND s.category='guardrail' AND s.is_secret IS FALSE
       AND b.binding->>'enabled' = 'true'
       AND b.binding->>'accountAlias' = 'GPT02'
       AND b.binding->>'ownerChannel' = 'ai-engine-oauth:48625572f3596a5eb60e1021b7dba25a26063a95583a991118f4d1d6c1861d86'
       AND b.binding->>'targetConversationId' = '6b0ebc30-4bec-83ec-a8e5-8ffebd97f2fe'
       AND b.binding->>'workerId' = 'openclaw-dell-chatgpt-wake-dev'
       AND b.binding->>'browserProfile' = 'gpt02-dell-dev'
  )
  AND EXISTS (SELECT 1 FROM ai_platform.ai_settings s
     WHERE s.key='dev.chatgpt_wake.enabled'
       AND s.category='guardrail' AND s.is_secret IS FALSE AND s.value='true')
  AND EXISTS (
     SELECT 1 FROM public.ai_execution_jobs e
     WHERE e.id::text = metadata_json->>'executionJobId'
       AND e.company_id='default' AND e.task_id IS NULL
       AND e.source='AI_CORE_WAKE'
       AND e.external_id=external_command_id
       AND e.idempotency_key = 'ai-core-wake-execution:' || external_command_id
       AND e.assigned_client_id = 'openclaw-dell-chatgpt-wake-dev'
       AND e.metadata->>'jobAlias'='B001-03'
       AND e.metadata->>'eventId'='ac157495d33cc498fe033832c9ce9a146afbdd6d29e196b7ec2c941109a87ce9'
       AND e.metadata->>'targetConversationId'='6b0ebc30-4bec-83ec-a8e5-8ffebd97f2fe'
       AND e.metadata->>'ownerChannel'='ai-engine-oauth:48625572f3596a5eb60e1021b7dba25a26063a95583a991118f4d1d6c1861d86'
       AND e.metadata->>'dispatchCorrelationId'='gpt02-partial:ac157495d33cc498fe033832c9ce9a146afbdd6d29e196b7'
  )
);
