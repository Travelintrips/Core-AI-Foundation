-- CST-DEV / Issue #1947 only. Apply only to project xssrfshdrtdfupgqwfdw.
-- NEW CST-DEV P1 design approval schema proposal, NOT YET APPLIED.
-- Fail closed if new dedicated role/table already exists.
-- Never substitute the old Owner OTP design tables/role.
-- Use read-only verification for existing structures. No passwords.
-- This is NOT a production migration, no changes to existing approval tables.
BEGIN;
DO $guard$
BEGIN
  IF current_database() <> 'postgres' THEN
    RAISE EXCEPTION 'ENGINEERING_OWNER_OTP_DB_NAME_MISMATCH';
  END IF;
  -- Require two pre-existing CST-DEV migration ledger markers that were
  -- provisioned BEFORE Issue 1947. A generic DB named postgres is insufficient.
  -- The operator must also use the Supabase migration API with the exact
  -- target project_id=xssrfshdrtdfupgqwfdw; never generic psql/PROD.
  IF to_regclass('supabase_migrations.schema_migrations') IS NULL THEN
    RAISE EXCEPTION 'ENGINEERING_OWNER_OTP_DEV_MIGRATION_IDENTITY_MISSING';
  END IF;
  IF (SELECT count(*) FROM supabase_migrations.schema_migrations
      WHERE (version='20261203052624' AND name='gpt02_relock_executor_inactive_stage_dev')
         OR (version='20261201173308' AND name='dev_b00103_exact_one_command_rls_20261201'))<>2 THEN
    RAISE EXCEPTION 'ENGINEERING_OWNER_OTP_WRONG_PROJECT_HISTORY';
  END IF;
  -- An initial migration must not inherit unknown role/table ownership,
  -- effective grants, RLS policies or legacy schema definitions.
  IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname='engineering_stage2_design_dev_login')
    OR to_regclass('ai_platform.engineering_stage2_design_challenges') IS NOT NULL
    OR to_regclass('ai_platform.engineering_stage2_design_decisions') IS NOT NULL THEN
    RAISE EXCEPTION 'ENGINEERING_OWNER_OTP_ALREADY_STAGED_USE_READ_ONLY_AUDIT';
  END IF;
  CREATE ROLE engineering_stage2_design_dev_login NOLOGIN NOSUPERUSER
    NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS;
END
$guard$;

CREATE TABLE ai_platform.engineering_stage2_design_challenges (
  challenge_id uuid PRIMARY KEY,
  owner_id integer NOT NULL REFERENCES ai_platform.internal_users(id),
  review_id text NOT NULL CHECK (review_id='issue1947-p1-terminal-e2e-design-20261206'),
  project text NOT NULL CHECK (project='xssrfshdrtdfupgqwfdw'),
  decision text NOT NULL CHECK (decision IN ('APPROVED_DESIGN_ONLY','REVISE','REJECTED')),
  source_sha char(40) NOT NULL,
  manifest_sha256 char(64) NOT NULL,
  reviewer_report_sha256 char(64) NOT NULL,
  reviewer_run_id text NOT NULL,
  reviewer_verdict text NOT NULL CHECK (reviewer_verdict IN ('APPROVED','REVISE','REJECTED')),
  session_sha256 char(64) NOT NULL,
  email_hmac char(64) NOT NULL,
  context_sha256 char(64) NOT NULL,
  otp_hmac char(64) NOT NULL,
  nonce_sha256 char(64) NOT NULL UNIQUE,
  status text NOT NULL DEFAULT 'PENDING'
    CHECK (status IN ('PENDING','REPLACED','INVALIDATED','CONSUMED')),
  attempts smallint NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 5),
  issued_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  otp_sent_at timestamptz,
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz
);
CREATE UNIQUE INDEX engineering_stage2_design_one_pending
  ON ai_platform.engineering_stage2_design_challenges(owner_id,review_id)
  WHERE status='PENDING';
CREATE INDEX engineering_stage2_design_owner_lookup
  ON ai_platform.engineering_stage2_design_challenges(owner_id,issued_at DESC);

