-- CST-DEV Stage 2 least-privilege policy contract test.
-- RUN ONLY against a newly-created disposable PostgreSQL 17 database/container.
-- Never point this fixture at Supabase CST-DEV, PROD, or any shared database.
-- This tests an illustrative target contract, not a production migration.
\set ON_ERROR_STOP on

CREATE ROLE ai_task_api_dev_login NOLOGIN NOBYPASSRLS;
CREATE ROLE ai_task_b00106_ack_writer_dev NOLOGIN NOBYPASSRLS;
CREATE ROLE ai_task_dispatch_broker_dev NOLOGIN NOBYPASSRLS;
CREATE SCHEMA ai_task_bridge;

CREATE TABLE public.autonomous_batches(batch_id text PRIMARY KEY, status text NOT NULL);
CREATE TABLE public.autonomous_batch_jobs(
  batch_id text NOT NULL, job_key text NOT NULL, status text NOT NULL,
  checkpoint jsonb NOT NULL DEFAULT '{}', evidence jsonb NOT NULL DEFAULT '[]',
  PRIMARY KEY(batch_id,job_key)
);
CREATE TABLE public.autonomous_batch_dispatch_outbox(
  batch_id text NOT NULL, job_key text NOT NULL, status text NOT NULL,
  lease_token text, PRIMARY KEY(batch_id,job_key)
);
CREATE TABLE ai_task_bridge.jobs(
  id uuid PRIMARY KEY, external_id text NOT NULL, status text NOT NULL,
  callback_received_at timestamptz, result_verified_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE ai_task_bridge.job_events(
  id bigserial PRIMARY KEY, job_id uuid NOT NULL REFERENCES ai_task_bridge.jobs(id),
  kind text NOT NULL, sender text NOT NULL, payload jsonb NOT NULL DEFAULT '{}'
);

ALTER TABLE public.autonomous_batches ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.autonomous_batches FORCE ROW LEVEL SECURITY;
ALTER TABLE public.autonomous_batch_jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.autonomous_batch_jobs FORCE ROW LEVEL SECURITY;
ALTER TABLE public.autonomous_batch_dispatch_outbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.autonomous_batch_dispatch_outbox FORCE ROW LEVEL SECURITY;
ALTER TABLE ai_task_bridge.jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_task_bridge.jobs FORCE ROW LEVEL SECURITY;
ALTER TABLE ai_task_bridge.job_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_task_bridge.job_events FORCE ROW LEVEL SECURITY;

INSERT INTO public.autonomous_batches VALUES ('B001-06','RUNNING'),('OTHER','RUNNING');
INSERT INTO public.autonomous_batch_jobs(batch_id,job_key,status)
VALUES ('B001-06','JOB-06','PENDING'),('OTHER','JOB-X','PENDING');
INSERT INTO public.autonomous_batch_dispatch_outbox
VALUES ('B001-06','JOB-06','PENDING',NULL),('OTHER','JOB-X','PENDING',NULL);
INSERT INTO ai_task_bridge.jobs(id,external_id,status) VALUES
('978fd789-c82f-487a-8a6c-ba5039f0bf5c','batch:B001-06:job:JOB-06','WAITING_FOR_ACK'),
('00000000-0000-4000-8000-000000000001','other','WAITING_FOR_ACK');

GRANT USAGE ON SCHEMA public,ai_task_bridge
TO ai_task_api_dev_login,ai_task_b00106_ack_writer_dev,ai_task_dispatch_broker_dev;
GRANT SELECT,INSERT,UPDATE,DELETE ON ALL TABLES IN SCHEMA public TO ai_task_api_dev_login;
GRANT SELECT ON public.autonomous_batches,public.autonomous_batch_jobs TO ai_task_b00106_ack_writer_dev;
GRANT SELECT,UPDATE(status,callback_received_at,result_verified_at,updated_at)
ON ai_task_bridge.jobs TO ai_task_b00106_ack_writer_dev;
GRANT SELECT,INSERT ON ai_task_bridge.job_events TO ai_task_b00106_ack_writer_dev;
GRANT SELECT,INSERT,UPDATE,DELETE ON public.autonomous_batch_dispatch_outbox
TO ai_task_dispatch_broker_dev;

CREATE POLICY generic_batch_read ON public.autonomous_batches
FOR SELECT TO ai_task_api_dev_login USING (false);
CREATE POLICY generic_job_read ON public.autonomous_batch_jobs
FOR SELECT TO ai_task_api_dev_login USING (false);
CREATE POLICY ack_one_job_read ON ai_task_bridge.jobs
FOR SELECT TO ai_task_b00106_ack_writer_dev
USING (id='978fd789-c82f-487a-8a6c-ba5039f0bf5c');
CREATE POLICY ack_one_job_update ON ai_task_bridge.jobs
FOR UPDATE TO ai_task_b00106_ack_writer_dev
USING (id='978fd789-c82f-487a-8a6c-ba5039f0bf5c' AND status='WAITING_FOR_ACK')
WITH CHECK (
  id='978fd789-c82f-487a-8a6c-ba5039f0bf5c' AND status='COMPLETED'
  AND callback_received_at IS NOT NULL AND result_verified_at IS NOT NULL
);
CREATE POLICY ack_event_insert ON ai_task_bridge.job_events
FOR INSERT TO ai_task_b00106_ack_writer_dev
WITH CHECK (
  job_id='978fd789-c82f-487a-8a6c-ba5039f0bf5c'
  AND kind='CALLBACK_ACK' AND sender<>'gpt02-dev'
);
CREATE POLICY ack_event_read ON ai_task_bridge.job_events
FOR SELECT TO ai_task_b00106_ack_writer_dev
USING (job_id='978fd789-c82f-487a-8a6c-ba5039f0bf5c');

CREATE POLICY broker_one_outbox ON public.autonomous_batch_dispatch_outbox
FOR ALL TO ai_task_dispatch_broker_dev
USING (batch_id='B001-06' AND job_key='JOB-06')
WITH CHECK (batch_id='B001-06' AND job_key='JOB-06');

-- Negative: generic API sees no protected jobs and cannot change one.
SET ROLE ai_task_api_dev_login;
DO $$ DECLARE n int; BEGIN
  SELECT count(*) INTO n FROM public.autonomous_batch_jobs;
  IF n<>0 THEN RAISE EXCEPTION 'generic runtime saw protected batch rows'; END IF;
  UPDATE public.autonomous_batch_jobs SET status='PASS'
  WHERE batch_id='B001-06' AND job_key='JOB-06';
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n<>0 THEN RAISE EXCEPTION 'generic runtime modified protected batch job'; END IF;
END $$;
RESET ROLE;

-- Positive: ACK writer can transition exactly its scoped bridge job.
SET ROLE ai_task_b00106_ack_writer_dev;
DO $$ DECLARE n int; BEGIN
  SELECT count(*) INTO n FROM ai_task_bridge.jobs;
  IF n<>1 THEN RAISE EXCEPTION 'ACK writer scope mismatch'; END IF;
END $$;
UPDATE ai_task_bridge.jobs
SET status='COMPLETED',callback_received_at=now(),result_verified_at=now()
WHERE id='978fd789-c82f-487a-8a6c-ba5039f0bf5c';
-- Negative: same writer cannot alter another job (RLS yields zero rows).
DO $$ DECLARE n int; BEGIN
  UPDATE ai_task_bridge.jobs SET status='COMPLETED',
    callback_received_at=now(),result_verified_at=now()
  WHERE id='00000000-0000-4000-8000-000000000001';
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n<>0 THEN RAISE EXCEPTION 'ACK writer modified out-of-scope job'; END IF;
END $$;
RESET ROLE;

-- Positive/negative: dispatch broker is limited to one exact outbox row.
SET ROLE ai_task_dispatch_broker_dev;
DO $$ DECLARE n int; BEGIN
  UPDATE public.autonomous_batch_dispatch_outbox SET status='CLAIMED'
  WHERE batch_id='OTHER' AND job_key='JOB-X';
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n<>0 THEN RAISE EXCEPTION 'broker modified out-of-scope outbox row'; END IF;
  UPDATE public.autonomous_batch_dispatch_outbox SET status='CLAIMED'
  WHERE batch_id='B001-06' AND job_key='JOB-06';
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n<>1 THEN RAISE EXCEPTION 'broker could not modify scoped outbox row'; END IF;
END $$;
RESET ROLE;

SELECT current_setting('server_version') AS tested_postgres_version,
       'SANDBOX_POLICY_NEGATIVE_AND_POSITIVE_TESTS_PASS' AS result;
