-- CST-DEV B001-02, rotating GPT02's authenticated browser conversation.
-- Live DEV incident 2026-12-01: previous conversation reached its length limit.
-- Official Ed25519 session registration activated the new exact conversation.
-- Keep the 20261020 RESTRICTIVE guard in force for every other identity.
-- This migration authorizes exactly the already-registered B001-02 revision 8
-- wake; it does not permit a generic new conversation, job, or worker.
-- It does not create a callback or a Final ACK, turn off RLS, or deploy PROD.
BEGIN;
DO $dev_only$
DECLARE
  original_policy record;
  old_condition text;
  new_condition text := $scope$
(
 source='ai-core' AND command_type='EXTERNAL_AGENT_WORK' AND task_id IS NULL
 AND external_command_id='dev-chatgpt-wake:f25a8357781c902e6a9856c15eb9d00b4226be8cef1a87f326504a9cef915e4d'
 AND metadata_json->>'assignedClientId'='openclaw-dell-chatgpt-wake-dev'
 AND metadata_json->>'capability'='chatgpt:wake'
 AND metadata_json->>'explicitWorkerTarget'='true'
 AND metadata_json->>'devOnly'='true'
 AND metadata_json->>'conversationId'='ai-engine-oauth:48625572f3596a5eb60e1021b7dba25a26063a95583a991118f4d1d6c1861d86'
 AND metadata_json->>'targetConversationId'='6b0ebc30-4bec-83ec-a8e5-8ffebd97f2fe'
 AND metadata_json->>'eventId'='8a62d4c88ece78c923d52fcfea5561af616a7cbbe8471019ae77569ef8f9c6d7'
 AND metadata_json->>'assistantAttestationChallenge'='eb585f90fd694ac821db71cfac7cd7e51c8721c44ed8f93b2e0fe31385b92cb3'
 AND metadata_json->>'correlationId'='gpt02-partial:' || left('8a62d4c88ece78c923d52fcfea5561af616a7cbbe8471019ae77569ef8f9c6d7',48)
 AND metadata_json->>'jobAlias'='B001-02'
 AND metadata_json->>'executionJobId'='3543804c-a3ae-438c-aa2f-e95b81756a39'
 AND metadata_json->>'requestedInstructionHash' ~ '^[a-f0-9]{64}$'
 AND metadata_json->'wakeBinding'=jsonb_build_object(
    'version',1,'accountAlias','GPT02','ownerChannel','ai-engine-oauth:48625572f3596a5eb60e1021b7dba25a26063a95583a991118f4d1d6c1861d86',
    'targetConversationId','6b0ebc30-4bec-83ec-a8e5-8ffebd97f2fe','workerId','openclaw-dell-chatgpt-wake-dev',
    'browserProfile','gpt02-dell-dev','bindingFingerprint','808ac8faf6909e6e2ebfc011fe37df0ee6113cace5bbee3bb47d8f663d6b0d33'
 )
 AND authority_json->>'authority'='ai-core'
 AND authority_json->>'clientId'='openclaw-dell-chatgpt-wake-dev'
 AND authority_json->>'role'='bounded_device_executor'
 AND authority_json->'permissions'->>'productionDeploy'='false'
 AND instruction ~ '^DEV_CHATGPT_WAKE_V2 conversation=6b0ebc30-4bec-83ec-a8e5-8ffebd97f2fe event=8a62d4c88ece78c923d52fcfea5561af616a7cbbe8471019ae77569ef8f9c6d7 challenge=eb585f90fd694ac821db71cfac7cd7e51c8721c44ed8f93b2e0fe31385b92cb3 task=[A-Za-z0-9_-]+$'
 AND EXISTS (
   SELECT 1 FROM ai_platform.ai_settings s,
   LATERAL jsonb_array_elements(s.value::jsonb->'bindings') b(binding)
   WHERE s.key='dev.chatgpt_wake.account_bindings'
     AND s.category='guardrail' AND s.is_secret IS FALSE
     AND b.binding @> jsonb_build_object(
       'enabled',true,'accountAlias','GPT02',
       'ownerChannel','ai-engine-oauth:48625572f3596a5eb60e1021b7dba25a26063a95583a991118f4d1d6c1861d86','targetConversationId','6b0ebc30-4bec-83ec-a8e5-8ffebd97f2fe',
       'workerId','openclaw-dell-chatgpt-wake-dev','browserProfile','gpt02-dell-dev'
     )
 )
 AND EXISTS (
   SELECT 1 FROM public.ai_execution_jobs x
   WHERE x.id='3543804c-a3ae-438c-aa2f-e95b81756a39'::uuid
     AND x.source='AI_CORE_WAKE'
     AND x.external_id=external_command_id
     AND x.assigned_client_id='openclaw-dell-chatgpt-wake-dev'
     AND x.metadata->>'targetConversationId'='6b0ebc30-4bec-83ec-a8e5-8ffebd97f2fe'
     AND x.metadata->>'jobAlias'='B001-02'
 )
)
$scope$;
  response_condition text := $response$
