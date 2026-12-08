-- Disposable PostgreSQL17 fixture ONLY. Applied by the launcher to its
-- freshly initialized private 127.0.0.1 database. Never run on CST-DEV.
BEGIN;
CREATE SCHEMA IF NOT EXISTS ai_platform;
CREATE TABLE ai_platform.internal_users (
  id integer PRIMARY KEY,
  email text NOT NULL UNIQUE,
  role text NOT NULL,
  account_type text NOT NULL,
  status text NOT NULL,
  must_change_password boolean NOT NULL,
  password_hash text NOT NULL DEFAULT 'synthetic-not-a-credential',
  private_notes text NOT NULL DEFAULT 'must-not-be-readable'
);
ALTER TABLE ai_platform.internal_users ENABLE ROW LEVEL SECURITY;
INSERT INTO ai_platform.internal_users
  (id,email,role,account_type,status,must_change_password)
VALUES
  (27,'owner@example.test','owner','internal','active',false),
  (28,'employee@example.test','employee','internal','active',false),
  (29,'oldowner@example.test','owner','internal','inactive',false),
  (30,'nextowner@example.test','owner','internal','active',false);
COMMIT;
