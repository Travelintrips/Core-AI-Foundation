-- Issue #1947 Stage 2: isolated failure/ACK evidence, atomic nonce, and dispatch lease contract.
-- TEST FIXTURE ONLY. Run only in a new disposable PostgreSQL 17 container with --network none.
-- Never run against Supabase CST-DEV or PROD. No live project credentials/data are used.
\set ON_ERROR_STOP on

CREATE ROLE ei_generic_api NOLOGIN NOBYPASSRLS;
CREATE ROLE ei_evidence_verifier NOLOGIN NOBYPASSRLS;
CREATE ROLE ei_failure_writer NOLOGIN NOBYPASSRLS;
CREATE ROLE ei_ack_writer NOLOGIN NOBYPASSRLS;
CREATE ROLE ei_dispatch_broker NOLOGIN NOBYPASSRLS;
CREATE ROLE ei_owner_approval_verifier NOLOGIN NOBYPASSRLS;

CREATE TABLE public.ei_jobs(
  batch_id text NOT NULL, job_key text NOT NULL, status text NOT NULL,
  manifest_sha256 text NOT NULL CHECK (manifest_sha256 ~ '^[0-9a-f]{64}$'),
  checkpoint jsonb NOT NULL DEFAULT '{}', evidence jsonb NOT NULL DEFAULT '[]',
  PRIMARY KEY(batch_id,job_key)
);
CREATE TABLE public.ei_evidence_receipts(
  receipt_id uuid PRIMARY KEY,
  batch_id text NOT NULL, job_key text NOT NULL,
  evidence_kind text NOT NULL CHECK (evidence_kind IN ('WORKER_RESULT','CALLBACK_ACK')),
  result text NOT NULL CHECK (result IN ('PASS','FAIL')),
  manifest_sha256 text NOT NULL CHECK (manifest_sha256 ~ '^[0-9a-f]{64}$'),
  verifier_key_id text NOT NULL,
  signature_sha256 text NOT NULL CHECK (signature_sha256 ~ '^[0-9a-f]{64}$'),
  signature_verified boolean NOT NULL CHECK (signature_verified),
  verified_at timestamptz NOT NULL,
  UNIQUE(batch_id,job_key,evidence_kind,result,manifest_sha256)
);
CREATE TABLE public.ei_bridge_jobs(
  id uuid PRIMARY KEY, batch_id text NOT NULL, job_key text NOT NULL,
  status text NOT NULL, callback_received_at timestamptz,
  result_verified_at timestamptz, callback_receipt_id uuid, manifest_sha256 text NOT NULL
);
CREATE TABLE public.ei_dispatch_outbox(
  batch_id text NOT NULL, job_key text NOT NULL,
  status text NOT NULL CHECK (status IN ('PENDING','CLAIMED','DELIVERED','FAILED')),
  lease_token uuid, lease_until timestamptz,
  callback_id uuid,
  PRIMARY KEY(batch_id,job_key)
);
CREATE TABLE public.ei_approval_nonces(
  nonce_hash text PRIMARY KEY CHECK (nonce_hash ~ '^[0-9a-f]{64}$'),
  request_id uuid NOT NULL, manifest_sha256 text NOT NULL CHECK (manifest_sha256 ~ '^[0-9a-f]{64}$'),
  scope text NOT NULL, environment text NOT NULL CHECK (environment='CST-DEV'),
  expires_at timestamptz NOT NULL, consumed_at timestamptz
);
CREATE TABLE public.ei_verified_callbacks(
  callback_id uuid PRIMARY KEY, batch_id text NOT NULL, job_key text NOT NULL,
  lease_token uuid NOT NULL, verified boolean NOT NULL CHECK (verified),
  verified_at timestamptz NOT NULL
);

ALTER TABLE public.ei_jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ei_jobs FORCE ROW LEVEL SECURITY;
ALTER TABLE public.ei_evidence_receipts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ei_evidence_receipts FORCE ROW LEVEL SECURITY;
ALTER TABLE public.ei_bridge_jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ei_bridge_jobs FORCE ROW LEVEL SECURITY;
ALTER TABLE public.ei_dispatch_outbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ei_dispatch_outbox FORCE ROW LEVEL SECURITY;
ALTER TABLE public.ei_approval_nonces ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ei_approval_nonces FORCE ROW LEVEL SECURITY;
ALTER TABLE public.ei_verified_callbacks ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ei_verified_callbacks FORCE ROW LEVEL SECURITY;