CREATE TABLE ai_platform.engineering_stage2_design_decisions (
  receipt_id uuid PRIMARY KEY,
  challenge_id uuid NOT NULL UNIQUE
    REFERENCES ai_platform.engineering_stage2_design_challenges(challenge_id),
  owner_id integer NOT NULL REFERENCES ai_platform.internal_users(id),
  decision text NOT NULL CHECK (decision IN ('APPROVED_DESIGN_ONLY','REVISE','REJECTED')),
  payload_text text NOT NULL,
  payload_sha256 char(64) NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX engineering_stage2_design_receipt_owner_lookup
  ON ai_platform.engineering_stage2_design_decisions(owner_id,recorded_at DESC);

ALTER TABLE ai_platform.engineering_stage2_design_challenges ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_platform.engineering_stage2_design_challenges FORCE ROW LEVEL SECURITY;
ALTER TABLE ai_platform.engineering_stage2_design_decisions ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_platform.engineering_stage2_design_decisions FORCE ROW LEVEL SECURITY;

-- ai_platform may be a Data API schema. NO CLIENT GRANTS.
REVOKE ALL ON TABLE ai_platform.engineering_stage2_design_challenges
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON TABLE ai_platform.engineering_stage2_design_decisions
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON TABLE ai_platform.engineering_stage2_design_challenges
  FROM aicore_dev_runtime;
REVOKE ALL ON TABLE ai_platform.engineering_stage2_design_decisions
  FROM aicore_dev_runtime;

GRANT USAGE ON SCHEMA ai_platform TO engineering_stage2_design_dev_login;
GRANT SELECT,INSERT ON ai_platform.engineering_stage2_design_challenges
  TO engineering_stage2_design_dev_login;
GRANT UPDATE(status,attempts,otp_sent_at,consumed_at)
  ON ai_platform.engineering_stage2_design_challenges
  TO engineering_stage2_design_dev_login;
GRANT SELECT,INSERT ON ai_platform.engineering_stage2_design_decisions
  TO engineering_stage2_design_dev_login;
-- Never grant UPDATE/DELETE on the decision ledger to the runtime.
REVOKE UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN
  ON ai_platform.engineering_stage2_design_decisions FROM engineering_stage2_design_dev_login;
REVOKE DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN
  ON ai_platform.engineering_stage2_design_challenges FROM engineering_stage2_design_dev_login;

-- No DROP POLICY: this initial-only migration refuses existing tables or
-- policies before any DDL. Never rerun against the already-staged live DEV DB.

CREATE POLICY engineering_stage2_design_challenge_reader
  ON ai_platform.engineering_stage2_design_challenges FOR SELECT
  TO engineering_stage2_design_dev_login USING (true);
CREATE POLICY engineering_stage2_design_challenge_insert
  ON ai_platform.engineering_stage2_design_challenges FOR INSERT
  TO engineering_stage2_design_dev_login WITH CHECK (project='xssrfshdrtdfupgqwfdw');
CREATE POLICY engineering_stage2_design_challenge_update
  ON ai_platform.engineering_stage2_design_challenges FOR UPDATE
  TO engineering_stage2_design_dev_login
  USING (project='xssrfshdrtdfupgqwfdw')
  WITH CHECK (project='xssrfshdrtdfupgqwfdw');
CREATE POLICY engineering_stage2_design_decision_reader
  ON ai_platform.engineering_stage2_design_decisions FOR SELECT
  TO engineering_stage2_design_dev_login USING (true);
CREATE POLICY engineering_stage2_design_decision_insert
  ON ai_platform.engineering_stage2_design_decisions FOR INSERT
  TO engineering_stage2_design_dev_login
  WITH CHECK (decision IN ('APPROVED_DESIGN_ONLY','REVISE','REJECTED'));

COMMIT;
-- Separate deployment gate: no login password, runtime DSN, feature flag,
-- app restart, protected B001/GPT02 write, or PROD operation is performed here.
