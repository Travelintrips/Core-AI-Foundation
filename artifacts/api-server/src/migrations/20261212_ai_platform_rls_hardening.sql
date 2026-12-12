-- CST-DEV AI Platform RLS hardening (PostgreSQL 17).
-- Applied to project xssrfshdrtdfupgqwfdw on 2026-12-12 after a live
-- privilege/policy audit. Keep this migration in sync with the deployed DDL.
--
-- Scope: 11 ai_platform tables previously reported with RLS disabled.
-- Runtime policies are granted only to aicore_dev_runtime on the four
-- active MCP/OAuth tables. The remaining seven tables intentionally have
-- no application policy/grant and therefore fail closed for non-owner roles.
--
-- Do not FORCE RLS: postgres is the managed maintenance/BYPASSRLS role and
-- dev_gpt02_evidence_owner is a dedicated NOLOGIN owner role. Ownership is
-- preserved; the temporary SET ROLE and schema USAGE are removed in-transaction.

BEGIN;

-- Two GPT02 evidence tables are owned by this dedicated NOLOGIN role.
-- Temporarily obtain SET ROLE and schema USAGE solely to alter those tables.
GRANT dev_gpt02_evidence_owner TO postgres WITH SET TRUE;
GRANT USAGE ON SCHEMA ai_platform TO dev_gpt02_evidence_owner;
SET LOCAL ROLE dev_gpt02_evidence_owner;

REVOKE ALL ON TABLE
  ai_platform.dev_gpt02_binding_attestation_nonces,
  ai_platform.dev_gpt02_task_attempt_binding_claims
FROM anon, authenticated;

ALTER TABLE ai_platform.dev_gpt02_binding_attestation_nonces
  ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_platform.dev_gpt02_task_attempt_binding_claims
  ENABLE ROW LEVEL SECURITY;

RESET ROLE;
REVOKE USAGE ON SCHEMA ai_platform FROM dev_gpt02_evidence_owner;
REVOKE dev_gpt02_evidence_owner FROM postgres GRANTED BY postgres;

-- Remaining nine tables are owned by postgres.
REVOKE ALL ON TABLE
  ai_platform.ai_core_mcp_event_deliveries,
  ai_platform.ai_core_chat_inbox_messages,
  ai_platform.ai_core_mcp_event_subscriptions,
  ai_platform.mcp_oauth_pairings,
  ai_platform.ai_coding_active_file_reservations,
  ai_platform.ai_coding_github_deliveries,
  ai_platform.gpt02_dev_command_archive_20261030,
  ai_platform.gpt02_legacy_commands_archive_20261105,
  ai_platform.gpt02_legacy_responses_archive_20261105
FROM anon, authenticated;

ALTER TABLE ai_platform.ai_core_mcp_event_deliveries ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_platform.ai_core_chat_inbox_messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_platform.ai_core_mcp_event_subscriptions ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_platform.mcp_oauth_pairings ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_platform.ai_coding_active_file_reservations ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_platform.ai_coding_github_deliveries ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_platform.gpt02_dev_command_archive_20261030 ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_platform.gpt02_legacy_commands_archive_20261105 ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_platform.gpt02_legacy_responses_archive_20261105 ENABLE ROW LEVEL SECURITY;