EXISTS (
 SELECT 1 FROM ai_platform.ai_coding_bridge_commands cmd
 WHERE cmd.id=command_id
 AND cmd.external_command_id='dev-chatgpt-wake:f25a8357781c902e6a9856c15eb9d00b4226be8cef1a87f326504a9cef915e4d'
 AND cmd.metadata_json->>'assignedClientId'='openclaw-dell-chatgpt-wake-dev'
 AND cmd.metadata_json->>'targetConversationId'='6b0ebc30-4bec-83ec-a8e5-8ffebd97f2fe'
 AND cmd.metadata_json->>'eventId'='8a62d4c88ece78c923d52fcfea5561af616a7cbbe8471019ae77569ef8f9c6d7'
 AND cmd.metadata_json->>'jobAlias'='B001-02'
)
$response$;
  length_condition text := 'char_length(split_part(instruction, '' task='', 2)) BETWEEN 1 AND 4096';
  names text[] := ARRAY[
    'dev_gpt02_b00102_rotated_command_insert_20261201',
    'dev_gpt02_b00102_rotated_command_select_20261201',
    'dev_gpt02_b00102_rotated_command_update_20261201'
  ];
  response_names text[] := ARRAY[
    'dev_gpt02_b00102_rotated_response_insert_20261201',
    'dev_gpt02_b00102_rotated_response_select_20261201',
    'dev_gpt02_b00102_rotated_response_update_20261201'
  ];
  name text;
