-- Standalone, one-job DISPOSABLE authority database. Never apply to an active
-- Core/Hub/tenant database. No application migration, worker or credential issuer.
DO $$ BEGIN
 IF current_database() !~ '^cst_sop_native_qa_[a-f0-9]{8,32}$'
 THEN RAISE EXCEPTION 'SOP_NATIVE_ISOLATED_DATABASE_REQUIRED'; END IF;
END $$;
CREATE SCHEMA sop_native_qa;
REVOKE ALL ON SCHEMA sop_native_qa FROM PUBLIC;
CREATE TABLE sop_native_qa.credential (
 id text PRIMARY KEY CHECK (id ~ '^[A-Za-z0-9:._-]{1,160}$'),
 token_hash text UNIQUE NOT NULL CHECK (token_hash ~ '^[a-f0-9]{64}$'),
 generation integer NOT NULL CHECK (generation > 0),
 role text NOT NULL CHECK (role IN ('producer','receiver')),
 active boolean NOT NULL DEFAULT false,
 expires_at_ms bigint NOT NULL
);
CREATE TABLE sop_native_qa.binding (
 credential_id text PRIMARY KEY REFERENCES sop_native_qa.credential(id),
 generation integer NOT NULL CHECK (generation > 0),
 job_id text NOT NULL CHECK (job_id ~ '^[A-Za-z0-9:._-]{1,160}$'),
 event_id text NOT NULL CHECK (event_id ~ '^[A-Za-z0-9:._-]{1,160}$'),
 executor_id text NOT NULL CHECK (executor_id ~ '^[A-Za-z0-9:._-]{1,160}$'),
 -- Supervisor-provisioned native identity reference; never a worker assertion.
 native_identity_ref text NOT NULL CHECK (native_identity_ref ~ '^[A-Za-z0-9:._-]{1,160}$'),
 UNIQUE(job_id,event_id,executor_id)
);
CREATE TABLE sop_native_qa.authority (
 singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
 ctx jsonb NOT NULL CHECK (jsonb_typeof(ctx)='object')
);
CREATE TABLE sop_native_qa.receipt (
 event_id text PRIMARY KEY,
 job_id text NOT NULL,
 fingerprint text NOT NULL CHECK (fingerprint ~ '^[a-f0-9]{64}$'),
 evidence jsonb NOT NULL,
 committed_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
REVOKE ALL ON ALL TABLES IN SCHEMA sop_native_qa FROM PUBLIC;
CREATE FUNCTION sop_native_qa.clock_ms() RETURNS bigint
LANGUAGE sql VOLATILE SET search_path=pg_catalog AS $$
 SELECT floor(extract(epoch FROM clock_timestamp())*1000)::bigint
$$;
CREATE FUNCTION sop_native_qa.lookup_credential(p_hash text) RETURNS jsonb
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,sop_native_qa AS $$
 SELECT jsonb_build_object('id',c.id,'tokenHash',c.token_hash,'generation',c.generation,
 'isActive',c.active,'expiresAtMs',c.expires_at_ms,'scopes',jsonb_build_array(
 CASE c.role WHEN 'producer' THEN 'agent:sop-read:produce:dev' ELSE 'agent:sop-read:ack:dev' END))
 FROM sop_native_qa.credential c WHERE c.token_hash=p_hash
$$;
CREATE FUNCTION sop_native_qa.read_binding(p_credential text) RETURNS jsonb
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,sop_native_qa AS $$
 SELECT jsonb_build_object('credentialId',b.credential_id,'credentialGeneration',b.generation,
 'expiresAtMs',c.expires_at_ms,'environment','CST-DEV','role',c.role,
 'jobId',b.job_id,'eventId',b.event_id,'executorId',b.executor_id)
 FROM sop_native_qa.binding b JOIN sop_native_qa.credential c ON c.id=b.credential_id
 WHERE c.id=p_credential AND c.generation=b.generation AND c.active
 AND c.expires_at_ms>sop_native_qa.clock_ms()
$$;
CREATE FUNCTION sop_native_qa.read_authority(p_job text,p_event text,p_credential text) RETURNS jsonb
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,sop_native_qa AS $$
 SELECT a.ctx || jsonb_build_object('nowMs',sop_native_qa.clock_ms())
 FROM sop_native_qa.authority a JOIN sop_native_qa.binding b ON b.job_id=a.ctx->>'jobId'
 JOIN sop_native_qa.credential c ON c.id=b.credential_id
 WHERE b.job_id=p_job AND b.event_id=p_event AND c.id=p_credential AND c.role='producer'
 AND c.active AND c.generation=b.generation AND c.expires_at_ms>sop_native_qa.clock_ms()
 AND a.ctx->>'eventId'=b.event_id AND a.ctx->>'executorId'=b.executor_id
 AND a.ctx->>'credentialId'=c.id AND a.ctx->'credentialGeneration'=to_jsonb(c.generation)
 AND a.ctx->'credentialExpiresAtMs'=to_jsonb(c.expires_at_ms)
 AND a.ctx->>'nativeIdentityRef'=b.native_identity_ref
 AND a.ctx->>'environment'='CST-DEV' AND a.ctx->'activeExecutorCount'='1'::jsonb
 AND a.ctx->'approvedActions'='["read"]'::jsonb
 AND (a.ctx->>'leaseIssuedAtMs')::bigint<=sop_native_qa.clock_ms()
 AND (a.ctx->>'leaseExpiresAtMs')::bigint>sop_native_qa.clock_ms()
$$;
CREATE FUNCTION sop_native_qa.commit_receipt(p_ctx jsonb,p_evidence jsonb,p_fingerprint text) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,sop_native_qa AS $$
DECLARE c sop_native_qa.credential%ROWTYPE; b sop_native_qa.binding%ROWTYPE;
 live jsonb; old_fingerprint text; now_ms bigint;
BEGIN
 -- Lock current credential, binding and single authoritative job before the
 -- compare and unique insert. A concurrent revoke/rotate/fence cannot slip in.
 SELECT * INTO c FROM sop_native_qa.credential WHERE id=p_ctx->>'credentialId' FOR UPDATE;
 IF NOT FOUND THEN RETURN 'conflict'; END IF;
 SELECT * INTO b FROM sop_native_qa.binding WHERE credential_id=c.id FOR UPDATE;
 IF NOT FOUND THEN RETURN 'conflict'; END IF;
 SELECT ctx INTO live FROM sop_native_qa.authority WHERE singleton FOR UPDATE;
 now_ms:=sop_native_qa.clock_ms();
 IF live IS NULL OR p_ctx IS NULL OR (live-'nowMs') IS DISTINCT FROM (p_ctx-'nowMs') OR c.active IS NOT TRUE OR c.role<>'producer'
 OR c.expires_at_ms<=now_ms OR c.generation<>b.generation
 OR p_ctx->'credentialGeneration' IS DISTINCT FROM to_jsonb(c.generation)
 OR p_ctx->'credentialExpiresAtMs' IS DISTINCT FROM to_jsonb(c.expires_at_ms)
 OR p_ctx->>'jobId' IS DISTINCT FROM b.job_id OR p_ctx->>'eventId' IS DISTINCT FROM b.event_id
 OR p_ctx->>'executorId' IS DISTINCT FROM b.executor_id OR p_ctx->>'nativeIdentityRef' IS DISTINCT FROM b.native_identity_ref
 OR live->>'environment' IS DISTINCT FROM 'CST-DEV' OR live->'approvedActions' IS DISTINCT FROM '["read"]'::jsonb
 OR live->'activeExecutorCount' IS DISTINCT FROM '1'::jsonb
 OR (live->>'leaseIssuedAtMs') IS NULL OR (live->>'leaseExpiresAtMs') IS NULL
 OR (p_ctx->>'nowMs') IS NULL OR (live->>'leaseIssuedAtMs')::bigint>now_ms
 OR (live->>'leaseExpiresAtMs')::bigint<=now_ms
 OR (p_ctx->>'nowMs')::bigint>now_ms OR (p_ctx->>'nowMs')::bigint<(live->>'leaseIssuedAtMs')::bigint
 OR p_evidence->>'jobId' IS DISTINCT FROM b.job_id OR p_evidence->>'eventId' IS DISTINCT FROM b.event_id
 OR p_evidence->>'executorId' IS DISTINCT FROM b.executor_id OR p_evidence->'leaseFence' IS DISTINCT FROM live->'leaseFence'
 OR p_evidence->>'policyCommit' IS DISTINCT FROM live->>'policyCommit'
 OR p_fingerprint IS NULL OR p_fingerprint !~ '^[a-f0-9]{64}$'
 THEN RETURN 'conflict'; END IF;
 SELECT fingerprint INTO old_fingerprint FROM sop_native_qa.receipt WHERE event_id=b.event_id;
 IF FOUND THEN RETURN CASE WHEN old_fingerprint=p_fingerprint THEN 'duplicate' ELSE 'conflict' END; END IF;
 INSERT INTO sop_native_qa.receipt(event_id,job_id,fingerprint,evidence) VALUES(b.event_id,b.job_id,p_fingerprint,p_evidence);
 RETURN 'inserted';
END $$;
-- Internal acceptance readback only. Dedicated independent reader role.
CREATE FUNCTION sop_native_qa.read_internal_receipt(p_event text) RETURNS jsonb
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,sop_native_qa AS $$
 SELECT jsonb_build_object('jobId',job_id,'fingerprint',fingerprint)
 FROM sop_native_qa.receipt WHERE event_id=p_event
$$;
-- Actual receiver: independently recheck current credential/binding on read.
CREATE FUNCTION sop_native_qa.read_receiver_receipt(p_event text,p_job text,p_credential text,p_generation integer) RETURNS jsonb
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,sop_native_qa AS $$
 SELECT jsonb_build_object('jobId',r.job_id,'fingerprint',r.fingerprint)
 FROM sop_native_qa.receipt r JOIN sop_native_qa.binding b ON b.job_id=r.job_id AND b.event_id=r.event_id
 JOIN sop_native_qa.credential c ON c.id=b.credential_id
 WHERE r.job_id=p_job AND r.event_id=p_event AND c.id=p_credential AND c.generation=p_generation
 AND c.generation=b.generation AND c.role='receiver' AND c.active AND c.expires_at_ms>sop_native_qa.clock_ms()
$$;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA sop_native_qa FROM PUBLIC;
-- Deployment supervisor may grant only the exact function privileges to roles in
-- this disposable database. Do not issue grants from application code.