-- Make the policy portion safe to re-run against the already-hardened DEV database.
DROP POLICY IF EXISTS issue1968_runtime_select ON ai_platform.ai_core_mcp_event_deliveries;
DROP POLICY IF EXISTS issue1968_runtime_insert ON ai_platform.ai_core_mcp_event_deliveries;
DROP POLICY IF EXISTS issue1968_runtime_update ON ai_platform.ai_core_mcp_event_deliveries;
DROP POLICY IF EXISTS issue1968_runtime_select ON ai_platform.ai_core_mcp_event_subscriptions;
DROP POLICY IF EXISTS issue1968_runtime_insert ON ai_platform.ai_core_mcp_event_subscriptions;
DROP POLICY IF EXISTS issue1968_runtime_update ON ai_platform.ai_core_mcp_event_subscriptions;
DROP POLICY IF EXISTS issue1968_runtime_select ON ai_platform.ai_core_chat_inbox_messages;
DROP POLICY IF EXISTS issue1968_runtime_insert ON ai_platform.ai_core_chat_inbox_messages;
DROP POLICY IF EXISTS issue1968_runtime_update_read_at ON ai_platform.ai_core_chat_inbox_messages;
DROP POLICY IF EXISTS issue1968_runtime_select ON ai_platform.mcp_oauth_pairings;
DROP POLICY IF EXISTS issue1968_runtime_insert ON ai_platform.mcp_oauth_pairings;
DROP POLICY IF EXISTS issue1968_runtime_update_approval ON ai_platform.mcp_oauth_pairings;
DROP POLICY IF EXISTS issue1968_runtime_delete ON ai_platform.mcp_oauth_pairings;

-- MCP event deliveries: the active runtime needs read/enqueue/update only.
CREATE POLICY issue1968_runtime_select
  ON ai_platform.ai_core_mcp_event_deliveries
  FOR SELECT TO aicore_dev_runtime USING (true);
CREATE POLICY issue1968_runtime_insert
  ON ai_platform.ai_core_mcp_event_deliveries
  FOR INSERT TO aicore_dev_runtime WITH CHECK (true);
CREATE POLICY issue1968_runtime_update
  ON ai_platform.ai_core_mcp_event_deliveries
  FOR UPDATE TO aicore_dev_runtime USING (true) WITH CHECK (true);

-- MCP subscriptions: the active runtime manages verified subscriptions.
CREATE POLICY issue1968_runtime_select
  ON ai_platform.ai_core_mcp_event_subscriptions
  FOR SELECT TO aicore_dev_runtime USING (true);
CREATE POLICY issue1968_runtime_insert
  ON ai_platform.ai_core_mcp_event_subscriptions
  FOR INSERT TO aicore_dev_runtime WITH CHECK (true);
CREATE POLICY issue1968_runtime_update
  ON ai_platform.ai_core_mcp_event_subscriptions
  FOR UPDATE TO aicore_dev_runtime USING (true) WITH CHECK (true);

-- Inbox: runtime may read/enqueue and update only read_at.
CREATE POLICY issue1968_runtime_select
  ON ai_platform.ai_core_chat_inbox_messages
  FOR SELECT TO aicore_dev_runtime USING (true);
CREATE POLICY issue1968_runtime_insert
  ON ai_platform.ai_core_chat_inbox_messages
  FOR INSERT TO aicore_dev_runtime WITH CHECK (true);
CREATE POLICY issue1968_runtime_update_read_at
  ON ai_platform.ai_core_chat_inbox_messages
  FOR UPDATE TO aicore_dev_runtime USING (true) WITH CHECK (true);

-- OAuth pairing: internal runtime only; approval fields are the only
-- mutable fields after creation.
CREATE POLICY issue1968_runtime_select
  ON ai_platform.mcp_oauth_pairings
  FOR SELECT TO aicore_dev_runtime USING (true);
CREATE POLICY issue1968_runtime_insert
  ON ai_platform.mcp_oauth_pairings
  FOR INSERT TO aicore_dev_runtime WITH CHECK (true);
CREATE POLICY issue1968_runtime_update_approval
  ON ai_platform.mcp_oauth_pairings
  FOR UPDATE TO aicore_dev_runtime USING (true) WITH CHECK (true);
CREATE POLICY issue1968_runtime_delete
  ON ai_platform.mcp_oauth_pairings
  FOR DELETE TO aicore_dev_runtime USING (true);

-- Narrow UPDATE grants to columns used by the application services.
REVOKE UPDATE ON ai_platform.ai_core_mcp_event_deliveries FROM aicore_dev_runtime;
GRANT UPDATE (
  status, attempt_count, next_attempt_at, last_http_status,
  last_error, delivered_at, receipt_verified_at, updated_at
) ON ai_platform.ai_core_mcp_event_deliveries TO aicore_dev_runtime;

