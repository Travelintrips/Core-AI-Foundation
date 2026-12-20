-- DISPOSABLE POSTGRES 17 fixture only. Never run on live CST-DEV or PROD.
-- psql -X -v ON_ERROR_STOP=1 -f this file (from scripts/migrations).
CREATE ROLE aicore_dev_runtime NOLOGIN;
CREATE SCHEMA ai_platform;
CREATE TABLE ai_platform.ai_agent_service_tokens (
  id uuid PRIMARY KEY, name text UNIQUE NOT NULL, scopes text[] NOT NULL,
  token_hash text NOT NULL UNIQUE, is_active boolean NOT NULL,
  last_used_at timestamptz, expires_at timestamptz, metadata jsonb,
  created_at timestamptz NOT NULL, updated_at timestamptz NOT NULL
);
ALTER TABLE ai_platform.ai_agent_service_tokens ENABLE ROW LEVEL SECURITY;
GRANT USAGE ON SCHEMA ai_platform TO aicore_dev_runtime;
GRANT SELECT, INSERT ON ai_platform.ai_agent_service_tokens TO aicore_dev_runtime;
CREATE POLICY baseline_select ON ai_platform.ai_agent_service_tokens FOR SELECT TO aicore_dev_runtime USING (true);
CREATE POLICY ai_agent_service_tokens_dev_dell_wake_insert ON ai_platform.ai_agent_service_tokens
FOR INSERT TO aicore_dev_runtime WITH CHECK (name = 'fixture-existing-dell');
INSERT INTO ai_platform.ai_agent_service_tokens VALUES
  ('db8e6550-a13a-4bbf-a52a-a71ed0348492','openclaw-uji10-coordinator-dev',ARRAY['model:chat'],repeat('e',64),false,NULL,clock_timestamp(),'{"grant":"uji10-483-20261220"}',clock_timestamp(),clock_timestamp()),
  ('5558c732-0c4f-4dda-ab94-98bc8959ab2a','openclaw-uji10-reviewer-dev',ARRAY['model:chat'],repeat('f',64),false,NULL,clock_timestamp(),'{"grant":"uji10-483-20261220"}',clock_timestamp(),clock_timestamp());
INSERT INTO ai_platform.ai_agent_service_tokens VALUES
  ('a8de15fd-6bc8-49a4-95d4-e93f7d346add','openclaw-uji10-13-retest-coordinator-dev',ARRAY['model:chat'],repeat('7',64),false,NULL,clock_timestamp(),'{"grant":"uji10-483-13-retest-20261220"}',clock_timestamp(),clock_timestamp()),
  ('976bb6f2-3fa9-4729-9c5b-62b8c8928cc1','openclaw-uji10-13-retest-reviewer-dev',ARRAY['model:chat'],repeat('8',64),false,NULL,clock_timestamp(),'{"grant":"uji10-483-13-retest-20261220"}',clock_timestamp(),clock_timestamp());
\ir 20261220_uji10_13_observer_retest_exact_insert_DEV_ONLY.sql
SET ROLE aicore_dev_runtime;
DO $$
DECLARE
  candidate record;
  t timestamptz := clock_timestamp();
  co uuid := '4b58c81e-8e4e-4840-8af2-b47ff0f33242';
  rv uuid := '97e0311e-ae8f-4402-a8c1-7159b97d416d';
  cn text := 'openclaw-uji10-13-observer-retest-coordinator-dev';
  rn text := 'openclaw-uji10-13-observer-retest-reviewer-dev';
  cm jsonb := '{"grant":"uji10-483-13-observer-retest-20261220","role":"coordinator","requestsUsed":0,"delivery":"vps-mobile"}';
  rm jsonb := '{"grant":"uji10-483-13-observer-retest-20261220","role":"reviewer","requestsUsed":0,"delivery":"vps-mobile"}';
  accepted integer := 0;
  blocked integer := 0;
