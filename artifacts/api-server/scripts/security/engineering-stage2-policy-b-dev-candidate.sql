-- CST-DEV Issue1947 Policy B — default-OFF, REVIEW-ONLY DRAFT.
-- DO NOT APPLY TO CST-DEV OR PROD WITHOUT SEPARATE AUTHENTICATED OWNER
-- POLICY AUTHORIZATION, INDEPENDENT SECURITY REVIEW, AND A DEV RELEASE GATE.
-- Prepared for a brand-new isolated PostgreSQL17 test cluster first.
-- No password, no Owner account, no shared runtime, no Dispatch/PROD grant.

BEGIN;

DO $$
BEGIN
  IF current_database()<>'postgres' THEN
    RAISE EXCEPTION 'POLICY_B_DEV_MIGRATION_WRONG_DATABASE';
  END IF;
END
$$;

CREATE SCHEMA IF NOT EXISTS ai_platform;

DO $$
BEGIN
  IF NOT EXISTS(SELECT 1 FROM pg_roles
                WHERE rolname='engineering_stage2_policy_b_dev_login') THEN
    EXECUTE 'CREATE ROLE engineering_stage2_policy_b_dev_login ' ||
      'NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE ' ||
      'NOINHERIT NOREPLICATION NOBYPASSRLS CONNECTION LIMIT 1';
  END IF;
END
$$;

-- Never set a database password or enable LOGIN from this migration.
DO $$
DECLARE r record;
BEGIN
  SELECT rolcanlogin,rolinherit,rolsuper,rolbypassrls,rolcreaterole,
    rolcreatedb,rolreplication,rolconnlimit
  INTO r FROM pg_roles WHERE rolname='engineering_stage2_policy_b_dev_login';
  IF NOT FOUND OR r.rolcanlogin OR r.rolinherit OR r.rolsuper OR
    r.rolbypassrls OR r.rolcreaterole OR r.rolcreatedb OR
    r.rolreplication OR r.rolconnlimit<>1 OR EXISTS(
      SELECT 1 FROM pg_auth_members m
      JOIN pg_roles p ON p.oid=m.member
      WHERE p.rolname='engineering_stage2_policy_b_dev_login'
    ) THEN
    RAISE EXCEPTION 'POLICY_B_ROLE_ALREADY_DRIFTED';
  END IF;
END
$$;

CREATE TABLE IF NOT EXISTS ai_platform.engineering_stage2_policy_b_challenges (
 challenge_id uuid PRIMARY KEY,
 owner_id integer NOT NULL CHECK(owner_id>0),
 project text NOT NULL CHECK(project='xssrfshdrtdfupgqwfdw'),
 purpose text NOT NULL CHECK(
   purpose='ISSUE1947_STAGE2_P1_POLICY_AMENDMENT_REVIEW_ONLY'),
 decision text NOT NULL CHECK(decision IN (
  'ACCEPT_REDUCED_REVIEWER_PROVENANCE','REVISE','REJECTED')),
 proposal_sha256 char(64) NOT NULL CHECK(proposal_sha256 ~ '^[a-f0-9]{64}$'),
 pr_head_sha char(40) NOT NULL CHECK(pr_head_sha ~ '^[a-f0-9]{40}$'),
 context_sha256 char(64) NOT NULL CHECK(context_sha256 ~ '^[a-f0-9]{64}$'),
 session_sha256 char(64) NOT NULL CHECK(session_sha256 ~ '^[a-f0-9]{64}$'),
 email_hmac char(64) NOT NULL CHECK(email_hmac ~ '^[a-f0-9]{64}$'),
 otp_hmac char(64) NOT NULL CHECK(otp_hmac ~ '^[a-f0-9]{64}$'),
 nonce_sha256 char(64) NOT NULL UNIQUE CHECK(nonce_sha256 ~ '^[a-f0-9]{64}$'),
 status text NOT NULL DEFAULT 'PENDING' CHECK(
  status IN ('PENDING','SENT','CONSUMED','INVALIDATED','REPLACED')),
 attempts integer NOT NULL DEFAULT 0 CHECK(attempts BETWEEN 0 AND 5),
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 expires_at timestamptz NOT NULL,
 otp_sent_at timestamptz,
 consumed_at timestamptz,
 CONSTRAINT policy_b_five_minute_expiry CHECK(
  expires_at<=created_at+interval '5 minutes')
);
CREATE UNIQUE INDEX IF NOT EXISTS engineering_stage2_policy_b_one_active
 ON ai_platform.engineering_stage2_policy_b_challenges(owner_id,purpose)
 WHERE status IN ('PENDING','SENT');

