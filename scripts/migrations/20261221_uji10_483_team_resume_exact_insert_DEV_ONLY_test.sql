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
INSERT INTO ai_platform.ai_agent_service_tokens VALUES
  ('4b58c81e-8e4e-4840-8af2-b47ff0f33242','openclaw-uji10-13-observer-retest-coordinator-dev',ARRAY['model:chat'],repeat('5',64),false,NULL,clock_timestamp(),'{"grant":"uji10-483-13-observer-retest-20261220"}',clock_timestamp(),clock_timestamp()),
  ('97e0311e-ae8f-4402-a8c1-7159b97d416d','openclaw-uji10-13-observer-retest-reviewer-dev',ARRAY['model:chat'],repeat('6',64),false,NULL,clock_timestamp(),'{"grant":"uji10-483-13-observer-retest-20261220"}',clock_timestamp(),clock_timestamp());
INSERT INTO ai_platform.ai_agent_service_tokens VALUES
  ('af63ec11-4e06-4ab1-8b36-a8eacdbadb41','openclaw-483-leader-dev',ARRAY['model:chat'],repeat('a',63)||'0',false,NULL,clock_timestamp(),'{"grant":"uji10-483-team-pilot-20261221"}',clock_timestamp(),clock_timestamp()),
  ('7cf48224-ff41-44b5-995f-9e4de82bd811','openclaw-483-team-a-dev',ARRAY['model:chat'],repeat('b',63)||'0',false,NULL,clock_timestamp(),'{"grant":"uji10-483-team-pilot-20261221"}',clock_timestamp(),clock_timestamp()),
  ('757df9b6-47c8-4ae4-8e95-d4eacb20e522','openclaw-483-team-b-dev',ARRAY['model:chat'],repeat('c',63)||'0',false,NULL,clock_timestamp(),'{"grant":"uji10-483-team-pilot-20261221"}',clock_timestamp(),clock_timestamp()),
  ('8ddde4a0-cdda-414b-a571-3fe172615733','openclaw-483-team-c-dev',ARRAY['model:chat'],repeat('d',63)||'0',false,NULL,clock_timestamp(),'{"grant":"uji10-483-team-pilot-20261221"}',clock_timestamp(),clock_timestamp()),
  ('2aeba1a1-cf5c-4a1f-a9ad-e6cd99354844','openclaw-483-team-d-dev',ARRAY['model:chat'],repeat('e',63)||'0',false,NULL,clock_timestamp(),'{"grant":"uji10-483-team-pilot-20261221"}',clock_timestamp(),clock_timestamp());
\ir 20261221_uji10_483_team_resume_exact_insert_DEV_ONLY.sql
SET ROLE aicore_dev_runtime;
DO $$
DECLARE
  candidate record;
  t timestamptz:=clock_timestamp();
  denied int:=0; accepted int:=0; count_rows int;
  leader uuid:='c4285a9c-9958-4af6-a233-c0f0c0d31596';
  lname text:='openclaw-483-resume-leader-dev';
  lm jsonb:='{"grant":"uji10-483-team-resume-20261221","role":"leader","requestsUsed":0,"delivery":"vps-mobile"}';
