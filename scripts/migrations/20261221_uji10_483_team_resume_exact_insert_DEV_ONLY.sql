-- DEV ONLY: manual reviewed migration on verified CST-DEV project.
-- Do not apply on PROD or through automatic startup migrations.
-- Rollback (after confirming no active QA grant):
-- DROP POLICY uji10_483_team_resume_insert_20261221 ON ai_platform.ai_agent_service_tokens;
BEGIN;

DO $$
BEGIN
  IF to_regrole('aicore_dev_runtime') IS NULL OR NOT EXISTS (
    SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'ai_platform' AND c.relname = 'ai_agent_service_tokens'
      AND c.relrowsecurity
  ) OR NOT EXISTS (
    SELECT 1 FROM pg_policies WHERE schemaname = 'ai_platform'
      AND tablename = 'ai_agent_service_tokens'
      AND policyname = 'ai_agent_service_tokens_dev_dell_wake_insert'
      AND cmd = 'INSERT' AND 'aicore_dev_runtime' = ANY(roles)
  ) THEN
    RAISE EXCEPTION 'Expected guarded CST-DEV runtime is absent';
  END IF;
  IF (SELECT count(*) FROM ai_platform.ai_agent_service_tokens
      WHERE (id = 'db8e6550-a13a-4bbf-a52a-a71ed0348492'::uuid AND name = 'openclaw-uji10-coordinator-dev' AND is_active IS FALSE)
         OR (id = '5558c732-0c4f-4dda-ab94-98bc8959ab2a'::uuid AND name = 'openclaw-uji10-reviewer-dev' AND is_active IS FALSE)
         OR (id = 'a8de15fd-6bc8-49a4-95d4-e93f7d346add'::uuid AND name = 'openclaw-uji10-13-retest-coordinator-dev' AND is_active IS FALSE)
         OR (id = '976bb6f2-3fa9-4729-9c5b-62b8c8928cc1'::uuid AND name = 'openclaw-uji10-13-retest-reviewer-dev' AND is_active IS FALSE)
         OR (id = '4b58c81e-8e4e-4840-8af2-b47ff0f33242'::uuid AND name = 'openclaw-uji10-13-observer-retest-coordinator-dev' AND is_active IS FALSE)
         OR (id = '97e0311e-ae8f-4402-a8c1-7159b97d416d'::uuid AND name = 'openclaw-uji10-13-observer-retest-reviewer-dev' AND is_active IS FALSE)
         OR (id = 'af63ec11-4e06-4ab1-8b36-a8eacdbadb41'::uuid AND name = 'openclaw-483-leader-dev' AND is_active IS FALSE)
         OR (id = '7cf48224-ff41-44b5-995f-9e4de82bd811'::uuid AND name = 'openclaw-483-team-a-dev' AND is_active IS FALSE)
         OR (id = '757df9b6-47c8-4ae4-8e95-d4eacb20e522'::uuid AND name = 'openclaw-483-team-b-dev' AND is_active IS FALSE)
         OR (id = '8ddde4a0-cdda-414b-a571-3fe172615733'::uuid AND name = 'openclaw-483-team-c-dev' AND is_active IS FALSE)
         OR (id = '2aeba1a1-cf5c-4a1f-a9ad-e6cd99354844'::uuid AND name = 'openclaw-483-team-d-dev' AND is_active IS FALSE)) <> 11
      OR EXISTS (SELECT 1 FROM pg_policies WHERE schemaname='ai_platform' AND tablename='ai_agent_service_tokens' AND policyname IN ('uji10_qa_mobile_one_time_insert_20261220','uji10_13_retest_mobile_insert_20261220','uji10_13_observer_retest_mobile_insert_20261220','uji10_483_team_mobile_insert_20261221')) THEN
    RAISE EXCEPTION 'All eleven historical QA identities must be retained inactive, historical temporary policies absent';
  END IF;
  IF EXISTS (
    SELECT 1 FROM ai_platform.ai_agent_service_tokens
    WHERE id IN ('c4285a9c-9958-4af6-a233-c0f0c0d31596'::uuid, '41cd1800-c68f-4f52-9fcd-a780ae1923b2'::uuid, 'f129afba-de6f-4cc7-be54-30a7a0d098c4'::uuid, '91c15e8f-c82e-4e67-b0ba-3cbbb9d324d2'::uuid, '4f6bd9ac-e4a1-471d-aaed-8c0a7379ae39'::uuid)
       OR name IN ('openclaw-483-resume-leader-dev', 'openclaw-483-resume-team-a-dev', 'openclaw-483-resume-team-b-dev', 'openclaw-483-resume-team-c-dev', 'openclaw-483-resume-team-d-dev')
  ) THEN
    RAISE EXCEPTION 'Existing QA identity; no reset or reissue permitted';
  END IF;
END $$;

-- No new GRANT, UPDATE/SELECT/DELETE policy, security definer, or RLS disable.
-- Only the existing runtime role, only the reviewed mobile grant, fixed identities,
-- model:chat only, exactly zero requests used, no plaintext token and exact TTL.
CREATE POLICY uji10_483_team_resume_insert_20261221
ON ai_platform.ai_agent_service_tokens
AS PERMISSIVE
FOR INSERT
TO aicore_dev_runtime
WITH CHECK (
  (
    (id = 'c4285a9c-9958-4af6-a233-c0f0c0d31596'::uuid
      AND name = 'openclaw-483-resume-leader-dev'
      AND metadata = '{"grant":"uji10-483-team-resume-20261221","role":"leader","requestsUsed":0,"delivery":"vps-mobile"}'::jsonb)
    OR
    (id = '41cd1800-c68f-4f52-9fcd-a780ae1923b2'::uuid
      AND name = 'openclaw-483-resume-team-a-dev'
      AND metadata = '{"grant":"uji10-483-team-resume-20261221","role":"team_a","requestsUsed":0,"delivery":"vps-mobile"}'::jsonb)
    OR
    (id = 'f129afba-de6f-4cc7-be54-30a7a0d098c4'::uuid
      AND name = 'openclaw-483-resume-team-b-dev'
      AND metadata = '{"grant":"uji10-483-team-resume-20261221","role":"team_b","requestsUsed":0,"delivery":"vps-mobile"}'::jsonb)
    OR
    (id = '91c15e8f-c82e-4e67-b0ba-3cbbb9d324d2'::uuid
      AND name = 'openclaw-483-resume-team-c-dev'
      AND metadata = '{"grant":"uji10-483-team-resume-20261221","role":"team_c","requestsUsed":0,"delivery":"vps-mobile"}'::jsonb)
    OR
    (id = '4f6bd9ac-e4a1-471d-aaed-8c0a7379ae39'::uuid
      AND name = 'openclaw-483-resume-team-d-dev'
      AND metadata = '{"grant":"uji10-483-team-resume-20261221","role":"team_d","requestsUsed":0,"delivery":"vps-mobile"}'::jsonb)
  )
  AND scopes = ARRAY['model:chat']::text[]
  AND token_hash ~ '^[a-f0-9]{64}$'
  AND is_active IS TRUE
  AND last_used_at IS NULL
  AND created_at IS NOT NULL
  AND created_at >= clock_timestamp() - interval '60 seconds'
  AND created_at <= clock_timestamp() + interval '5 seconds'
  AND updated_at = created_at
  AND expires_at = created_at + interval '15 minutes'
  AND expires_at > clock_timestamp()
);
COMMIT;
