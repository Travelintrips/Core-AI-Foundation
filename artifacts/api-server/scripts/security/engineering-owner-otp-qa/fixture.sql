-- Synthetic owner and roles for disposable PostgreSQL only.
CREATE ROLE anon NOLOGIN;
CREATE ROLE authenticated NOLOGIN;
CREATE ROLE service_role NOLOGIN;
CREATE ROLE aicore_dev_runtime NOLOGIN;
-- Synthetic replay of two pre-existing CST-DEV migration-history markers.
-- In production the Supabase management API, NOT these fixture rows,
-- authenticates the exact project_id before initial DDL is submitted.
CREATE SCHEMA supabase_migrations;
CREATE TABLE supabase_migrations.schema_migrations (version text NOT NULL, name text NOT NULL);
INSERT INTO supabase_migrations.schema_migrations(version,name) VALUES
  ('20261203052624','gpt02_relock_executor_inactive_stage_dev'),
  ('20261201173308','dev_b00103_exact_one_command_rls_20261201');
CREATE SCHEMA ai_platform;
CREATE TABLE ai_platform.internal_users (
  id integer PRIMARY KEY,
  role text NOT NULL,
  status text NOT NULL,
  account_type text NOT NULL,
  email text NOT NULL,
  must_change_password boolean NOT NULL DEFAULT false,
  password_hash text NOT NULL DEFAULT 'synthetic-placeholder'
);
INSERT INTO ai_platform.internal_users
  (id,role,status,account_type,email,must_change_password)
VALUES (1,'owner','active','internal','owner@example.test',false),
       (2,'manager','active','internal','manager@example.test',false);
ALTER TABLE ai_platform.internal_users ENABLE ROW LEVEL SECURITY;
