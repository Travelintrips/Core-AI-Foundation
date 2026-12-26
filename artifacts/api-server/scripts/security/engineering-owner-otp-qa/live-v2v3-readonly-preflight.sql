-- Issue #1947, CST-DEV ONLY. Read-only V2/V3 structural preflight.
-- Run only through a project-pinned connection: xssrfshdrtdfupgqwfdw.
-- No DDL, no DML, no SET ROLE, no credentials and no Owner OTP.
-- A PASS is NOT a SCRAM/TLS login proof, migration approval or release GO.
WITH role_guard AS (
  SELECT COUNT(*)::int AS role_count,
    COUNT(*) FILTER (WHERE rolcanlogin AND rolconnlimit=1
      AND rolvaliduntil>clock_timestamp() AND NOT rolsuper AND NOT rolbypassrls
      AND NOT rolinherit AND NOT rolcreatedb AND NOT rolcreaterole)::int AS safe_roles,
    MAX(oid) AS role_oid
  FROM pg_roles WHERE rolname='engineering_owner_otp_dev_login'
), checkup AS (
 SELECT
   current_database()='postgres' AND current_user='postgres' AS db_context,
   (SELECT COUNT(*)=2 FROM supabase_migrations.schema_migrations
     WHERE (version='20261203052624' AND name='gpt02_relock_executor_inactive_stage_dev')
        OR (version='20261201173308' AND name='dev_b00103_exact_one_command_rls_20261201')) AS dev_history,
   to_regclass('ai_platform.engineering_owner_otp_challenges') IS NOT NULL
     AND to_regclass('ai_platform.engineering_owner_otp_decisions') IS NOT NULL AS staged_tables_exist,
   (SELECT COUNT(*)=2 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
     WHERE n.nspname='ai_platform'
     AND c.relname IN ('engineering_owner_otp_challenges','engineering_owner_otp_decisions')
     AND c.relrowsecurity AND c.relforcerowsecurity) AS otp_force_rls,
   (SELECT COUNT(*)=0 FROM ai_platform.engineering_owner_otp_challenges) AS no_challenges,
   (SELECT COUNT(*)=0 FROM ai_platform.engineering_owner_otp_decisions) AS no_receipts,
   (SELECT COUNT(*)=0 FROM information_schema.columns
     WHERE table_schema='ai_platform' AND table_name='engineering_owner_otp_decisions'
     AND column_name='receipt_mac') AS v2_mac_not_applied,
   (SELECT COUNT(*)=0 FROM pg_proc WHERE proname='engineering_owner_otp_transition_guard_v2') AS v2_function_absent,
   (SELECT COUNT(*)=1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
     WHERE n.nspname='ai_platform' AND c.relname='internal_users'
       AND c.relrowsecurity AND c.relowner<>(SELECT role_oid FROM role_guard)) AS owner_rls_preserved,
   (SELECT COUNT(*)=0 FROM pg_policies p WHERE p.schemaname='ai_platform' AND
      p.tablename='internal_users'
      AND (p.policyname='engineering_owner_otp_owner_select_v3'
        OR (p.cmd IN ('SELECT','ALL') AND
          ('public'=ANY(p.roles) OR 'engineering_owner_otp_dev_login'=ANY(p.roles))))) AS no_conflicting_policy,
   (SELECT COUNT(*)=0 FROM pg_auth_members m WHERE m.member=(SELECT role_oid FROM role_guard)) AS no_role_membership,
   (SELECT role_count=1 AND safe_roles=1 FROM role_guard) AS role_restricted,
   NOT has_any_column_privilege('engineering_owner_otp_dev_login','ai_platform.internal_users','SELECT')
     AND NOT has_any_column_privilege('engineering_owner_otp_dev_login','ai_platform.internal_users','INSERT')
     AND NOT has_any_column_privilege('engineering_owner_otp_dev_login','ai_platform.internal_users','UPDATE')
     AND NOT has_any_column_privilege('engineering_owner_otp_dev_login','ai_platform.internal_users','REFERENCES')
     AND NOT has_table_privilege('engineering_owner_otp_dev_login','ai_platform.internal_users','TRUNCATE')
     AND NOT has_table_privilege('engineering_owner_otp_dev_login','ai_platform.internal_users','DELETE')
       AS no_owner_table_privileges
)
SELECT CASE WHEN db_context AND dev_history AND staged_tables_exist AND otp_force_rls
  AND no_challenges AND no_receipts AND v2_mac_not_applied AND v2_function_absent
  AND owner_rls_preserved AND no_conflicting_policy AND no_role_membership
  AND role_restricted AND no_owner_table_privileges
  THEN 'STRUCTURAL_PREFLIGHT_PASS__AUTH_AND_RELEASE_PENDING'
  ELSE 'BLOCKED__INVESTIGATE_SCHEMA_OR_PRIVILEGE_DRIFT' END AS state,
  db_context,dev_history,staged_tables_exist,otp_force_rls,no_challenges,no_receipts,
  v2_mac_not_applied,v2_function_absent,owner_rls_preserved,no_conflicting_policy,
  no_role_membership,role_restricted,no_owner_table_privileges,
  false AS role_scram_login_verified,
  false AS owner_otp_e2e_verified,
  false AS migration_or_deployment_authorized
FROM checkup;