BEGIN
  FOR candidate IN
    SELECT * FROM (VALUES
      ('historical name',co,'openclaw-uji10-13-retest-coordinator-dev',ARRAY['model:chat'],cm,repeat('a',64),true,t,t,t+interval '15 minutes',NULL::timestamptz),
      ('historical ID','a8de15fd-6bc8-49a4-95d4-e93f7d346add'::uuid,cn,ARRAY['model:chat'],cm,repeat('a',64),true,t,t,t+interval '15 minutes',NULL::timestamptz),
      ('wrong UUID', gen_random_uuid(),cn,ARRAY['model:chat'],cm,repeat('a',64),true,t,t,t+interval '15 minutes',NULL::timestamptz),
      ('wrong name',co,'unauthorized-qa',ARRAY['model:chat'],cm,repeat('a',64),true,t,t,t+interval '15 minutes',NULL),
      ('role swap',co,cn,ARRAY['model:chat'],rm,repeat('a',64),true,t,t,t+interval '15 minutes',NULL),
      ('work scope',co,cn,ARRAY['agent:work'],cm,repeat('a',64),true,t,t,t+interval '15 minutes',NULL),
      ('extra scope',co,cn,ARRAY['model:chat','agent:presence'],cm,repeat('a',64),true,t,t,t+interval '15 minutes',NULL),
      ('wrong grant',co,cn,ARRAY['model:chat'],cm||'{"grant":"different"}',repeat('a',64),true,t,t,t+interval '15 minutes',NULL),
      ('prior usage',co,cn,ARRAY['model:chat'],cm||'{"requestsUsed":1}',repeat('a',64),true,t,t,t+interval '15 minutes',NULL),
      ('legacy delivery',co,cn,ARRAY['model:chat'],cm-'delivery',repeat('a',64),true,t,t,t+interval '15 minutes',NULL),
      ('extra metadata',co,cn,ARRAY['model:chat'],cm||'{"extra":true}',repeat('a',64),true,t,t,t+interval '15 minutes',NULL),
      ('invalid hash',co,cn,ARRAY['model:chat'],cm,'invalid',true,t,t,t+interval '15 minutes',NULL),
      ('inactive',co,cn,ARRAY['model:chat'],cm,repeat('a',64),false,t,t,t+interval '15 minutes',NULL),
      ('long lease',co,cn,ARRAY['model:chat'],cm,repeat('a',64),true,t,t,t+interval '16 minutes',NULL),
      ('future creation',co,cn,ARRAY['model:chat'],cm,repeat('a',64),true,t+interval '1 hour',t+interval '1 hour',t+interval '75 minutes',NULL),
      ('stale creation',co,cn,ARRAY['model:chat'],cm,repeat('a',64),true,t-interval '2 minutes',t-interval '2 minutes',t+interval '13 minutes',NULL),
      ('modified at creation',co,cn,ARRAY['model:chat'],cm,repeat('a',64),true,t,t+interval '1 second',t+interval '15 minutes',NULL),
      ('already used',co,cn,ARRAY['model:chat'],cm,repeat('a',64),true,t,t,t+interval '15 minutes',t)
    ) AS cases(label,id,name,scopes,metadata,token_hash,is_active,created_at,updated_at,expires_at,last_used_at)
  LOOP
    BEGIN
      INSERT INTO ai_platform.ai_agent_service_tokens VALUES
        (candidate.id,candidate.name,candidate.scopes,candidate.token_hash,candidate.is_active,
         candidate.last_used_at,candidate.expires_at,candidate.metadata,candidate.created_at,candidate.updated_at);
      RAISE EXCEPTION 'Unexpected acceptance: %',candidate.label;
    EXCEPTION WHEN insufficient_privilege THEN
      blocked := blocked + 1;
    END;
  END LOOP;
  INSERT INTO ai_platform.ai_agent_service_tokens VALUES
    (co,cn,ARRAY['model:chat'],repeat('a',64),true,NULL,t+interval '15 minutes',cm,t,t),
    (rv,rn,ARRAY['model:chat'],repeat('b',64),true,NULL,t+interval '15 minutes',rm,t,t);
  GET DIAGNOSTICS accepted = ROW_COUNT;
  IF accepted <> 2 OR blocked <> 18 THEN RAISE EXCEPTION 'Unexpected counts'; END IF;
  INSERT INTO ai_platform.ai_agent_service_tokens VALUES
    (co,cn,ARRAY['model:chat'],repeat('c',64),true,NULL,t+interval '15 minutes',cm,t,t)
    ON CONFLICT DO NOTHING;
  GET DIAGNOSTICS accepted = ROW_COUNT;
  IF accepted <> 0 THEN RAISE EXCEPTION 'Duplicate accepted'; END IF;
  -- Preserve an unrelated existing policy, and verify no new grants.
  INSERT INTO ai_platform.ai_agent_service_tokens VALUES
    (gen_random_uuid(),'fixture-existing-dell',ARRAY['agent:work'],repeat('d',64),true,NULL,NULL,'{}',t,t);
  RAISE NOTICE 'PASS: 18 negative, 2 exact inserts, no duplicate, existing policy unchanged';
END $$;
RESET ROLE;

DO $$
BEGIN
 IF (SELECT count(*) FROM ai_platform.ai_agent_service_tokens WHERE id IN ('db8e6550-a13a-4bbf-a52a-a71ed0348492','5558c732-0c4f-4dda-ab94-98bc8959ab2a','a8de15fd-6bc8-49a4-95d4-e93f7d346add','976bb6f2-3fa9-4729-9c5b-62b8c8928cc1') AND is_active=false) <> 4 THEN RAISE EXCEPTION 'Historical principal changed'; END IF;
END $$;
