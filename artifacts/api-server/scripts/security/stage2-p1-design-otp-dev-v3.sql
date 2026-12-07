-- CST-DEV Issue #1947 — follow-up V3: scoped Owner read for isolated OTP runtime.
-- DRAFT ONLY. Never apply without exact Supabase project selection and V2 release gate.
-- No SECURITY DEFINER, no role membership, no main app database writer access.
BEGIN;
DO $pre$
BEGIN
  IF current_database()<>'postgres'
    OR current_user<>'postgres'
    OR to_regclass('supabase_migrations.schema_migrations') IS NULL
    OR to_regclass('ai_platform.internal_users') IS NULL
    OR to_regclass('ai_platform.engineering_stage2_design_challenges') IS NULL
    OR to_regclass('ai_platform.engineering_stage2_design_decisions') IS NULL
    OR NOT EXISTS(SELECT 1 FROM pg_roles
        WHERE rolname='engineering_stage2_design_dev_login'
          AND NOT rolsuper AND NOT rolbypassrls AND NOT rolinherit
          AND NOT rolcreatedb AND NOT rolcreaterole
          AND NOT EXISTS(SELECT 1 FROM pg_auth_members m
                         WHERE m.member=pg_roles.oid))
    OR (SELECT count(*) FROM supabase_migrations.schema_migrations
        WHERE (version='20261203052624'
          AND name='gpt02_relock_executor_inactive_stage_dev')
           OR (version='20261201173308'
          AND name='dev_b00103_exact_one_command_rls_20261201'))<>2
  THEN RAISE EXCEPTION 'CST_DEV_STAGE2_P1_V3_TARGET_IDENTITY_INVALID'; END IF;

  IF NOT EXISTS (
       SELECT 1 FROM information_schema.columns
       WHERE table_schema='ai_platform' AND table_name='engineering_stage2_design_decisions'
         AND column_name='receipt_mac'
     ) OR NOT EXISTS (
       SELECT 1 FROM pg_trigger t
       JOIN pg_class c ON c.oid=t.tgrelid
       JOIN pg_namespace n ON n.oid=c.relnamespace
       WHERE n.nspname='ai_platform' AND c.relname='engineering_stage2_design_challenges'
         AND t.tgname='engineering_stage2_design_transition_guard_v2'
         AND t.tgenabled='O'
     )
  THEN RAISE EXCEPTION 'CST_DEV_STAGE2_P1_V3_REQUIRES_VERIFIED_V2'; END IF;

  IF NOT EXISTS (
       SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
       WHERE n.nspname='ai_platform' AND c.relname='internal_users'
         AND c.relrowsecurity AND
             c.relowner<>(SELECT oid FROM pg_roles
                         WHERE rolname='engineering_stage2_design_dev_login')
     ) OR EXISTS (
       SELECT 1 FROM pg_policies
       WHERE schemaname='ai_platform' AND tablename='internal_users'
         AND (policyname='engineering_stage2_design_owner_select_v3'
           OR (cmd IN ('SELECT','ALL')
             AND ('public'=ANY(roles)
               OR 'engineering_stage2_design_dev_login'=ANY(roles))))
     )
  THEN RAISE EXCEPTION 'CST_DEV_STAGE2_P1_V3_OWNER_RLS_DRIFT'; END IF;

  IF has_any_column_privilege('engineering_stage2_design_dev_login',
       'ai_platform.internal_users','SELECT')
     OR has_any_column_privilege('engineering_stage2_design_dev_login',
       'ai_platform.internal_users','INSERT')
     OR has_any_column_privilege('engineering_stage2_design_dev_login',
       'ai_platform.internal_users','UPDATE')
     OR has_any_column_privilege('engineering_stage2_design_dev_login',
       'ai_platform.internal_users','REFERENCES')
     OR has_table_privilege('engineering_stage2_design_dev_login',
       'ai_platform.internal_users','INSERT')
     OR has_table_privilege('engineering_stage2_design_dev_login',
       'ai_platform.internal_users','UPDATE')
     OR has_table_privilege('engineering_stage2_design_dev_login',
       'ai_platform.internal_users','TRUNCATE')
     OR has_table_privilege('engineering_stage2_design_dev_login',
       'ai_platform.internal_users','DELETE')
  THEN RAISE EXCEPTION 'CST_DEV_STAGE2_P1_V3_LEGACY_OWNER_PRIVILEGE'; END IF;

  IF (SELECT count(*) FROM ai_platform.engineering_stage2_design_challenges)<>0
     OR (SELECT count(*) FROM ai_platform.engineering_stage2_design_decisions)<>0
  THEN RAISE EXCEPTION 'CST_DEV_STAGE2_P1_V3_REQUIRES_INACTIVE_OTP'; END IF;
END $pre$;

-- Exact six columns required for live role/status/registered email binding.
-- Never grant SELECT on password_hash, reset tokens, or unrelated users.
GRANT SELECT(id,email,role,account_type,status,must_change_password)
  ON ai_platform.internal_users TO engineering_stage2_design_dev_login;

CREATE POLICY engineering_stage2_design_owner_select_v3
  ON ai_platform.internal_users
  FOR SELECT TO engineering_stage2_design_dev_login
  USING (
    role='owner' AND account_type='internal' AND status='active'
    AND must_change_password IS FALSE
  );

COMMIT;
-- Still NO_GO: this source is not a credential login proof or approval receipt.