INSERT INTO public.ei_jobs VALUES
('B001-06','FAIL-06','PENDING',repeat('a',64),'{}','[]'),
('B001-06','PASS-06','PASS',repeat('b',64),'{}','["verified"]'),
('OTHER','JOB-X','PENDING',repeat('c',64),'{}','[]');
INSERT INTO public.ei_bridge_jobs VALUES
('978fd789-c82f-487a-8a6c-ba5039f0bf5c','B001-06','ACK-06','WAITING_FOR_ACK',NULL,NULL,NULL,repeat('d',64));
INSERT INTO public.ei_dispatch_outbox VALUES
('B001-06','PASS-06','PENDING',NULL,NULL,NULL),
('OTHER','JOB-X','PENDING',NULL,NULL,NULL);
INSERT INTO public.ei_approval_nonces VALUES
(repeat('e',64),'00000000-0000-4000-8000-000000000101',repeat('f',64),'ENGINEERING_INTELLIGENCE_STAGE2','CST-DEV',now()+interval '5 minutes',NULL),
(repeat('9',64),'00000000-0000-4000-8000-000000000102',repeat('f',64),'ENGINEERING_INTELLIGENCE_STAGE2','CST-DEV',now()-interval '1 minute',NULL);

GRANT USAGE ON SCHEMA public TO ei_generic_api,ei_evidence_verifier,ei_failure_writer,ei_ack_writer,ei_dispatch_broker,ei_owner_approval_verifier;
GRANT SELECT ON public.ei_jobs TO ei_generic_api;
GRANT SELECT,INSERT ON public.ei_evidence_receipts TO ei_evidence_verifier;
GRANT SELECT ON public.ei_evidence_receipts TO ei_failure_writer,ei_ack_writer,ei_dispatch_broker;
GRANT SELECT ON public.ei_jobs TO ei_failure_writer,ei_dispatch_broker;
GRANT UPDATE(status,checkpoint,evidence) ON public.ei_jobs TO ei_failure_writer;
GRANT SELECT,UPDATE(status,callback_received_at,result_verified_at,callback_receipt_id) ON public.ei_bridge_jobs TO ei_ack_writer;
GRANT SELECT ON public.ei_bridge_jobs TO ei_ack_writer;
GRANT SELECT ON public.ei_dispatch_outbox TO ei_dispatch_broker;
GRANT SELECT ON public.ei_verified_callbacks TO ei_dispatch_broker;
GRANT SELECT,UPDATE ON public.ei_dispatch_outbox TO ei_dispatch_broker;
GRANT SELECT ON public.ei_approval_nonces TO ei_owner_approval_verifier;

CREATE POLICY generic_jobs_read_none ON public.ei_jobs FOR SELECT TO ei_generic_api USING(false);
CREATE POLICY verifier_insert_receipt ON public.ei_evidence_receipts
FOR INSERT TO ei_evidence_verifier
WITH CHECK (batch_id='B001-06' AND job_key IN ('FAIL-06','PASS-06','ACK-06')
 AND verifier_key_id='qa-pinned-verifier-v1' AND signature_verified IS TRUE);
CREATE POLICY verifier_read_receipt ON public.ei_evidence_receipts
FOR SELECT TO ei_evidence_verifier USING(batch_id='B001-06');
CREATE POLICY failure_read_job ON public.ei_jobs FOR SELECT TO ei_failure_writer
USING(batch_id='B001-06' AND job_key='FAIL-06');
CREATE POLICY failure_update_job ON public.ei_jobs FOR UPDATE TO ei_failure_writer
USING(batch_id='B001-06' AND job_key='FAIL-06' AND status='PENDING')
WITH CHECK(batch_id='B001-06' AND job_key='FAIL-06' AND status='FAILED'
 AND EXISTS(SELECT 1 FROM public.ei_evidence_receipts r
   WHERE r.batch_id='B001-06' AND r.job_key='FAIL-06'
   AND r.evidence_kind='WORKER_RESULT' AND r.result='FAIL'
   AND r.manifest_sha256=ei_jobs.manifest_sha256
   AND evidence @> jsonb_build_array('receipt:'||r.receipt_id::text)
   AND r.signature_verified IS TRUE));
