-- CST-DEV only: Owner email-OTP step-up and immutable DESIGN_ONLY decision receipts.
-- Source-only PR migration. Do not run against an active database until separately approved.
BEGIN;
SET LOCAL search_path = pg_catalog, pg_temp;

-- Initial-install migration only. Reusing a table created by another schema
-- tool could silently skip inline constraints, even under a trusted owner.
-- Never reconcile or replace existing receipt objects implicitly. Migration
-- history must prevent replay; partial/legacy objects require a separately
-- authorized reconciliation migration.
DO $fresh_install$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'ai_platform' AND c.relname IN (
      'owner_review_active_target', 'owner_review_otp_challenges',
      'owner_review_decision_receipts', 'owner_review_otp_challenges_owner_review_idx',
      'owner_review_otp_challenges_expiry_idx', 'owner_review_otp_challenges_active_key_uq',
      'owner_review_decision_receipts_revision_uq')
  ) OR EXISTS (
    SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'ai_platform' AND p.proname IN (
      'rotate_owner_review_target_revision','lock_owner_review_active_target','lock_owner_review_owner',
      'reject_owner_review_receipt_mutation','check_owner_review_receipt_binding',
      'check_owner_review_consumption_binding','guard_owner_review_challenge_transition')
  ) THEN
    RAISE EXCEPTION 'owner review initial install refuses pre-existing protected objects';
  END IF;
END
$fresh_install$;

-- Empty by default. Only a separately authorized database administrator
-- may pin/rotate the shared DEV target. The runtime role cannot write it.
CREATE TABLE ai_platform.owner_review_active_target (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  revision uuid NOT NULL DEFAULT gen_random_uuid(),
  review_id text NOT NULL CHECK (char_length(review_id) BETWEEN 1 AND 160),
  source_sha text NOT NULL CHECK (source_sha ~ '^[a-f0-9]{40}$'),
  manifest_sha256 text NOT NULL CHECK (manifest_sha256 ~ '^[a-f0-9]{64}$'),
  reviewer_report_sha256 text NOT NULL CHECK (reviewer_report_sha256 ~ '^[a-f0-9]{64}$'),
  reviewer_run_ref text NOT NULL CHECK (char_length(reviewer_run_ref) BETWEEN 1 AND 200),
  reviewer_verdict text NOT NULL CHECK (reviewer_verdict IN ('PASS_SOURCE_ONLY','REVISE','REJECTED','REVIEW_INCOMPLETE'))
);
ALTER TABLE ai_platform.owner_review_active_target ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON ai_platform.owner_review_active_target FROM PUBLIC;

-- Even re-pinning identical evidence gets a fresh revision; no stale
-- challenge can become current again after a target rotation (ABA).
CREATE FUNCTION ai_platform.rotate_owner_review_target_revision()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  NEW.revision := gen_random_uuid();
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS owner_review_target_revision_rotation ON ai_platform.owner_review_active_target;
CREATE TRIGGER owner_review_target_revision_rotation
  BEFORE INSERT OR UPDATE ON ai_platform.owner_review_active_target
  FOR EACH ROW EXECUTE FUNCTION ai_platform.rotate_owner_review_target_revision();

-- FOR SHARE requires UPDATE privileges on a table. This narrow fixed-query
-- definer function permits a transaction-held row lock without granting the
-- service role target UPDATE/INSERT/DELETE or any arbitrary SQL.
CREATE FUNCTION ai_platform.lock_owner_review_active_target()
RETURNS SETOF ai_platform.owner_review_active_target
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT * FROM ai_platform.owner_review_active_target WHERE singleton FOR SHARE
$$;
REVOKE ALL ON FUNCTION ai_platform.lock_owner_review_active_target() FROM PUBLIC;

CREATE FUNCTION ai_platform.lock_owner_review_owner(p_owner_id integer)
RETURNS TABLE (
  id integer,
  email text,
  role text,
  account_type text,
  status text,
  must_change_password boolean
)
LANGUAGE sql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp AS $owner_lock$
  SELECT u.id, u.email, u.role, u.account_type, u.status, u.must_change_password
  FROM ai_platform.internal_users AS u
  WHERE u.id = p_owner_id
    AND u.role = 'owner'
    AND u.account_type = 'internal'
    AND u.status = 'active'
    AND u.must_change_password IS FALSE
  FOR UPDATE OF u
$owner_lock$;
REVOKE ALL ON FUNCTION ai_platform.lock_owner_review_owner(integer) FROM PUBLIC;