BEGIN
  FOR candidate IN SELECT * FROM (VALUES
    (leader,lname,ARRAY['agent:work'],lm,repeat('a',64),t+interval '15 minutes'),
    (leader,'wrong',ARRAY['model:chat'],lm,repeat('a',64),t+interval '15 minutes'),
    (gen_random_uuid(),lname,ARRAY['model:chat'],lm,repeat('a',64),t+interval '15 minutes'),
    (leader,lname,ARRAY['model:chat'],lm||'{"role":"team_a"}',repeat('a',64),t+interval '15 minutes'),
    (leader,lname,ARRAY['model:chat'],lm||'{"requestsUsed":1}',repeat('a',64),t+interval '15 minutes'),
    (leader,lname,ARRAY['model:chat'],lm,'bad',t+interval '15 minutes'),
    (leader,lname,ARRAY['model:chat'],lm,repeat('a',64),t+interval '16 minutes')
  ) AS q(id,name,scopes,metadata,hash,expires) LOOP
    BEGIN
      INSERT INTO ai_platform.ai_agent_service_tokens VALUES(candidate.id,candidate.name,candidate.scopes,candidate.hash,true,NULL,candidate.expires,candidate.metadata,t,t);
      RAISE EXCEPTION 'Unexpected acceptance';
    EXCEPTION WHEN insufficient_privilege THEN denied:=denied+1; END;
  END LOOP;
  INSERT INTO ai_platform.ai_agent_service_tokens VALUES
    ('c4285a9c-9958-4af6-a233-c0f0c0d31596','openclaw-483-resume-leader-dev',ARRAY['model:chat'],repeat('1',64),true,NULL,t+interval '15 minutes','{"grant":"uji10-483-team-resume-20261221","role":"leader","requestsUsed":0,"delivery":"vps-mobile"}',t,t),
    ('41cd1800-c68f-4f52-9fcd-a780ae1923b2','openclaw-483-resume-team-a-dev',ARRAY['model:chat'],repeat('2',64),true,NULL,t+interval '15 minutes','{"grant":"uji10-483-team-resume-20261221","role":"team_a","requestsUsed":0,"delivery":"vps-mobile"}',t,t),
    ('f129afba-de6f-4cc7-be54-30a7a0d098c4','openclaw-483-resume-team-b-dev',ARRAY['model:chat'],repeat('3',64),true,NULL,t+interval '15 minutes','{"grant":"uji10-483-team-resume-20261221","role":"team_b","requestsUsed":0,"delivery":"vps-mobile"}',t,t),
    ('91c15e8f-c82e-4e67-b0ba-3cbbb9d324d2','openclaw-483-resume-team-c-dev',ARRAY['model:chat'],repeat('4',64),true,NULL,t+interval '15 minutes','{"grant":"uji10-483-team-resume-20261221","role":"team_c","requestsUsed":0,"delivery":"vps-mobile"}',t,t),
    ('4f6bd9ac-e4a1-471d-aaed-8c0a7379ae39','openclaw-483-resume-team-d-dev',ARRAY['model:chat'],repeat('9',64),true,NULL,t+interval '15 minutes','{"grant":"uji10-483-team-resume-20261221","role":"team_d","requestsUsed":0,"delivery":"vps-mobile"}',t,t);
  GET DIAGNOSTICS accepted=ROW_COUNT;
  IF accepted<>5 OR denied<>7 THEN RAISE EXCEPTION 'Unexpected counts'; END IF;
  INSERT INTO ai_platform.ai_agent_service_tokens VALUES(leader,lname,ARRAY['model:chat'],repeat('b',64),true,NULL,t+interval '15 minutes',lm,t,t) ON CONFLICT DO NOTHING;
  GET DIAGNOSTICS count_rows=ROW_COUNT;
  IF count_rows<>0 THEN RAISE EXCEPTION 'Duplicate accepted'; END IF;
  INSERT INTO ai_platform.ai_agent_service_tokens VALUES(gen_random_uuid(),'fixture-existing-dell',ARRAY['agent:work'],repeat('0',64),true,NULL,NULL,'{}',t,t);
  RAISE NOTICE 'PASS: 7 negative, 5 exact inserts, no duplicate, existing policy unchanged';
END $$;
RESET ROLE;
DO $$ BEGIN
 IF (SELECT count(*) FROM ai_platform.ai_agent_service_tokens WHERE is_active=false AND (name LIKE 'openclaw-uji10-%' OR name IN ('openclaw-483-leader-dev','openclaw-483-team-a-dev','openclaw-483-team-b-dev','openclaw-483-team-c-dev','openclaw-483-team-d-dev')))<>11 THEN RAISE EXCEPTION 'Historical identities changed'; END IF;
END $$;