CREATE POLICY failure_read_evidence ON public.ei_evidence_receipts
FOR SELECT TO ei_failure_writer USING(batch_id='B001-06' AND job_key='FAIL-06');
CREATE POLICY ack_read_bridge ON public.ei_bridge_jobs FOR SELECT TO ei_ack_writer
USING(id='978fd789-c82f-487a-8a6c-ba5039f0bf5c');
CREATE POLICY ack_update_bridge ON public.ei_bridge_jobs FOR UPDATE TO ei_ack_writer
USING(id='978fd789-c82f-487a-8a6c-ba5039f0bf5c' AND status='WAITING_FOR_ACK')
WITH CHECK(id='978fd789-c82f-487a-8a6c-ba5039f0bf5c' AND status='COMPLETED'
 AND callback_received_at IS NOT NULL AND result_verified_at IS NOT NULL
 AND EXISTS(SELECT 1 FROM public.ei_evidence_receipts r
   WHERE r.batch_id=ei_bridge_jobs.batch_id AND r.job_key=ei_bridge_jobs.job_key
   AND r.evidence_kind='CALLBACK_ACK' AND r.result='PASS'
   AND r.manifest_sha256=ei_bridge_jobs.manifest_sha256
   AND r.receipt_id=ei_bridge_jobs.callback_receipt_id
   AND r.signature_verified IS TRUE));
CREATE POLICY ack_read_evidence ON public.ei_evidence_receipts FOR SELECT TO ei_ack_writer
USING(batch_id='B001-06' AND job_key='ACK-06');
CREATE POLICY dispatch_read_job ON public.ei_jobs FOR SELECT TO ei_dispatch_broker
USING(batch_id='B001-06' AND job_key='PASS-06');
CREATE POLICY dispatch_read_receipt ON public.ei_evidence_receipts FOR SELECT TO ei_dispatch_broker
USING(batch_id='B001-06' AND job_key='PASS-06');
CREATE POLICY dispatch_read_outbox ON public.ei_dispatch_outbox FOR SELECT TO ei_dispatch_broker
USING(batch_id='B001-06' AND job_key='PASS-06');
CREATE POLICY dispatch_update_outbox ON public.ei_dispatch_outbox FOR UPDATE TO ei_dispatch_broker
USING(batch_id='B001-06' AND job_key='PASS-06' AND status='PENDING')
WITH CHECK(batch_id='B001-06' AND job_key='PASS-06' AND status='CLAIMED'
 AND lease_token IS NOT NULL AND lease_until>now());
CREATE POLICY dispatch_read_callbacks ON public.ei_verified_callbacks FOR SELECT TO ei_dispatch_broker
USING(batch_id='B001-06' AND job_key='PASS-06');
CREATE POLICY callback_verifier_insert ON public.ei_verified_callbacks FOR INSERT TO ei_evidence_verifier
WITH CHECK(batch_id='B001-06' AND job_key='PASS-06' AND verified IS TRUE);
GRANT INSERT ON public.ei_verified_callbacks TO ei_evidence_verifier;

