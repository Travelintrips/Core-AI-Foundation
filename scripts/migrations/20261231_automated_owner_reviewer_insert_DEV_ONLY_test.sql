\set ON_ERROR_STOP on
-- Disposable PostgreSQL fixture, in a separate database with the exact QA name.
DO $$ BEGIN
 IF current_database() <> 'cst_owner_review_rls_2081_disposable_qa'
 THEN RAISE EXCEPTION 'DISPOSABLE_QA_REQUIRED'; END IF;
 IF to_regrole('aicore_dev_runtime') IS NULL THEN RAISE EXCEPTION 'QA_RUNTIME_ROLE_REQUIRED'; END IF;
END $$;
CREATE SCHEMA ai_platform;
CREATE TABLE ai_platform.ai_agent_service_tokens(
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), name text NOT NULL UNIQUE, token_hash text NOT NULL UNIQUE,
 scopes text[] NOT NULL, is_active boolean NOT NULL DEFAULT true, last_used_at timestamptz,
 expires_at timestamptz, metadata jsonb NOT NULL DEFAULT '{}', created_at timestamptz NOT NULL DEFAULT now(),
 updated_at timestamptz NOT NULL DEFAULT now());
ALTER TABLE ai_platform.ai_agent_service_tokens ENABLE ROW LEVEL SECURITY;
GRANT USAGE ON SCHEMA ai_platform TO aicore_dev_runtime;
GRANT SELECT,INSERT,UPDATE ON ai_platform.ai_agent_service_tokens TO aicore_dev_runtime;
CREATE POLICY ai_agent_service_tokens_dev_runtime_select ON ai_platform.ai_agent_service_tokens FOR SELECT TO aicore_dev_runtime USING(true);
CREATE POLICY ai_agent_service_tokens_dev_runtime_update ON ai_platform.ai_agent_service_tokens FOR UPDATE TO aicore_dev_runtime USING(true) WITH CHECK(true);
CREATE POLICY ai_agent_service_tokens_dev_dell_wake_insert ON ai_platform.ai_agent_service_tokens FOR INSERT TO aicore_dev_runtime
WITH CHECK(name='openclaw-dell-chatgpt-wake-dev' AND scopes <@ ARRAY['agent:presence','agent:work','model:chat']::text[]
 AND array_length(scopes,1) BETWEEN 1 AND 3 AND metadata->>'source'='workspace-admin');
-- The test helper is invoker-security; all checks run as the runtime role.
CREATE FUNCTION public.test_issue(n text,s text[],h text,e timestamptz,m jsonb,a boolean DEFAULT true,u timestamptz DEFAULT NULL)
RETURNS uuid LANGUAGE sql SECURITY INVOKER AS $$
 INSERT INTO ai_platform.ai_agent_service_tokens(name,scopes,token_hash,expires_at,metadata,is_active,last_used_at)
 VALUES(n,s,h,e,m,a,u) RETURNING id
$$;
CREATE FUNCTION public.assert_denied(n text,s text[],h text,e timestamptz,m jsonb,a boolean DEFAULT true,u timestamptz DEFAULT NULL)
RETURNS void LANGUAGE plpgsql SECURITY INVOKER AS $$
 BEGIN
 PERFORM public.test_issue(n,s,h,e,m,a,u);
 RAISE EXCEPTION 'EXPECTED_RLS_DENIAL';
 EXCEPTION WHEN insufficient_privilege THEN NULL;
 END
$$;
CREATE TEMP TABLE baseline AS SELECT policyname,cmd,roles,qual,with_check FROM pg_policies
 WHERE schemaname='ai_platform' AND tablename='ai_agent_service_tokens';
SET ROLE aicore_dev_runtime;
SELECT public.assert_denied('cst-owner-reviewer',ARRAY['agent:presence','agent:work'],repeat('a',64),now()+interval '29 days',
 '{"source":"workspace-admin","principal":"cst-owner-reviewer","purpose":"automated-owner-pr-review","policyVersion":"1"}');
