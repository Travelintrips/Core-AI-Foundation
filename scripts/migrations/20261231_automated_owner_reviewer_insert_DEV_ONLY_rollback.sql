-- DEV-only rollback. Do not revoke or alter an existing reviewer automatically.
BEGIN;
DO $guard$
BEGIN
 IF current_setting('ai_core.dev_migration_authorized',true) IS DISTINCT FROM 'true'
    OR NOT EXISTS(SELECT 1 FROM pg_class WHERE oid=to_regclass('ai_platform.ai_agent_service_tokens') AND relrowsecurity)
    OR NOT EXISTS(SELECT 1 FROM pg_policies WHERE schemaname='ai_platform' AND tablename='ai_agent_service_tokens'
      AND policyname='ai_agent_service_tokens_dev_dell_wake_insert' AND cmd='INSERT' AND 'aicore_dev_runtime'=ANY(roles))
 THEN RAISE EXCEPTION 'OWNER_REVIEWER_DEV_MIGRATION_GUARD_DENIED'; END IF;
 IF EXISTS(SELECT 1 FROM ai_platform.ai_agent_service_tokens WHERE name='cst-owner-reviewer' AND is_active)
 THEN RAISE EXCEPTION 'OWNER_REVIEWER_ACTIVE_RECONCILE_BEFORE_ROLLBACK'; END IF;
END $guard$;
DROP POLICY ai_agent_service_tokens_dev_owner_reviewer_insert ON ai_platform.ai_agent_service_tokens;
COMMIT;