-- A bounded, atomic one-time nonce consumer. SECURITY DEFINER uses a fixed search_path.
CREATE FUNCTION public.ei_consume_nonce(p_nonce_hash text,p_request_id uuid,p_manifest text,p_scope text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE n int;
BEGIN
  PERFORM pg_sleep(1); -- QA-only race amplifier; MUST NOT exist in production function.
  UPDATE public.ei_approval_nonces
  SET consumed_at=clock_timestamp()
  WHERE nonce_hash=p_nonce_hash AND request_id=p_request_id
    AND manifest_sha256=p_manifest AND scope=p_scope
    AND environment='CST-DEV' AND consumed_at IS NULL
    AND expires_at>clock_timestamp();
  GET DIAGNOSTICS n=ROW_COUNT;
  RETURN n=1;
END $$;
ALTER FUNCTION public.ei_consume_nonce(text,uuid,text,text) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.ei_consume_nonce(text,uuid,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.ei_consume_nonce(text,uuid,text,text) TO ei_owner_approval_verifier;
REVOKE ALL ON public.ei_approval_nonces FROM ei_owner_approval_verifier;

-- Narrow SECURITY DEFINER dispatch broker. Generic runtime has no direct outbox DML.
CREATE FUNCTION public.ei_claim_dispatch(p_batch text,p_job text)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE v_token uuid;
BEGIN
  IF p_batch<>'B001-06' OR p_job<>'PASS-06' THEN RETURN NULL; END IF;
  IF NOT EXISTS(SELECT 1 FROM public.ei_jobs j
      JOIN public.ei_evidence_receipts r ON r.batch_id=j.batch_id
       AND r.job_key=j.job_key AND r.evidence_kind='WORKER_RESULT'
       AND r.result='PASS' AND r.manifest_sha256=j.manifest_sha256
       AND r.signature_verified IS TRUE
      WHERE j.batch_id=p_batch AND j.job_key=p_job AND j.status='PASS') THEN
    RETURN NULL;
  END IF;
  v_token:=gen_random_uuid();
  UPDATE public.ei_dispatch_outbox
  SET status='CLAIMED',lease_token=v_token,lease_until=clock_timestamp()+interval '60 seconds'
  WHERE batch_id=p_batch AND job_key=p_job
    AND (status='PENDING' OR (status='CLAIMED' AND lease_until<clock_timestamp()));
  IF NOT FOUND THEN RETURN NULL; END IF;
  RETURN v_token;
END $$;
ALTER FUNCTION public.ei_claim_dispatch(text,text) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.ei_claim_dispatch(text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.ei_claim_dispatch(text,text) TO ei_dispatch_broker;
REVOKE INSERT,UPDATE,DELETE ON public.ei_dispatch_outbox FROM ei_dispatch_broker;

-- Acknowledge delivery only with an independently recorded callback and matching lease.
CREATE FUNCTION public.ei_confirm_dispatch(p_batch text,p_job text,p_token uuid,p_callback uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE n int;
BEGIN
  UPDATE public.ei_dispatch_outbox o
  SET status='DELIVERED',callback_id=p_callback
  WHERE o.batch_id=p_batch AND o.job_key=p_job AND o.status='CLAIMED'
    AND o.lease_token=p_token AND o.lease_until>clock_timestamp()
    AND EXISTS(SELECT 1 FROM public.ei_verified_callbacks c
      WHERE c.batch_id=o.batch_id AND c.job_key=o.job_key
        AND c.lease_token=o.lease_token AND c.callback_id=p_callback AND c.verified IS TRUE);
  GET DIAGNOSTICS n=ROW_COUNT;
  RETURN n=1;
END $$;
ALTER FUNCTION public.ei_confirm_dispatch(text,text,uuid,uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.ei_confirm_dispatch(text,text,uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.ei_confirm_dispatch(text,text,uuid,uuid) TO ei_dispatch_broker;

-- Tests: nonce is bound to request, manifest, scope, environment and expiry.
SET ROLE ei_owner_approval_verifier;
DO $$ DECLARE v boolean; BEGIN
 v:=public.ei_consume_nonce(repeat('e',64),'00000000-0000-4000-8000-000000000101',repeat('f',64),'WRONG_SCOPE');
 IF v THEN RAISE EXCEPTION 'wrong scope nonce accepted'; END IF;
 v:=public.ei_consume_nonce(repeat('9',64),'00000000-0000-4000-8000-000000000102',repeat('f',64),'ENGINEERING_INTELLIGENCE_STAGE2');
 IF v THEN RAISE EXCEPTION 'expired nonce accepted'; END IF;
END $$;
RESET ROLE;

-- Tests: failure transition must be blocked until the verifier inserts an exact signed receipt.
SET ROLE ei_failure_writer;
DO $$ BEGIN
 BEGIN
  UPDATE public.ei_jobs SET status='FAILED' WHERE batch_id='B001-06' AND job_key='FAIL-06';
  RAISE EXCEPTION 'failure without receipt unexpectedly succeeded';
 EXCEPTION WHEN insufficient_privilege THEN NULL; END;
END $$;
RESET ROLE;
SET ROLE ei_evidence_verifier;
INSERT INTO public.ei_evidence_receipts VALUES
('11111111-1111-4111-8111-111111111111','B001-06','FAIL-06','WORKER_RESULT','FAIL',repeat('a',64),'qa-pinned-verifier-v1',repeat('1',64),true,now());
RESET ROLE;
SET ROLE ei_failure_writer;
DO $$ BEGIN
 BEGIN
  UPDATE public.ei_jobs SET status='FAILED',checkpoint='{"reason":"forged"}',evidence='["forged"]' WHERE batch_id='B001-06' AND job_key='FAIL-06';
  RAISE EXCEPTION 'failure writer accepted unbound evidence';
 EXCEPTION WHEN insufficient_privilege THEN NULL; END;
END $$;
UPDATE public.ei_jobs SET status='FAILED',checkpoint='{"reason":"verified"}',evidence='["receipt:11111111-1111-4111-8111-111111111111"]'
WHERE batch_id='B001-06' AND job_key='FAIL-06';
DO $$ DECLARE n int; BEGIN
 UPDATE public.ei_jobs SET status='FAILED' WHERE batch_id='OTHER' AND job_key='JOB-X';
 GET DIAGNOSTICS n=ROW_COUNT; IF n<>0 THEN RAISE EXCEPTION 'failure writer escaped row scope'; END IF;
END $$;
DO $$ BEGIN
 BEGIN
   INSERT INTO public.ei_evidence_receipts VALUES
   ('44444444-4444-4444-8444-444444444444','B001-06','FAIL-06','WORKER_RESULT','FAIL',repeat('a',64),'qa-pinned-verifier-v1',repeat('4',64),true,now());
   RAISE EXCEPTION 'failure writer forged evidence receipt';
 EXCEPTION WHEN insufficient_privilege THEN NULL; END;
END $$;
RESET ROLE;

-- Negative: ACK and dispatch remain blocked before their independent receipts exist.
SET ROLE ei_ack_writer;
DO $$ BEGIN
 BEGIN
  UPDATE public.ei_bridge_jobs SET status='COMPLETED',callback_received_at=now(),result_verified_at=now(),callback_receipt_id='33333333-3333-4333-8333-333333333333'
  WHERE id='978fd789-c82f-487a-8a6c-ba5039f0bf5c';
  RAISE EXCEPTION 'ACK without receipt unexpectedly succeeded';
 EXCEPTION WHEN insufficient_privilege THEN NULL; END;
END $$;
RESET ROLE;
SET ROLE ei_dispatch_broker;
DO $$ BEGIN
 IF public.ei_claim_dispatch('B001-06','PASS-06') IS NOT NULL THEN
   RAISE EXCEPTION 'dispatch without PASS evidence unexpectedly succeeded';
 END IF;
END $$;
RESET ROLE;
SET ROLE ei_evidence_verifier;
INSERT INTO public.ei_evidence_receipts VALUES
('22222222-2222-4222-8222-222222222222','B001-06','PASS-06','WORKER_RESULT','PASS',repeat('b',64),'qa-pinned-verifier-v1',repeat('2',64),true,now()),
('33333333-3333-4333-8333-333333333333','B001-06','ACK-06','CALLBACK_ACK','PASS',repeat('d',64),'qa-pinned-verifier-v1',repeat('3',64),true,now());
RESET ROLE;

-- Tests: ACK update must have independent callback receipt; no direct evidence insertion.
SET ROLE ei_ack_writer;
UPDATE public.ei_bridge_jobs SET status='COMPLETED',callback_received_at=now(),result_verified_at=now(),callback_receipt_id='33333333-3333-4333-8333-333333333333'
WHERE id='978fd789-c82f-487a-8a6c-ba5039f0bf5c';
RESET ROLE;

-- Tests: dispatch role cannot directly update outbox; broker function requires PASS evidence.
SET ROLE ei_dispatch_broker;
DO $$ BEGIN
 BEGIN
   UPDATE public.ei_dispatch_outbox SET status='CLAIMED'
   WHERE batch_id='B001-06' AND job_key='PASS-06';
   RAISE EXCEPTION 'direct outbox DML unexpectedly allowed';
 EXCEPTION WHEN insufficient_privilege THEN NULL; END;
END $$;
SELECT public.ei_claim_dispatch('OTHER','JOB-X') IS NULL AS wrong_scope_denied;
SELECT public.ei_claim_dispatch('B001-06','PASS-06') AS lease_token \gset

DO $$ DECLARE n int; BEGIN
 IF public.ei_confirm_dispatch('B001-06','PASS-06','00000000-0000-4000-8000-000000000000','55555555-5555-4555-8555-555555555555') THEN RAISE EXCEPTION 'wrong lease token accepted'; END IF;
END $$;
RESET ROLE;
SET ROLE ei_evidence_verifier;
INSERT INTO public.ei_verified_callbacks VALUES ('55555555-5555-4555-8555-555555555555','B001-06','PASS-06', :'lease_token',true,now());
RESET ROLE;
SET ROLE ei_dispatch_broker;
SELECT public.ei_confirm_dispatch('B001-06','PASS-06', :'lease_token','55555555-5555-4555-8555-555555555555') AS callback_confirmed \gset
\if :callback_confirmed
  \echo VERIFIED_CALLBACK_CONFIRMED_PASS
\else
  \echo VERIFIED_CALLBACK_CONFIRMED_FAIL
  \quit 1
\endif
SELECT status='DELIVERED' AS outbox_delivered FROM public.ei_dispatch_outbox WHERE batch_id='B001-06' AND job_key='PASS-06';

RESET ROLE;

-- Nonce concurrency is exercised by the runner with two concurrent psql sessions.
SELECT current_setting('server_version') AS postgres_version,
       'EVIDENCE_ACK_DISPATCH_FIXTURE_SETUP_PASS' AS result;