RESET ROLE;
SET ai_core.dev_migration_authorized='true';
\ir 20261231_automated_owner_reviewer_insert_DEV_ONLY.sql
BEGIN;
SET LOCAL ROLE aicore_dev_runtime;
DO $$
DECLARE m jsonb:='{"source":"workspace-admin","principal":"cst-owner-reviewer","purpose":"automated-owner-pr-review","policyVersion":"1"}';
 s text[]:=ARRAY['agent:presence','agent:work']; e timestamptz:=now()+interval '29 days'; r uuid;
BEGIN
 PERFORM public.assert_denied('unrelated-reviewer',s,repeat('a',64),e,m);
 PERFORM public.assert_denied('cst-owner-reviewer',ARRAY['agent:presence','agent:work','model:chat'],repeat('a',64),e,m);
 PERFORM public.assert_denied('cst-owner-reviewer',ARRAY['agent:presence'],repeat('a',64),e,m);
 PERFORM public.assert_denied('cst-owner-reviewer',ARRAY['agent:work','agent:presence'],repeat('a',64),e,m);
 PERFORM public.assert_denied('cst-owner-reviewer',s,repeat('a',64),now()+interval '31 days',m);
 PERFORM public.assert_denied('cst-owner-reviewer',s,repeat('a',64),now()-interval '1 day',m);
 PERFORM public.assert_denied('cst-owner-reviewer',s,repeat('a',64),NULL,m);
 PERFORM public.assert_denied('cst-owner-reviewer',s,repeat('a',64),e,m||'{"extra":"unexpected"}');
 PERFORM public.assert_denied('cst-owner-reviewer',s,'not-a-hash',e,m);
 PERFORM public.assert_denied('cst-owner-reviewer',s,repeat('a',64),e,m,false);
 PERFORM public.assert_denied('cst-owner-reviewer',s,repeat('a',64),e,m,true,now());
 r:=public.test_issue('cst-owner-reviewer',s,repeat('a',64),now()+interval '30 days',m);
 IF r IS NULL THEN RAISE EXCEPTION 'INSERT_RETURNING_FAILED'; END IF;
 BEGIN
 PERFORM public.test_issue('cst-owner-reviewer',s,repeat('b',64),e,m);
 RAISE EXCEPTION 'DUPLICATE_ISSUE_ALLOWED';
 EXCEPTION WHEN unique_violation THEN NULL; END;
 PERFORM public.test_issue('openclaw-dell-chatgpt-wake-dev',ARRAY['agent:presence'],repeat('c',64),NULL,'{"source":"workspace-admin"}');
 RAISE NOTICE 'PASS: exact owner reviewer issuance; 11 denials; duplicate denied; existing worker allowed';
END $$;
ROLLBACK;
\ir 20261231_automated_owner_reviewer_insert_DEV_ONLY_rollback.sql
DO $$
BEGIN
 IF EXISTS((SELECT policyname,cmd,roles,qual,with_check FROM pg_policies WHERE schemaname='ai_platform' AND tablename='ai_agent_service_tokens') EXCEPT SELECT * FROM baseline)
 OR EXISTS(SELECT * FROM baseline EXCEPT (SELECT policyname,cmd,roles,qual,with_check FROM pg_policies WHERE schemaname='ai_platform' AND tablename='ai_agent_service_tokens'))
 OR EXISTS(SELECT 1 FROM ai_platform.ai_agent_service_tokens)
 THEN RAISE EXCEPTION 'ROLLBACK_DRIFT'; END IF;
END $$;
SET ROLE aicore_dev_runtime;
SELECT public.assert_denied('cst-owner-reviewer',ARRAY['agent:presence','agent:work'],repeat('a',64),now()+interval '29 days',
 '{"source":"workspace-admin","principal":"cst-owner-reviewer","purpose":"automated-owner-pr-review","policyVersion":"1"}');
RESET ROLE;
\echo PASS_ROLLBACK_NO_POLICY_OR_ROW_DRIFT