CREATE TABLE IF NOT EXISTS ai_platform.engineering_stage2_policy_b_decisions (
 receipt_id uuid PRIMARY KEY,
 challenge_id uuid NOT NULL UNIQUE
   REFERENCES ai_platform.engineering_stage2_policy_b_challenges(challenge_id),
 owner_id integer NOT NULL CHECK(owner_id>0),
 decision text NOT NULL CHECK(decision IN (
   'ACCEPT_REDUCED_REVIEWER_PROVENANCE','REVISE','REJECTED')),
 purpose text NOT NULL CHECK(purpose='CST_DEV_STAGE2_POLICY_B_CONSENT_ONLY'),
 payload_sha256 char(64) NOT NULL CHECK(payload_sha256 ~ '^[a-f0-9]{64}$'),
 receipt_mac_sha256 char(64) NOT NULL CHECK(receipt_mac_sha256 ~ '^[a-f0-9]{64}$'),
 recorded_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

ALTER TABLE ai_platform.engineering_stage2_policy_b_challenges
 ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_platform.engineering_stage2_policy_b_challenges
 FORCE ROW LEVEL SECURITY;
ALTER TABLE ai_platform.engineering_stage2_policy_b_decisions
 ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_platform.engineering_stage2_policy_b_decisions
 FORCE ROW LEVEL SECURITY;

CREATE POLICY policy_b_challenge_read
 ON ai_platform.engineering_stage2_policy_b_challenges
 FOR SELECT TO engineering_stage2_policy_b_dev_login
 USING(project='xssrfshdrtdfupgqwfdw');
CREATE POLICY policy_b_challenge_insert
 ON ai_platform.engineering_stage2_policy_b_challenges
 FOR INSERT TO engineering_stage2_policy_b_dev_login
 WITH CHECK(project='xssrfshdrtdfupgqwfdw');
CREATE POLICY policy_b_challenge_update
 ON ai_platform.engineering_stage2_policy_b_challenges
 FOR UPDATE TO engineering_stage2_policy_b_dev_login
 USING(project='xssrfshdrtdfupgqwfdw')
 WITH CHECK(project='xssrfshdrtdfupgqwfdw');
CREATE POLICY policy_b_decision_read
 ON ai_platform.engineering_stage2_policy_b_decisions
 FOR SELECT TO engineering_stage2_policy_b_dev_login
 USING(true);
CREATE POLICY policy_b_decision_insert
 ON ai_platform.engineering_stage2_policy_b_decisions
 FOR INSERT TO engineering_stage2_policy_b_dev_login
 WITH CHECK(purpose='CST_DEV_STAGE2_POLICY_B_CONSENT_ONLY');

REVOKE ALL ON ai_platform.engineering_stage2_policy_b_challenges FROM PUBLIC;
REVOKE ALL ON ai_platform.engineering_stage2_policy_b_decisions FROM PUBLIC;
GRANT USAGE ON SCHEMA ai_platform TO engineering_stage2_policy_b_dev_login;
GRANT SELECT,INSERT ON ai_platform.engineering_stage2_policy_b_challenges
 TO engineering_stage2_policy_b_dev_login;
GRANT UPDATE(status,attempts,otp_sent_at,consumed_at)
 ON ai_platform.engineering_stage2_policy_b_challenges
 TO engineering_stage2_policy_b_dev_login;
GRANT SELECT,INSERT ON ai_platform.engineering_stage2_policy_b_decisions
 TO engineering_stage2_policy_b_dev_login;

-- Deny unexpected extra grants/policies before committing (fail closed).
DO $$
DECLARE
 r record;
BEGIN
 SELECT
   (SELECT count(*) FROM pg_policies WHERE schemaname='ai_platform'
     AND tablename IN ('engineering_stage2_policy_b_challenges',
                       'engineering_stage2_policy_b_decisions')) AS policies,
   (SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
     WHERE n.nspname='ai_platform' AND c.relname IN (
       'engineering_stage2_policy_b_challenges','engineering_stage2_policy_b_decisions')
     AND c.relrowsecurity AND c.relforcerowsecurity) AS forced,
   has_table_privilege('engineering_stage2_policy_b_dev_login',
     'ai_platform.engineering_stage2_policy_b_decisions','UPDATE') AS can_update_receipt,
   has_table_privilege('engineering_stage2_policy_b_dev_login',
     'ai_platform.engineering_stage2_policy_b_decisions','DELETE') AS can_delete_receipt,
   has_column_privilege('engineering_stage2_policy_b_dev_login',
     'ai_platform.engineering_stage2_policy_b_challenges','owner_id','UPDATE') AS can_edit_owner,
   has_schema_privilege('engineering_stage2_policy_b_dev_login',
     'ai_platform','CREATE') AS can_create
 INTO r;
 IF NOT FOUND OR r.policies<>5 OR r.forced<>2 OR
    r.can_update_receipt OR r.can_delete_receipt OR r.can_edit_owner OR r.can_create THEN
   RAISE EXCEPTION 'POLICY_B_DEV_MIGRATION_LEAST_PRIVILEGE_DRIFT';
 END IF;
END
$$;

-- Existing Owner identity table stays owned by its current owner; no
-- password/credential columns, global login grants or new Super Admin.
-- Refuse this candidate on databases without the existing RLS boundary.
DO $$
BEGIN
  IF to_regclass('ai_platform.internal_users') IS NULL OR NOT EXISTS (
    SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname='ai_platform' AND c.relname='internal_users'
      AND c.relrowsecurity
  ) THEN
    RAISE EXCEPTION 'POLICY_B_OWNER_RLS_NOT_PREPARED';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname='ai_platform' AND tablename='internal_users'
      AND cmd IN ('SELECT','ALL')
      AND 'public'::name=ANY(roles)
  ) THEN
    RAISE EXCEPTION 'POLICY_B_OWNER_PUBLIC_POLICY_NOT_ALLOWED';
  END IF;