CREATE TABLE ai_platform.owner_review_otp_challenges (
  id uuid PRIMARY KEY,
  owner_user_id integer NOT NULL REFERENCES ai_platform.internal_users(id),
  owner_email_fingerprint text NOT NULL CHECK (owner_email_fingerprint ~ '^[a-f0-9]{64}$'),
  session_fingerprint text NOT NULL CHECK (session_fingerprint ~ '^[a-f0-9]{64}$'),
  project text NOT NULL CHECK (project = 'CST-DEV'),
  environment text NOT NULL CHECK (environment = 'development'),
  target_revision uuid NOT NULL,
  review_id text NOT NULL CHECK (char_length(review_id) BETWEEN 1 AND 160),
  source_sha text NOT NULL CHECK (source_sha ~ '^[a-f0-9]{40}$'),
  manifest_sha256 text NOT NULL CHECK (manifest_sha256 ~ '^[a-f0-9]{64}$'),
  reviewer_report_sha256 text NOT NULL CHECK (reviewer_report_sha256 ~ '^[a-f0-9]{64}$'),
  reviewer_run_ref text NOT NULL CHECK (char_length(reviewer_run_ref) BETWEEN 1 AND 200),
  reviewer_verdict text NOT NULL CHECK (reviewer_verdict IN ('PASS_SOURCE_ONLY','REVISE','REJECTED','REVIEW_INCOMPLETE')),
  decision text NOT NULL CHECK (decision IN ('APPROVED_DESIGN_ONLY','REVISE','REJECTED')),
  purpose text NOT NULL DEFAULT 'DESIGN_ONLY' CHECK (purpose = 'DESIGN_ONLY'),
  otp_hmac text NOT NULL CHECK (otp_hmac ~ '^[a-f0-9]{64}$'),
  nonce_hash text NOT NULL UNIQUE CHECK (nonce_hash ~ '^[a-f0-9]{64}$'),
  attempts smallint NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 5),
  failed_attempts_at timestamptz[] NOT NULL DEFAULT '{}'::timestamptz[] CHECK (cardinality(failed_attempts_at) = attempts),
  expires_at timestamptz NOT NULL,
  transport_accepted_at timestamptz,
  consumed_at timestamptz,
  invalidated_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK (decision <> 'APPROVED_DESIGN_ONLY' OR reviewer_verdict = 'PASS_SOURCE_ONLY'),
  CHECK (transport_accepted_at IS NULL OR (transport_accepted_at >= created_at AND transport_accepted_at < expires_at)),
  CHECK (consumed_at IS NULL OR (
    transport_accepted_at IS NOT NULL AND consumed_at >= transport_accepted_at
    AND consumed_at < expires_at AND attempts < 5
    AND invalidated_at IS NULL AND otp_hmac = repeat('0', 64)
  )),
  CHECK (invalidated_at IS NULL OR otp_hmac = repeat('0', 64)),
  CHECK (attempts < 5 OR invalidated_at IS NOT NULL)
);

CREATE INDEX owner_review_otp_challenges_owner_review_idx
  ON ai_platform.owner_review_otp_challenges(owner_user_id, review_id, created_at DESC);
CREATE INDEX owner_review_otp_challenges_expiry_idx
  ON ai_platform.owner_review_otp_challenges(expires_at)
  WHERE consumed_at IS NULL AND invalidated_at IS NULL;
CREATE UNIQUE INDEX owner_review_otp_challenges_active_key_uq
  ON ai_platform.owner_review_otp_challenges(owner_user_id, review_id, source_sha)
  WHERE consumed_at IS NULL AND invalidated_at IS NULL;