BEGIN
  -- Fail closed outside the exact live DEV registry and read-only evidence.
  IF to_regclass('public.ai_execution_jobs') IS NULL
     OR to_regclass('ai_platform.ai_coding_bridge_commands') IS NULL
     OR to_regclass('ai_platform.ai_coding_bridge_responses') IS NULL
     OR NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='aicore_dev_runtime')
     OR NOT EXISTS (
       SELECT 1 FROM ai_platform.ai_settings s
       WHERE s.key='dev.chatgpt_wake.enabled'
         AND s.category='guardrail' AND s.is_secret IS FALSE AND s.value='true'
     )
     OR NOT EXISTS (
       SELECT 1 FROM ai_platform.ai_settings s,
         LATERAL jsonb_array_elements(s.value::jsonb->'bindings') b(binding)
       WHERE s.key='dev.chatgpt_wake.account_bindings'
         AND s.category='guardrail' AND s.is_secret IS FALSE
         AND b.binding @> jsonb_build_object(
           'enabled',true,'accountAlias','GPT02',
           'ownerChannel','ai-engine-oauth:48625572f3596a5eb60e1021b7dba25a26063a95583a991118f4d1d6c1861d86','targetConversationId','6b0ebc30-4bec-83ec-a8e5-8ffebd97f2fe',
           'workerId','openclaw-dell-chatgpt-wake-dev','browserProfile','gpt02-dell-dev'
         )
     )
     OR NOT EXISTS (
       SELECT 1 FROM public.ai_execution_jobs x
       WHERE x.id='3543804c-a3ae-438c-aa2f-e95b81756a39'::uuid
         AND x.source='AI_CORE_WAKE'
         AND x.external_id='dev-chatgpt-wake:f25a8357781c902e6a9856c15eb9d00b4226be8cef1a87f326504a9cef915e4d'
         AND x.assigned_client_id='openclaw-dell-chatgpt-wake-dev'
         AND x.metadata->>'jobAlias'='B001-02'
     )
  THEN
    RAISE NOTICE 'Skipped: exact CST-DEV GPT02 B001-02 session not present';
    RETURN;
  END IF;

  SELECT * INTO original_policy FROM pg_policies
   WHERE schemaname='ai_platform'
     AND tablename='ai_coding_bridge_commands'
     AND policyname='dev_dell_bound_commands_guard_20261020'
     AND cmd='ALL' AND permissive='RESTRICTIVE';
  IF NOT FOUND OR original_policy.qual IS NULL
     OR original_policy.qual<>original_policy.with_check
     OR length(original_policy.qual)<8000 THEN
    RAISE EXCEPTION 'Existing DEV restrictive DELL guard changed; refuse migration';
  END IF;

  -- Preserve the entire original guard; append only the exact B001-02 identity.
  IF position('dev-chatgpt-wake:f25a8357781c902e6a9856c15eb9d00b4226be8cef1a87f326504a9cef915e4d' IN original_policy.qual)=0 THEN
    EXECUTE format(
      'ALTER POLICY dev_dell_bound_commands_guard_20261020 ON ai_platform.ai_coding_bridge_commands
       USING ((%s) OR (%s)) WITH CHECK ((%s) OR (%s))',
      original_policy.qual,new_condition,original_policy.with_check,new_condition
    );
  END IF;

  FOREACH name IN ARRAY names LOOP
    EXECUTE format('DROP POLICY IF EXISTS %I ON ai_platform.ai_coding_bridge_commands',name);
  END LOOP;
  EXECUTE format(
    'CREATE POLICY %I ON ai_platform.ai_coding_bridge_commands FOR INSERT TO aicore_dev_runtime WITH CHECK ((%s) AND status=''RECEIVED'' AND (%s))',
    names[1],new_condition,length_condition);
  EXECUTE format(
    'CREATE POLICY %I ON ai_platform.ai_coding_bridge_commands FOR SELECT TO aicore_dev_runtime USING ((%s) AND (%s))',
    names[2],new_condition,length_condition);
  EXECUTE format(
    'CREATE POLICY %I ON ai_platform.ai_coding_bridge_commands FOR UPDATE TO aicore_dev_runtime USING ((%s) AND (%s)) WITH CHECK ((%s) AND (%s))',
    names[3],new_condition,length_condition,new_condition,length_condition);

  FOREACH name IN ARRAY response_names LOOP
    EXECUTE format('DROP POLICY IF EXISTS %I ON ai_platform.ai_coding_bridge_responses',name);
  END LOOP;
  EXECUTE format(
    'CREATE POLICY %I ON ai_platform.ai_coding_bridge_responses FOR INSERT TO aicore_dev_runtime WITH CHECK (%s)',
    response_names[1],response_condition);
  EXECUTE format(
    'CREATE POLICY %I ON ai_platform.ai_coding_bridge_responses FOR SELECT TO aicore_dev_runtime USING (%s)',
    response_names[2],response_condition);
  EXECUTE format(
    'CREATE POLICY %I ON ai_platform.ai_coding_bridge_responses FOR UPDATE TO aicore_dev_runtime USING (%s) WITH CHECK (%s)',
    response_names[3],response_condition,response_condition);
END
$dev_only$;
COMMIT;