END
$$;

CREATE POLICY engineering_stage2_policy_b_owner_read
  ON ai_platform.internal_users
  FOR SELECT TO engineering_stage2_policy_b_dev_login
  USING(role='owner' AND account_type='internal' AND
        status='active' AND must_change_password IS FALSE);
GRANT SELECT(id,email,role,account_type,status,must_change_password)
  ON ai_platform.internal_users TO engineering_stage2_policy_b_dev_login;

-- The role must have ONLY six metadata columns; any extra or write
-- privilege fails the entire transaction, never a partially-open reader.
DO $$
DECLARE r record;
BEGIN
  SELECT
    has_table_privilege('engineering_stage2_policy_b_dev_login',
      'ai_platform.internal_users','SELECT') AS broad_read,
    (has_any_column_privilege('engineering_stage2_policy_b_dev_login',
      'ai_platform.internal_users','UPDATE')
      OR has_any_column_privilege('engineering_stage2_policy_b_dev_login',
      'ai_platform.internal_users','INSERT')
      OR has_any_column_privilege('engineering_stage2_policy_b_dev_login',
      'ai_platform.internal_users','REFERENCES')) AS write_column,
    has_table_privilege('engineering_stage2_policy_b_dev_login',
      'ai_platform.internal_users','DELETE') AS del,
    (SELECT COALESCE(bool_or(has_column_privilege(
        'engineering_stage2_policy_b_dev_login',
        'ai_platform.internal_users',c.column_name,'SELECT')),false)
     FROM information_schema.columns c
     WHERE c.table_schema='ai_platform' AND c.table_name='internal_users'
       AND c.column_name NOT IN
       ('id','email','role','account_type','status','must_change_password'))
       AS extra_read,
    (SELECT count(*) FROM pg_policies WHERE schemaname='ai_platform'
       AND tablename='internal_users' AND cmd IN ('SELECT','ALL')
       AND ('engineering_stage2_policy_b_dev_login'::name=ANY(roles)
         OR 'public'::name=ANY(roles))) AS applicable
  INTO r;
  IF r.broad_read OR r.write_column OR r.del OR r.extra_read
     OR r.applicable<>1 THEN
    RAISE EXCEPTION 'POLICY_B_OWNER_READER_PRIVILEGE_DRIFT';
  END IF;
END
$$;

COMMIT;
