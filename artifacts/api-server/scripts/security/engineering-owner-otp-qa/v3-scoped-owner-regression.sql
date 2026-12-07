-- CST-DEV #1947 disposable PostgreSQL 17 only. Never run on live CST-DEV.
\set ON_ERROR_STOP on
DO $pre$
DECLARE k text;
BEGIN
  IF (SELECT count(*) FROM pg_policies p
      WHERE p.schemaname='ai_platform' AND p.tablename='internal_users'
        AND p.policyname='engineering_owner_otp_owner_select_v3'
        AND p.cmd='SELECT'
        AND p.roles=ARRAY['engineering_owner_otp_dev_login']::name[])<>1
  THEN RAISE EXCEPTION 'V3_OWNER_RLS_POLICY_MISSING'; END IF;
  IF has_table_privilege('engineering_owner_otp_dev_login',
       'ai_platform.internal_users','SELECT')
     OR has_column_privilege('engineering_owner_otp_dev_login',
       'ai_platform.internal_users','password_hash','SELECT')
     OR has_table_privilege('engineering_owner_otp_dev_login',
       'ai_platform.internal_users','UPDATE')
  THEN RAISE EXCEPTION 'V3_OWNER_ROLE_TOO_PRIVILEGED'; END IF;
  FOREACH k IN ARRAY ARRAY[
    'id','email','role','account_type','status','must_change_password'
  ] LOOP
    IF NOT has_column_privilege('engineering_owner_otp_dev_login',
      'ai_platform.internal_users',k,'SELECT')
    THEN RAISE EXCEPTION 'V3_REQUIRED_COLUMN_MISSING: %',k; END IF;
  END LOOP;
END $pre$;

BEGIN;
SET LOCAL ROLE engineering_owner_otp_dev_login;
DO $scope$
DECLARE
  n integer;
  refused boolean;
BEGIN
  SELECT count(*) INTO n FROM ai_platform.internal_users;
  IF n<>1 THEN
    RAISE EXCEPTION 'V3_OWNER_RLS_LEAK_OR_BLOCK: %',n;
  END IF;

  SELECT count(*) INTO n FROM ai_platform.internal_users
    WHERE id=1 AND email='owner@example.test'
      AND role='owner' AND status='active'
      AND account_type='internal' AND must_change_password IS FALSE;
  IF n<>1 THEN RAISE EXCEPTION 'V3_OWNER_IDENTITY_NOT_VISIBLE'; END IF;

  SELECT count(*) INTO n FROM ai_platform.internal_users WHERE id=2;
  IF n<>0 THEN RAISE EXCEPTION 'V3_MANAGER_VISIBLE'; END IF;

  refused:=false;
  BEGIN
    EXECUTE 'SELECT password_hash FROM ai_platform.internal_users WHERE id=1';
  EXCEPTION WHEN insufficient_privilege THEN refused:=true;
  END;
  IF NOT refused THEN RAISE EXCEPTION 'V3_PASSWORD_HASH_EXPOSED'; END IF;

  refused:=false;
  BEGIN
    UPDATE ai_platform.internal_users SET status='suspended' WHERE id=1;
  EXCEPTION WHEN insufficient_privilege THEN refused:=true;
  END;
  IF NOT refused THEN RAISE EXCEPTION 'V3_OWNER_WRITE_GRANTED'; END IF;
END $scope$;
ROLLBACK;

SELECT 'CST_DEV_OWNER_OTP_V3_SCOPED_OWNER_RLS_PASS' AS result;