CREATE TABLE ai_platform.owner_review_decision_receipts (
  id uuid PRIMARY KEY,
  challenge_id uuid NOT NULL UNIQUE REFERENCES ai_platform.owner_review_otp_challenges(id),
  owner_user_id integer NOT NULL REFERENCES ai_platform.internal_users(id),
  decision text NOT NULL CHECK (decision IN ('APPROVED_DESIGN_ONLY','REVISE','REJECTED')),
  purpose text NOT NULL CHECK (purpose = 'DESIGN_ONLY'),
  source_sha text NOT NULL CHECK (source_sha ~ '^[a-f0-9]{40}$'),
  manifest_sha256 text NOT NULL CHECK (manifest_sha256 ~ '^[a-f0-9]{64}$'),
  reviewer_report_sha256 text NOT NULL CHECK (reviewer_report_sha256 ~ '^[a-f0-9]{64}$'),
  payload_canonical text NOT NULL,
  payload_sha256 text NOT NULL CHECK (payload_sha256 ~ '^[a-f0-9]{64}$'),
  issued_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE UNIQUE INDEX owner_review_decision_receipts_revision_uq
  ON ai_platform.owner_review_decision_receipts(source_sha, manifest_sha256, reviewer_report_sha256);

CREATE FUNCTION ai_platform.reject_owner_review_receipt_mutation()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  RAISE EXCEPTION 'owner review decision receipts are append-only';
END;
$$;

DROP TRIGGER IF EXISTS owner_review_receipt_no_update_delete ON ai_platform.owner_review_decision_receipts;
CREATE TRIGGER owner_review_receipt_no_update_delete
  BEFORE UPDATE OR DELETE ON ai_platform.owner_review_decision_receipts
  FOR EACH ROW EXECUTE FUNCTION ai_platform.reject_owner_review_receipt_mutation();

DROP TRIGGER IF EXISTS owner_review_receipt_no_truncate ON ai_platform.owner_review_decision_receipts;
CREATE TRIGGER owner_review_receipt_no_truncate
  BEFORE TRUNCATE ON ai_platform.owner_review_decision_receipts
  FOR EACH STATEMENT EXECUTE FUNCTION ai_platform.reject_owner_review_receipt_mutation();

-- Both sides of consumption must exist in the same committed transaction.
-- Service-role inserts cannot bypass the receipt/challenge tuple binding.
CREATE FUNCTION ai_platform.check_owner_review_receipt_binding()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  c ai_platform.owner_review_otp_challenges%ROWTYPE;
  expected jsonb;
  expected_canonical text;
BEGIN
  SELECT * INTO c FROM ai_platform.owner_review_otp_challenges
    WHERE id = NEW.challenge_id;
  IF NOT FOUND OR c.consumed_at IS NULL OR c.transport_accepted_at IS NULL
    OR c.invalidated_at IS NOT NULL
    OR ROW(c.owner_user_id, c.decision, c.purpose, c.source_sha, c.manifest_sha256, c.reviewer_report_sha256)
       IS DISTINCT FROM ROW(NEW.owner_user_id, NEW.decision, NEW.purpose, NEW.source_sha, NEW.manifest_sha256, NEW.reviewer_report_sha256)
  THEN
    RAISE EXCEPTION 'owner review receipt challenge binding mismatch';
  END IF;
  -- Build the only allowed payload from typed immutable row values, then
  -- serialize scalar fields in ASCII key order, without whitespace. Comparing
  -- exact text (not a jsonb projection) rejects duplicate keys, extra keys,
  -- noncanonical numbers/escapes/formatting, and mismatched digest bytes.
  IF NEW.issued_at <> date_trunc('milliseconds', NEW.issued_at)
     OR NEW.issued_at < date_trunc('milliseconds', c.transport_accepted_at)
     OR NEW.issued_at > c.consumed_at OR NEW.issued_at >= c.expires_at THEN
    RAISE EXCEPTION 'owner review receipt timestamp binding mismatch';
  END IF;
  expected := jsonb_build_object(
    'authMethod', 'email_otp_step_up',
    'challengeId', c.id::text,
    'decision', c.decision,
    'environment', c.environment,
    'issuedAt', to_char(NEW.issued_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'manifestSha256', c.manifest_sha256,
    'nonceHash', c.nonce_hash,
    'ownerEmailFingerprint', c.owner_email_fingerprint,
    'ownerUserId', c.owner_user_id,
    'project', c.project,
    'purpose', c.purpose,
    'receiptId', NEW.id::text,
    'reviewId', c.review_id,
    'reviewerReportSha256', c.reviewer_report_sha256,
    'reviewerRunRef', c.reviewer_run_ref,
    'reviewerVerdict', c.reviewer_verdict,
    'schemaVersion', 1,
    'sessionFingerprint', c.session_fingerprint,
    'sourceSha', c.source_sha,
    'targetRevision', c.target_revision::text,
    'verifier', 'owner-review-receipt-v1'
  );
  SELECT '{' || string_agg(to_json(key)::text || ':' || value::text, ',' ORDER BY key COLLATE "C") || '}'
    INTO expected_canonical FROM jsonb_each(expected);
  IF NEW.payload_canonical IS DISTINCT FROM expected_canonical
    OR NEW.payload_sha256 IS DISTINCT FROM encode(sha256(convert_to(expected_canonical, 'UTF8')), 'hex')
  THEN
    RAISE EXCEPTION 'owner review receipt canonical payload binding mismatch';
  END IF;
  RETURN NULL;
END;
$$;

CREATE FUNCTION ai_platform.check_owner_review_consumption_binding()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NEW.consumed_at IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM ai_platform.owner_review_decision_receipts WHERE challenge_id = NEW.id
  ) THEN
    RAISE EXCEPTION 'owner review consumption requires committed receipt';
  END IF;
  RETURN NULL;
END;
$$;

CREATE FUNCTION ai_platform.guard_owner_review_challenge_transition()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  active ai_platform.owner_review_active_target%ROWTYPE;
  eligibility_required boolean := false;
  transition_now timestamptz;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.transport_accepted_at IS NOT NULL OR NEW.consumed_at IS NOT NULL
      OR NEW.invalidated_at IS NOT NULL OR NEW.attempts <> 0
      OR NEW.expires_at <= clock_timestamp()
      OR NEW.expires_at > clock_timestamp() + interval '5 minutes' THEN
      RAISE EXCEPTION 'owner review challenge must start pending with bounded expiry';
    END IF;
    NEW.created_at := clock_timestamp();
    eligibility_required := true;
  ELSE
    IF OLD.consumed_at IS NOT NULL OR OLD.invalidated_at IS NOT NULL THEN
      RAISE EXCEPTION 'owner review terminal challenge is immutable';
    END IF;
    IF NEW.target_revision IS DISTINCT FROM OLD.target_revision THEN
      RAISE EXCEPTION 'owner review target binding is immutable';
    END IF;
    IF OLD.transport_accepted_at IS NOT NULL
       AND NEW.transport_accepted_at IS DISTINCT FROM OLD.transport_accepted_at THEN
      RAISE EXCEPTION 'owner review transport acceptance is immutable';
    END IF;
    IF NEW.attempts < OLD.attempts THEN
      RAISE EXCEPTION 'owner review challenge attempts cannot decrease';
    END IF;
    IF NEW.attempts >= 5 AND NEW.invalidated_at IS NULL THEN
      RAISE EXCEPTION 'owner review exhausted challenge must be invalidated';
    END IF;
    IF cardinality(NEW.failed_attempts_at) <> NEW.attempts
       OR (NEW.attempts = OLD.attempts AND NEW.failed_attempts_at IS DISTINCT FROM OLD.failed_attempts_at)
       OR NEW.attempts > OLD.attempts + 1
       OR (NEW.attempts = OLD.attempts + 1 AND (
         NEW.failed_attempts_at[1:cardinality(OLD.failed_attempts_at)] IS DISTINCT FROM OLD.failed_attempts_at
         OR NEW.failed_attempts_at[cardinality(NEW.failed_attempts_at)] < clock_timestamp() - interval '2 seconds'
         OR NEW.failed_attempts_at[cardinality(NEW.failed_attempts_at)] > clock_timestamp()
       )) THEN
      RAISE EXCEPTION 'owner review failed-attempt timestamps must append one database-time event';
    END IF;
    IF (OLD.transport_accepted_at IS NULL AND NEW.transport_accepted_at IS NOT NULL)
       OR NEW.consumed_at IS NOT NULL THEN
      eligibility_required := true;
      transition_now := clock_timestamp();
      IF OLD.attempts >= 5 OR NEW.attempts >= 5 OR NEW.invalidated_at IS NOT NULL
        OR transition_now >= OLD.expires_at OR transition_now >= NEW.expires_at
        OR NEW.transport_accepted_at IS NULL
        OR NEW.transport_accepted_at >= NEW.expires_at
        OR NEW.transport_accepted_at > transition_now
        OR (NEW.consumed_at IS NOT NULL AND
          (OLD.transport_accepted_at IS NULL OR NEW.consumed_at >= NEW.expires_at
           OR NEW.consumed_at > transition_now)) THEN
        RAISE EXCEPTION 'owner review challenge transition not eligible';
      END IF;
    END IF;
  END IF;
  IF eligibility_required THEN
    -- Independently enforce the shared target even for service-role SQL
    -- writes. The lock is retained through receipt commit.
    SELECT * INTO active FROM ai_platform.lock_owner_review_active_target();
    IF NOT FOUND OR ROW(NEW.target_revision, NEW.review_id, NEW.source_sha,
      NEW.manifest_sha256, NEW.reviewer_report_sha256, NEW.reviewer_run_ref, NEW.reviewer_verdict)
      IS DISTINCT FROM ROW(active.revision, active.review_id, active.source_sha,
      active.manifest_sha256, active.reviewer_report_sha256, active.reviewer_run_ref, active.reviewer_verdict) THEN
      RAISE EXCEPTION 'owner review active target mismatch';
    END IF;
    -- Check actual clock again after any target-lock wait.
    IF clock_timestamp() >= NEW.expires_at THEN
      RAISE EXCEPTION 'owner review challenge transition not eligible';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS owner_review_receipt_binding ON ai_platform.owner_review_decision_receipts;
CREATE CONSTRAINT TRIGGER owner_review_receipt_binding
  AFTER INSERT ON ai_platform.owner_review_decision_receipts
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  EXECUTE FUNCTION ai_platform.check_owner_review_receipt_binding();
DROP TRIGGER IF EXISTS owner_review_consumption_binding ON ai_platform.owner_review_otp_challenges;
CREATE CONSTRAINT TRIGGER owner_review_consumption_binding
  AFTER INSERT OR UPDATE ON ai_platform.owner_review_otp_challenges
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  EXECUTE FUNCTION ai_platform.check_owner_review_consumption_binding();
DROP TRIGGER IF EXISTS owner_review_challenge_transition ON ai_platform.owner_review_otp_challenges;
CREATE TRIGGER owner_review_challenge_transition
  BEFORE INSERT OR UPDATE ON ai_platform.owner_review_otp_challenges
  FOR EACH ROW EXECUTE FUNCTION ai_platform.guard_owner_review_challenge_transition();

ALTER TABLE ai_platform.owner_review_otp_challenges ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_platform.owner_review_decision_receipts ENABLE ROW LEVEL SECURITY;
-- Trigger functions are invoked by their attached triggers; application roles
-- do not need direct EXECUTE. Only the fixed target and Owner row-lock
-- readers are callable, and both are granted explicitly to service_role below.
REVOKE ALL ON FUNCTION ai_platform.rotate_owner_review_target_revision() FROM PUBLIC;
REVOKE ALL ON FUNCTION ai_platform.lock_owner_review_active_target() FROM PUBLIC;
REVOKE ALL ON FUNCTION ai_platform.lock_owner_review_owner(integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION ai_platform.reject_owner_review_receipt_mutation() FROM PUBLIC;
REVOKE ALL ON FUNCTION ai_platform.check_owner_review_receipt_binding() FROM PUBLIC;
REVOKE ALL ON FUNCTION ai_platform.check_owner_review_consumption_binding() FROM PUBLIC;
REVOKE ALL ON FUNCTION ai_platform.guard_owner_review_challenge_transition() FROM PUBLIC;

-- ai_platform is a shared schema. Changing its ACL could silently grant or
-- remove access to unrelated objects. Require the runtime's existing USAGE
-- instead; authorize any missing schema privilege separately. Object-level
-- grants and the checks below protect only this feature's own objects.
DO $schema_prerequisite$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_roles
    WHERE rolname = 'service_role'
      AND has_schema_privilege(oid, 'ai_platform', 'USAGE')
  ) THEN
    RAISE EXCEPTION 'owner review runtime requires existing ai_platform schema usage';
  END IF;
END
$schema_prerequisite$;

-- Remove broad default grants before applying an explicit allowlist. RLS
-- cannot protect TRUNCATE or a BYPASSRLS role; privilege revocation is required.
REVOKE ALL ON ai_platform.owner_review_otp_challenges FROM PUBLIC;
REVOKE ALL ON ai_platform.owner_review_decision_receipts FROM PUBLIC;

DO $grants$
DECLARE
  actor record;
  reachable record;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    EXECUTE 'REVOKE ALL ON ai_platform.owner_review_active_target, ai_platform.owner_review_otp_challenges, ai_platform.owner_review_decision_receipts FROM service_role';
    EXECUTE 'REVOKE ALL ON FUNCTION ai_platform.rotate_owner_review_target_revision() FROM service_role';
    EXECUTE 'REVOKE ALL ON FUNCTION ai_platform.lock_owner_review_active_target() FROM service_role';
    EXECUTE 'REVOKE ALL ON FUNCTION ai_platform.lock_owner_review_owner(integer) FROM service_role';
    EXECUTE 'REVOKE ALL ON FUNCTION ai_platform.reject_owner_review_receipt_mutation() FROM service_role';
    EXECUTE 'REVOKE ALL ON FUNCTION ai_platform.check_owner_review_receipt_binding() FROM service_role';
    EXECUTE 'REVOKE ALL ON FUNCTION ai_platform.check_owner_review_consumption_binding() FROM service_role';
    EXECUTE 'REVOKE ALL ON FUNCTION ai_platform.guard_owner_review_challenge_transition() FROM service_role';
    EXECUTE 'GRANT EXECUTE ON FUNCTION ai_platform.lock_owner_review_active_target() TO service_role';
    EXECUTE 'GRANT EXECUTE ON FUNCTION ai_platform.lock_owner_review_owner(integer) TO service_role';
    EXECUTE 'GRANT SELECT, INSERT ON ai_platform.owner_review_otp_challenges TO service_role';
    EXECUTE 'GRANT UPDATE (attempts, failed_attempts_at, invalidated_at, consumed_at, otp_hmac, transport_accepted_at) ON ai_platform.owner_review_otp_challenges TO service_role';
    EXECUTE 'GRANT SELECT, INSERT ON ai_platform.owner_review_decision_receipts TO service_role';
    EXECUTE 'DROP POLICY IF EXISTS owner_review_challenge_service_role ON ai_platform.owner_review_otp_challenges';
    EXECUTE 'DROP POLICY IF EXISTS owner_review_challenge_select_service_role ON ai_platform.owner_review_otp_challenges';
    EXECUTE 'CREATE POLICY owner_review_challenge_select_service_role ON ai_platform.owner_review_otp_challenges FOR SELECT TO service_role USING (true)';
    EXECUTE 'DROP POLICY IF EXISTS owner_review_challenge_insert_service_role ON ai_platform.owner_review_otp_challenges';
    EXECUTE 'CREATE POLICY owner_review_challenge_insert_service_role ON ai_platform.owner_review_otp_challenges FOR INSERT TO service_role WITH CHECK (true)';
    EXECUTE 'DROP POLICY IF EXISTS owner_review_challenge_update_service_role ON ai_platform.owner_review_otp_challenges';
    EXECUTE 'CREATE POLICY owner_review_challenge_update_service_role ON ai_platform.owner_review_otp_challenges FOR UPDATE TO service_role USING (true) WITH CHECK (true)';
    EXECUTE 'DROP POLICY IF EXISTS owner_review_receipt_service_role ON ai_platform.owner_review_decision_receipts';
    EXECUTE 'CREATE POLICY owner_review_receipt_service_role ON ai_platform.owner_review_decision_receipts FOR SELECT TO service_role USING (true)';
    EXECUTE 'DROP POLICY IF EXISTS owner_review_receipt_insert_service_role ON ai_platform.owner_review_decision_receipts';
    EXECUTE 'CREATE POLICY owner_review_receipt_insert_service_role ON ai_platform.owner_review_decision_receipts FOR INSERT TO service_role WITH CHECK (true)';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    EXECUTE 'REVOKE ALL ON ai_platform.owner_review_active_target, ai_platform.owner_review_otp_challenges, ai_platform.owner_review_decision_receipts FROM anon';
    EXECUTE 'REVOKE ALL ON FUNCTION ai_platform.rotate_owner_review_target_revision() FROM anon';
    EXECUTE 'REVOKE ALL ON FUNCTION ai_platform.lock_owner_review_active_target() FROM anon';
    EXECUTE 'REVOKE ALL ON FUNCTION ai_platform.lock_owner_review_owner(integer) FROM anon';
    EXECUTE 'REVOKE ALL ON FUNCTION ai_platform.reject_owner_review_receipt_mutation() FROM anon';
    EXECUTE 'REVOKE ALL ON FUNCTION ai_platform.check_owner_review_receipt_binding() FROM anon';
    EXECUTE 'REVOKE ALL ON FUNCTION ai_platform.check_owner_review_consumption_binding() FROM anon';
    EXECUTE 'REVOKE ALL ON FUNCTION ai_platform.guard_owner_review_challenge_transition() FROM anon';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    EXECUTE 'REVOKE ALL ON ai_platform.owner_review_active_target, ai_platform.owner_review_otp_challenges, ai_platform.owner_review_decision_receipts FROM authenticated';
    EXECUTE 'REVOKE ALL ON FUNCTION ai_platform.rotate_owner_review_target_revision() FROM authenticated';
    EXECUTE 'REVOKE ALL ON FUNCTION ai_platform.lock_owner_review_active_target() FROM authenticated';
    EXECUTE 'REVOKE ALL ON FUNCTION ai_platform.lock_owner_review_owner(integer) FROM authenticated';
    EXECUTE 'REVOKE ALL ON FUNCTION ai_platform.reject_owner_review_receipt_mutation() FROM authenticated';
    EXECUTE 'REVOKE ALL ON FUNCTION ai_platform.check_owner_review_receipt_binding() FROM authenticated';
    EXECUTE 'REVOKE ALL ON FUNCTION ai_platform.check_owner_review_consumption_binding() FROM authenticated';
    EXECUTE 'REVOKE ALL ON FUNCTION ai_platform.guard_owner_review_challenge_transition() FROM authenticated';
  END IF;
  -- Evaluate immediate effective privileges (including INHERIT membership)
  -- plus every role reachable via SET ROLE. PostgreSQL 17 distinguishes
  -- INHERIT and SET membership options; a direct ACL check alone misses the
  -- latter. Also reject role administration authority: even ADMIN-only
  -- membership (INHERIT FALSE, SET FALSE) can be used to grant access.
  -- Do not modify role memberships: abort the migration instead.
  FOR actor IN
    SELECT oid, rolname FROM pg_roles
    WHERE rolname IN ('service_role','anon','authenticated')
  LOOP
    FOR reachable IN
      SELECT oid, rolname, rolcreaterole, rolsuper FROM pg_roles
      WHERE oid = actor.oid OR pg_has_role(actor.oid, oid, 'SET')
    LOOP
      -- Least-privilege runtime and browser roles must not administer roles
      -- or delegate privileges, even when their present object ACLs are safe.
      -- Reject any ADMIN membership held by the actor or an assumable role.
      IF reachable.rolsuper OR reachable.rolcreaterole OR EXISTS (
        SELECT 1 FROM pg_auth_members m
        WHERE m.admin_option AND (m.member = reachable.oid
          OR pg_has_role(reachable.oid, m.member, 'USAGE'))
      ) THEN
        RAISE EXCEPTION 'owner review role has unexpected role administration authority (actor %, reachable %)', actor.rolname, reachable.rolname;
      END IF;
      -- Object ACL checks alone cannot protect against owners dropping the
      -- containing schema/database or a runtime disabling integrity triggers.
      IF EXISTS (
        SELECT 1 FROM pg_namespace n WHERE n.nspname = 'ai_platform'
          AND pg_has_role(reachable.oid, n.nspowner, 'USAGE')
      ) OR EXISTS (
        SELECT 1 FROM pg_database d WHERE d.datname = current_database()
          AND pg_has_role(reachable.oid, d.datdba, 'USAGE')
      ) THEN
        RAISE EXCEPTION 'owner review role has unexpected container ownership (actor %, reachable %)', actor.rolname, reachable.rolname;
      END IF;
      -- Audit the owners of the newly created protected objects too.
      -- ACL revocation does not revoke an owner's DDL power.
      IF EXISTS (
        SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'ai_platform' AND c.relname IN (
          'owner_review_active_target','owner_review_otp_challenges','owner_review_decision_receipts')
          AND pg_has_role(reachable.oid, c.relowner, 'USAGE')
      ) OR EXISTS (
        SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'ai_platform' AND p.proname IN (
          'rotate_owner_review_target_revision','lock_owner_review_active_target','lock_owner_review_owner',
          'reject_owner_review_receipt_mutation','check_owner_review_receipt_binding',
          'check_owner_review_consumption_binding','guard_owner_review_challenge_transition')
          AND pg_has_role(reachable.oid, p.proowner, 'USAGE')
      ) THEN
        RAISE EXCEPTION 'owner review role has unexpected protected object ownership (actor %, reachable %)', actor.rolname, reachable.rolname;
      END IF;
      IF has_parameter_privilege(reachable.oid, 'session_replication_role', 'SET')
        OR has_parameter_privilege(reachable.oid, 'session_replication_role', 'ALTER SYSTEM')
      THEN
        RAISE EXCEPTION 'owner review role has unexpected trigger suppression authority (actor %, reachable %)', actor.rolname, reachable.rolname;
      END IF;
      IF actor.rolname = 'service_role' THEN
        IF EXISTS (
          SELECT 1 FROM (VALUES
            ('ai_platform.owner_review_active_target', 'SELECT'),
            ('ai_platform.owner_review_active_target', 'INSERT'),
            ('ai_platform.owner_review_active_target', 'UPDATE'),
            ('ai_platform.owner_review_active_target', 'DELETE'),
            ('ai_platform.owner_review_active_target', 'TRUNCATE'),
            ('ai_platform.owner_review_active_target', 'REFERENCES'),
            ('ai_platform.owner_review_active_target', 'TRIGGER'),
            ('ai_platform.owner_review_active_target', 'MAINTAIN'),
            ('ai_platform.owner_review_otp_challenges', 'UPDATE'),
            ('ai_platform.owner_review_otp_challenges', 'DELETE'),
            ('ai_platform.owner_review_otp_challenges', 'TRUNCATE'),
            ('ai_platform.owner_review_otp_challenges', 'REFERENCES'),
            ('ai_platform.owner_review_otp_challenges', 'TRIGGER'),
            ('ai_platform.owner_review_otp_challenges', 'MAINTAIN'),
            ('ai_platform.owner_review_decision_receipts', 'UPDATE'),
            ('ai_platform.owner_review_decision_receipts', 'DELETE'),
            ('ai_platform.owner_review_decision_receipts', 'TRUNCATE'),
            ('ai_platform.owner_review_decision_receipts', 'REFERENCES'),
            ('ai_platform.owner_review_decision_receipts', 'TRIGGER'),
            ('ai_platform.owner_review_decision_receipts', 'MAINTAIN')
          ) AS denied(table_name, privilege_name)
          WHERE has_table_privilege(reachable.oid, table_name, privilege_name)
        ) OR EXISTS (
          SELECT 1 FROM pg_attribute
          WHERE attrelid = 'ai_platform.owner_review_otp_challenges'::regclass
            AND attnum > 0 AND NOT attisdropped
            AND attname NOT IN ('attempts','failed_attempts_at','invalidated_at','consumed_at','otp_hmac','transport_accepted_at')
            AND has_column_privilege(reachable.oid, attrelid, attnum, 'UPDATE')
        ) OR EXISTS (
          SELECT 1 FROM (VALUES
            ('ai_platform.owner_review_active_target','SELECT'),
            ('ai_platform.owner_review_active_target','INSERT'),
            ('ai_platform.owner_review_active_target','UPDATE'),
            ('ai_platform.owner_review_active_target','REFERENCES'),
            ('ai_platform.owner_review_otp_challenges','REFERENCES'),
            ('ai_platform.owner_review_decision_receipts','UPDATE'),
            ('ai_platform.owner_review_decision_receipts','REFERENCES')
          ) AS denied(table_name, privilege_name)
          WHERE has_any_column_privilege(reachable.oid, table_name, privilege_name)
        ) OR EXISTS (
          SELECT 1 FROM (VALUES ('ai_platform.owner_review_otp_challenges'),
            ('ai_platform.owner_review_decision_receipts')) t(name)
          CROSS JOIN (VALUES ('SELECT WITH GRANT OPTION'),('INSERT WITH GRANT OPTION'),
            ('UPDATE WITH GRANT OPTION')) p(priv)
          WHERE has_table_privilege(reachable.oid,t.name,p.priv)
            OR has_any_column_privilege(reachable.oid,t.name,p.priv)
        ) OR has_function_privilege(reachable.oid,
          'ai_platform.lock_owner_review_active_target()', 'EXECUTE WITH GRANT OPTION')

        THEN
          RAISE EXCEPTION 'owner review runtime role has unexpected effective privileges (actor %, reachable %)', actor.rolname, reachable.rolname;
        END IF;
      ELSE
        -- Browser-facing roles must not inherit or assume the runtime role,
        -- its RLS policies, any table/column privileges, or the target lock.
        IF EXISTS (
          SELECT 1 FROM (VALUES ('ai_platform.owner_review_active_target'),
            ('ai_platform.owner_review_otp_challenges'),
            ('ai_platform.owner_review_decision_receipts')) t(name)
          CROSS JOIN (VALUES ('SELECT'),('INSERT'),('UPDATE'),('DELETE'),
            ('TRUNCATE'),('REFERENCES'),('TRIGGER'),('MAINTAIN')) p(priv)
          WHERE has_table_privilege(reachable.oid, t.name, p.priv)
        ) OR EXISTS (
          SELECT 1 FROM (VALUES ('ai_platform.owner_review_active_target'),
            ('ai_platform.owner_review_otp_challenges'),
            ('ai_platform.owner_review_decision_receipts')) t(name)
          CROSS JOIN (VALUES ('SELECT'),('INSERT'),('UPDATE'),('REFERENCES')) p(priv)
          WHERE has_any_column_privilege(reachable.oid, t.name, p.priv)
        ) OR has_function_privilege(reachable.oid,'ai_platform.lock_owner_review_active_target()','EXECUTE')
          OR has_function_privilege(reachable.oid,'ai_platform.lock_owner_review_owner(integer)','EXECUTE')
        THEN
          RAISE EXCEPTION 'owner review untrusted role has unexpected effective privileges (actor %, reachable %)', actor.rolname, reachable.rolname;
        END IF;
      END IF;
    END LOOP;
  END LOOP;
  -- Fail closed on every direct protected table/column ACL grantee, not only
  -- named runtime/browser roles. RLS does not protect against TRUNCATE.
  IF EXISTS (
    SELECT 1
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    CROSS JOIN LATERAL aclexplode(COALESCE(c.relacl, acldefault('r', c.relowner))) acl
    WHERE n.nspname = 'ai_platform'
      AND c.relname IN ('owner_review_active_target','owner_review_otp_challenges','owner_review_decision_receipts')
      AND acl.grantee <> c.relowner
      AND NOT (
        acl.grantee <> 0
        AND EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role' AND oid = acl.grantee)
        AND NOT acl.is_grantable
        AND c.relname IN ('owner_review_otp_challenges','owner_review_decision_receipts')
        AND acl.privilege_type IN ('SELECT','INSERT')
      )
  ) THEN
    RAISE EXCEPTION 'owner review protected table has unexpected ACL grantee or privilege';
  END IF;
  -- Fail closed on every direct function ACL grantee, including default grants.
  -- Only service_role may execute the fixed target reader; trigger functions
  -- are not directly callable by application roles.
  IF EXISTS (
    SELECT 1
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    CROSS JOIN LATERAL aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) acl
    WHERE n.nspname = 'ai_platform'
      AND p.proname IN (
        'rotate_owner_review_target_revision','lock_owner_review_active_target','lock_owner_review_owner',
        'reject_owner_review_receipt_mutation','check_owner_review_receipt_binding',
        'check_owner_review_consumption_binding','guard_owner_review_challenge_transition'
      )
      AND acl.grantee <> p.proowner
      AND NOT (
        acl.grantee <> 0
        AND EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role' AND oid = acl.grantee)
        AND NOT acl.is_grantable
        AND p.proname IN ('lock_owner_review_active_target','lock_owner_review_owner')
        AND acl.privilege_type = 'EXECUTE'
      )
  ) THEN
    RAISE EXCEPTION 'owner review protected function has unexpected ACL grantee or privilege';
  END IF;
  IF EXISTS (
    SELECT 1
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_attribute a ON a.attrelid = c.oid
    CROSS JOIN LATERAL aclexplode(a.attacl) acl
    WHERE n.nspname = 'ai_platform'
      AND c.relname IN ('owner_review_active_target','owner_review_otp_challenges','owner_review_decision_receipts')
      AND a.attnum > 0 AND NOT a.attisdropped
      AND a.attacl IS NOT NULL
      AND acl.grantee <> c.relowner
      AND NOT (
        acl.grantee <> 0
        AND EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role' AND oid = acl.grantee)
        AND NOT acl.is_grantable
        AND c.relname = 'owner_review_otp_challenges'
        AND acl.privilege_type = 'UPDATE'
        AND a.attname IN ('attempts','failed_attempts_at','invalidated_at','consumed_at','otp_hmac','transport_accepted_at')
      )
  ) THEN
    RAISE EXCEPTION 'owner review protected column has unexpected ACL grantee or privilege';
  END IF;
END
$grants$;

COMMIT;