REVOKE UPDATE ON ai_platform.ai_core_mcp_event_subscriptions FROM aicore_dev_runtime;
GRANT UPDATE (
  principal_id, event_name, arguments_json, arguments_digest,
  callback_url, secret_ciphertext, previous_secret_ciphertext,
  previous_secret_valid_until, verified_at, expires_at, active, updated_at
) ON ai_platform.ai_core_mcp_event_subscriptions TO aicore_dev_runtime;

REVOKE UPDATE ON ai_platform.ai_core_chat_inbox_messages FROM aicore_dev_runtime;
GRANT UPDATE (read_at)
  ON ai_platform.ai_core_chat_inbox_messages TO aicore_dev_runtime;

REVOKE UPDATE ON ai_platform.mcp_oauth_pairings FROM aicore_dev_runtime;
GRANT UPDATE (status, approved_user_id, approved_at)
  ON ai_platform.mcp_oauth_pairings TO aicore_dev_runtime;

-- Seven tables below intentionally have no runtime policy or application
-- grants. They are dormant/reservation/archive/evidence stores; no policy
-- means default-deny for any non-owner role if a future grant is added.
-- GPT02 archive census remains available through its existing SECURITY
-- DEFINER function owned by postgres (BYPASSRLS), independently verified.

DO $assert$
DECLARE
  enabled_count integer;
  runtime_policy_count integer;
BEGIN
  SELECT count(*) INTO enabled_count
  FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'ai_platform'
    AND c.relname IN (
      'ai_core_mcp_event_deliveries',
      'ai_core_chat_inbox_messages',
      'ai_core_mcp_event_subscriptions',
      'mcp_oauth_pairings',
      'ai_coding_active_file_reservations',
      'dev_gpt02_binding_attestation_nonces',
      'gpt02_dev_command_archive_20261030',
      'ai_coding_github_deliveries',
      'gpt02_legacy_commands_archive_20261105',
      'dev_gpt02_task_attempt_binding_claims',
      'gpt02_legacy_responses_archive_20261105'
    )
    AND c.relrowsecurity;
  IF enabled_count <> 11 THEN
    RAISE EXCEPTION 'ISSUE1968_RLS_ENABLE_COUNT_MISMATCH: %', enabled_count;
  END IF;

  SELECT count(*) INTO runtime_policy_count
  FROM pg_policy p
  JOIN pg_class c ON c.oid = p.polrelid
  JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'ai_platform'
    AND c.relname IN (
      'ai_core_mcp_event_deliveries',
      'ai_core_chat_inbox_messages',
      'ai_core_mcp_event_subscriptions',
      'mcp_oauth_pairings'
    )
    AND p.polroles = ARRAY[(SELECT oid FROM pg_roles WHERE rolname='aicore_dev_runtime')]::oid[];
  IF runtime_policy_count <> 13 THEN
    RAISE EXCEPTION 'ISSUE1968_RUNTIME_POLICY_COUNT_MISMATCH: %', runtime_policy_count;
  END IF;

  IF has_schema_privilege('anon', 'ai_platform', 'USAGE')
     OR has_schema_privilege('authenticated', 'ai_platform', 'USAGE') THEN
    RAISE EXCEPTION 'ISSUE1968_PUBLIC_SCHEMA_USAGE_UNEXPECTED';
  END IF;

  IF has_column_privilege(
       'aicore_dev_runtime',
       'ai_platform.ai_core_chat_inbox_messages',
       'title',
       'UPDATE'
     )
     OR has_column_privilege(
       'aicore_dev_runtime',
       'ai_platform.ai_core_mcp_event_deliveries',
       'payload_json',
       'UPDATE'
     )
     OR has_column_privilege(
       'aicore_dev_runtime',
       'ai_platform.mcp_oauth_pairings',
       'code',
       'UPDATE'
     ) THEN
    RAISE EXCEPTION 'ISSUE1968_UPDATE_COLUMN_SCOPE_TOO_BROAD';
  END IF;
END
$assert$;

COMMIT;
