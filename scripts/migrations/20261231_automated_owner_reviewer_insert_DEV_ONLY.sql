-- PR #2081: reviewed DEV-only, first Owner issuance. Never auto-apply.
-- Run only in the separately authorized CST-DEV migration session.
BEGIN;
DO $guard$
BEGIN
 IF current_setting('ai_core.dev_migration_authorized',true) IS DISTINCT FROM 'true'
    OR NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='aicore_dev_runtime' AND NOT rolbypassrls AND NOT rolsuper)
    OR NOT EXISTS(SELECT 1 FROM pg_class WHERE oid=to_regclass('ai_platform.ai_agent_service_tokens') AND relrowsecurity)
    OR NOT EXISTS(SELECT 1 FROM pg_policies WHERE schemaname='ai_platform' AND tablename='ai_agent_service_tokens'
      AND policyname='ai_agent_service_tokens_dev_dell_wake_insert' AND cmd='INSERT' AND 'aicore_dev_runtime'=ANY(roles))
 THEN RAISE EXCEPTION 'OWNER_REVIEWER_DEV_MIGRATION_GUARD_DENIED'; END IF;
 IF EXISTS(SELECT 1 FROM ai_platform.ai_agent_service_tokens WHERE name='cst-owner-reviewer')
 THEN RAISE EXCEPTION 'OWNER_REVIEWER_EXISTING_IDENTITY_RECONCILE_FIRST'; END IF;
END $guard$;
-- The authenticated Owner route remains mandatory. No additional grants,
-- SELECT/UPDATE/DELETE policies, feature flags, or other identities.
-- Renewal delegation is intentionally absent from this initial issuance policy.
CREATE POLICY ai_agent_service_tokens_dev_owner_reviewer_insert
ON ai_platform.ai_agent_service_tokens AS PERMISSIVE FOR INSERT TO aicore_dev_runtime
WITH CHECK (
 name = 'cst-owner-reviewer'
 AND scopes = ARRAY['agent:presence','agent:work']::text[]
 AND token_hash ~ '^[a-f0-9]{64}$'
 AND is_active IS TRUE AND last_used_at IS NULL
 AND expires_at IS NOT NULL AND expires_at > clock_timestamp()
 AND expires_at <= clock_timestamp() + interval '30 days'
 AND metadata = '{"source":"workspace-admin","principal":"cst-owner-reviewer","purpose":"automated-owner-pr-review","policyVersion":"1"}'::jsonb
);
COMMIT;
