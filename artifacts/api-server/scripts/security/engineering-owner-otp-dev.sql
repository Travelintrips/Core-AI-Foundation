-- CST-DEV / Issue #1947 only. Apply only to project xssrfshdrtdfupgqwfdw.
-- Staging migration: creates inert tables and NOLOGIN writer role. No passwords.
-- This is NOT a production migration, no changes to existing approval tables.
BEGIN;
DO $guard$
BEGIN
  IF current_database() <> 'postgres' THEN
    RAISE EXCEPTION 'ENGINEERING_OWNER_OTP_DB_NAME_MISMATCH';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_roles WHERE rolname='engineering_owner_otp_dev_login'
  ) THEN
    CREATE ROLE engineering_owner_otp_dev_login NOLOGIN NOSUPERUSER
      NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS;
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_roles WHERE rolname='engineering_owner_otp_dev_login'
      AND (rolsuper OR rolbypassrls OR rolcreatedb OR rolcreaterole)
  ) THEN
    RAISE EXCEPTION 'ENGINEERING_OWNER_OTP_ROLE_TOO_PRIVILEGED';
  END IF;
END
$guard$;

CREATE TABLE IF NOT EXISTS ai_platform.engineering_owner_otp_challenges (
  challenge_id uuid PRIMARY KEY,
  owner_id integer NOT NULL REFERENCES ai_platform.internal_users(id),
  review_id text NOT NULL CHECK (review_id='issue1947-stage2-owner-review'),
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
CREATE UNIQUE INDEX IF NOT EXISTS engineering_owner_otp_one_pending
  ON ai_platform.engineering_owner_otp_challenges(owner_id,review_id)
  WHERE status='PENDING';
CREATE INDEX IF NOT EXISTS engineering_owner_otp_owner_lookup
  ON ai_platform.engineering_owner_otp_challenges(owner_id,issued_at DESC);

CREATE TABLE IF NOT EXISTS ai_platform.engineering_owner_otp_decisions (
  receipt_id uuid PRIMARY KEY,
  challenge_id uuid NOT NULL UNIQUE
    REFERENCES ai_platform.engineering_owner_otp_challenges(challenge_id),
  owner_id integer NOT NULL REFERENCES ai_platform.internal_users(id),
  decision text NOT NULL CHECK (decision IN ('APPROVED_DESIGN_ONLY','REVISE','REJECTED')),
  payload_text text NOT NULL,
  payload_sha256 char(64) NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX IF NOT EXISTS engineering_owner_receipt_owner_lookup
  ON ai_platform.engineering_owner_otp_decisions(owner_id,recorded_at DESC);

ALTER TABLE ai_platform.engineering_owner_otp_challenges ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_platform.engineering_owner_otp_challenges FORCE ROW LEVEL SECURITY;
ALTER TABLE ai_platform.engineering_owner_otp_decisions ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_platform.engineering_owner_otp_decisions FORCE ROW LEVEL SECURITY;

-- ai_platform may be a Data API schema. NO CLIENT GRANTS.
REVOKE ALL ON TABLE ai_platform.engineering_owner_otp_challenges
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON TABLE ai_platform.engineering_owner_otp_decisions
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON TABLE ai_platform.engineering_owner_otp_challenges
  FROM aicore_dev_runtime;
REVOKE ALL ON TABLE ai_platform.engineering_owner_otp_decisions
  FROM aicore_dev_runtime;

GRANT USAGE ON SCHEMA ai_platform TO engineering_owner_otp_dev_login;
GRANT SELECT,INSERT,UPDATE ON ai_platform.engineering_owner_otp_challenges
  TO engineering_owner_otp_dev_login;
GRANT SELECT,INSERT ON ai_platform.engineering_owner_otp_decisions
  TO engineering_owner_otp_dev_login;
-- Never grant UPDATE/DELETE on the decision ledger to the runtime.
REVOKE UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN
  ON ai_platform.engineering_owner_otp_decisions FROM engineering_owner_otp_dev_login;
REVOKE DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN
  ON ai_platform.engineering_owner_otp_challenges FROM engineering_owner_otp_dev_login;

DROP POLICY IF EXISTS engineering_owner_otp_challenge_reader
  ON ai_platform.engineering_owner_otp_challenges;
DROP POLICY IF EXISTS engineering_owner_otp_challenge_insert
  ON ai_platform.engineering_owner_otp_challenges;
DROP POLICY IF EXISTS engineering_owner_otp_challenge_update
  ON ai_platform.engineering_owner_otp_challenges;
DROP POLICY IF EXISTS engineering_owner_otp_decision_reader
  ON ai_platform.engineering_owner_otp_decisions;
DROP POLICY IF EXISTS engineering_owner_otp_decision_insert
  ON ai_platform.engineering_owner_otp_decisions;

CREATE POLICY engineering_owner_otp_challenge_reader
  ON ai_platform.engineering_owner_otp_challenges FOR SELECT
  TO engineering_owner_otp_dev_login USING (true);
CREATE POLICY engineering_owner_otp_challenge_insert
  ON ai_platform.engineering_owner_otp_challenges FOR INSERT
  TO engineering_owner_otp_dev_login WITH CHECK (project='xssrfshdrtdfupgqwfdw');
CREATE POLICY engineering_owner_otp_challenge_update
  ON ai_platform.engineering_owner_otp_challenges FOR UPDATE
  TO engineering_owner_otp_dev_login
  USING (project='xssrfshdrtdfupgqwfdw')
  WITH CHECK (project='xssrfshdrtdfupgqwfdw');
CREATE POLICY engineering_owner_otp_decision_reader
  ON ai_platform.engineering_owner_otp_decisions FOR SELECT
  TO engineering_owner_otp_dev_login USING (true);
CREATE POLICY engineering_owner_otp_decision_insert
  ON ai_platform.engineering_owner_otp_decisions FOR INSERT
  TO engineering_owner_otp_dev_login
  WITH CHECK (decision IN ('APPROVED_DESIGN_ONLY','REVISE','REJECTED'));

COMMIT;
-- Separate deployment gate: no login password, runtime DSN, feature flag,
-- app restart, protected B001/GPT02 write, or PROD operation is performed here.
