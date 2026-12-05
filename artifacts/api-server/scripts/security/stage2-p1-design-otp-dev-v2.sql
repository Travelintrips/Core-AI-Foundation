-- Issue #1947 / CST-DEV ONLY. Staged proposal; DO NOT run on live project before review.
-- Run only using explicitly selected Supabase project xssrfshdrtdfupgqwfdw.
-- Purpose: authenticated decision receipt and irreversible OTP state machine.
BEGIN;
-- Exclusive lock prevents preflight/DDL race with concurrent OTP writers.
LOCK TABLE ai_platform.engineering_stage2_design_challenges,
  ai_platform.engineering_stage2_design_decisions IN ACCESS EXCLUSIVE MODE;
DO $identity$
BEGIN
  IF current_database() <> 'postgres'
     OR to_regclass('ai_platform.engineering_stage2_design_challenges') IS NULL
     OR to_regclass('ai_platform.engineering_stage2_design_decisions') IS NULL
     OR NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='engineering_stage2_design_dev_login')
     OR to_regclass('supabase_migrations.schema_migrations') IS NULL
     OR (SELECT count(*) FROM supabase_migrations.schema_migrations
          WHERE (version='20261203052624' AND name='gpt02_relock_executor_inactive_stage_dev')
             OR (version='20261201173308' AND name='dev_b00103_exact_one_command_rls_20261201')) <> 2
  THEN
    RAISE EXCEPTION 'CST_DEV_STAGE2_P1_DESIGN_V2_WRONG_TARGET';
  END IF;
  IF (SELECT count(*) FROM ai_platform.engineering_stage2_design_decisions)<>0 OR
     (SELECT count(*) FROM ai_platform.engineering_stage2_design_challenges)<>0
  THEN
    -- Existing challenges are not silently grandfathered as trusted.
    RAISE EXCEPTION 'CST_DEV_STAGE2_P1_DESIGN_V2_EXISTING_ROWS_REQUIRE_RECONCILIATION';
  END IF;
  IF EXISTS (SELECT 1 FROM information_schema.columns
      WHERE table_schema='ai_platform'
        AND table_name='engineering_stage2_design_decisions'
        AND column_name='receipt_mac')
  THEN
    RAISE EXCEPTION 'CST_DEV_STAGE2_P1_DESIGN_V2_ALREADY_APPLIED';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_proc WHERE proname='engineering_stage2_design_transition_guard_v2')
  THEN
    RAISE EXCEPTION 'CST_DEV_STAGE2_P1_DESIGN_V2_UNEXPECTED_FUNCTION';
  END IF;
END $identity$;

ALTER TABLE ai_platform.engineering_stage2_design_decisions
  ADD COLUMN receipt_mac char(64) NOT NULL
    CHECK (receipt_mac ~ '^[a-f0-9]{64}$');

-- Function executes as invoker. No SECURITY DEFINER, grants, or owner elevation.
CREATE FUNCTION ai_platform.engineering_stage2_design_transition_guard_v2()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog
AS $body$
BEGIN
  -- Insertion cannot pre-seed consumed/sent/attempted challenges.
  IF TG_OP='INSERT' THEN
    IF NEW.status <> 'PENDING' OR NEW.attempts <> 0
       OR NEW.otp_sent_at IS NOT NULL OR NEW.consumed_at IS NOT NULL
       OR NEW.issued_at IS NULL OR NEW.expires_at <= NEW.issued_at
    THEN
      RAISE EXCEPTION 'OWNER_OTP_INITIAL_STATE_INVALID';
    END IF;
    RETURN NEW;
  END IF;
  -- All terminal states are permanent, including CONSUMED.
  IF OLD.status <> 'PENDING' THEN
    RAISE EXCEPTION 'OWNER_OTP_TERMINAL_STATE_IMMUTABLE';
  END IF;
  IF NEW.status NOT IN ('PENDING','REPLACED','INVALIDATED','CONSUMED') THEN
    RAISE EXCEPTION 'OWNER_OTP_BAD_TRANSITION';
  END IF;
  IF NEW.attempts < OLD.attempts
     OR NEW.attempts > OLD.attempts + 1
     OR NEW.attempts > 5 THEN
    RAISE EXCEPTION 'OWNER_OTP_ATTEMPT_COUNTER_NON_MONOTONIC';
  END IF;
  IF OLD.otp_sent_at IS NOT NULL
     AND NEW.otp_sent_at IS DISTINCT FROM OLD.otp_sent_at THEN
    RAISE EXCEPTION 'OWNER_OTP_SENT_TIMESTAMP_IMMUTABLE';
  END IF;
  IF NEW.otp_sent_at IS NOT NULL
     AND NEW.otp_sent_at < OLD.issued_at THEN
    RAISE EXCEPTION 'OWNER_OTP_SENT_TIMESTAMP_INVALID';
  END IF;
  IF NEW.status='CONSUMED' THEN
    IF OLD.otp_sent_at IS NULL OR OLD.attempts < 1
       OR NEW.consumed_at IS NULL
       OR NEW.consumed_at < OLD.issued_at THEN
      RAISE EXCEPTION 'OWNER_OTP_CONSUMPTION_INVALID';
    END IF;
  ELSIF NEW.consumed_at IS NOT NULL THEN
    RAISE EXCEPTION 'OWNER_OTP_CONSUMED_TIMESTAMP_INVALID';
  END IF;
  RETURN NEW;
END $body$;

CREATE TRIGGER engineering_stage2_design_transition_guard_v2
  BEFORE INSERT OR UPDATE ON ai_platform.engineering_stage2_design_challenges
  FOR EACH ROW
  EXECUTE FUNCTION ai_platform.engineering_stage2_design_transition_guard_v2();

-- No additional rights for OTP role: it can insert receipt data but cannot
-- compute the server-keyed receipt MAC. Reader MUST verify it before trusting.
REVOKE ALL ON FUNCTION ai_platform.engineering_stage2_design_transition_guard_v2()
  FROM PUBLIC, anon, authenticated, service_role;
COMMIT;
