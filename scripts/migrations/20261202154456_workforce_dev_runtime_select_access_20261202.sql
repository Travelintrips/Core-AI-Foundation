-- CST-DEV ONLY: Workforce read access for the isolated AI Core runtime.
-- Supabase project: xssrfshdrtdfupgqwfdw (CST-DEV).
-- Applied to CST-DEV as migration 20261202154456_workforce_dev_runtime_select_access_20261202.
-- This is SELECT-only. It does not grant INSERT, UPDATE, DELETE, TRUNCATE, or schema ownership.
-- RLS remains enabled on every affected table. Do not apply to PROD.

DO $guard$
DECLARE
  v_table text;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_roles
    WHERE rolname = 'aicore_dev_runtime'
      AND rolsuper IS FALSE
      AND rolbypassrls IS FALSE
  ) THEN
    RAISE EXCEPTION 'CST_DEV_EXPECTED_NONBYPASS_RUNTIME_ROLE_MISSING';
  END IF;

  FOREACH v_table IN ARRAY ARRAY[
    'ai_employees',
    'ai_departments',
    'ai_employee_skills',
    'ai_skills',
    'ai_tools',
    'ai_workload',
    'employee_tool_permissions'
  ] LOOP
    IF NOT EXISTS (
      SELECT 1
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'ai_platform'
        AND c.relname = v_table
        AND c.relkind = 'r'
        AND c.relrowsecurity IS TRUE
    ) THEN
      RAISE EXCEPTION 'CST_DEV_EXPECTED_RLS_TABLE_MISSING: %', v_table;
    END IF;

    IF EXISTS (
      SELECT 1
      FROM pg_policy p
      JOIN pg_class c ON c.oid = p.polrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'ai_platform'
        AND c.relname = v_table
        AND p.polname = 'aicore_dev_runtime_workforce_select'
    ) THEN
      RAISE EXCEPTION 'CST_DEV_WORKFORCE_POLICY_NAME_COLLISION: %', v_table;
    END IF;
  END LOOP;
END
$guard$;

GRANT SELECT ON TABLE
  ai_platform.ai_employees,
  ai_platform.ai_departments,
  ai_platform.ai_employee_skills,
  ai_platform.ai_skills,
  ai_platform.ai_tools,
  ai_platform.ai_workload,
  ai_platform.employee_tool_permissions
TO aicore_dev_runtime;

CREATE POLICY aicore_dev_runtime_workforce_select
  ON ai_platform.ai_employees
  FOR SELECT TO aicore_dev_runtime USING (true);

CREATE POLICY aicore_dev_runtime_workforce_select
  ON ai_platform.ai_departments
  FOR SELECT TO aicore_dev_runtime USING (true);

CREATE POLICY aicore_dev_runtime_workforce_select
  ON ai_platform.ai_employee_skills
  FOR SELECT TO aicore_dev_runtime USING (true);

CREATE POLICY aicore_dev_runtime_workforce_select
  ON ai_platform.ai_skills
  FOR SELECT TO aicore_dev_runtime USING (true);

CREATE POLICY aicore_dev_runtime_workforce_select
  ON ai_platform.ai_tools
  FOR SELECT TO aicore_dev_runtime USING (true);

CREATE POLICY aicore_dev_runtime_workforce_select
  ON ai_platform.ai_workload
  FOR SELECT TO aicore_dev_runtime USING (true);

CREATE POLICY aicore_dev_runtime_workforce_select
  ON ai_platform.employee_tool_permissions
  FOR SELECT TO aicore_dev_runtime USING (true);
