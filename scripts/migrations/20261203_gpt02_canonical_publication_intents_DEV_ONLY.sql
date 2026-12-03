-- SOURCE-ONLY / CST-DEV / issue #1782. Review and apply only through the
-- existing authorized migration path for project xssrfshdrtdfupgqwfdw.
-- This file does not enable the publication feature or execute a publication.
-- The API must authenticate the current Owner, revalidate the active credential,
-- signed receipt, current public-key pins and fresh ACK before every operation.
-- SQL constraints preserve a consumed intent; they do not verify signatures.
BEGIN;

DO $guard$
DECLARE
  runtime_oid oid;
BEGIN
  SELECT oid INTO runtime_oid FROM pg_catalog.pg_roles
   WHERE rolname = 'aicore_dev_runtime' AND NOT rolsuper AND NOT rolbypassrls;
  IF runtime_oid IS NULL THEN
    RAISE EXCEPTION 'GPT02_CANONICAL_RUNTIME_ROLE_UNSAFE_OR_MISSING';
  END IF;
  IF pg_catalog.to_regclass('ai_platform.gpt02_canonical_publication_intents') IS NOT NULL
     OR pg_catalog.to_regprocedure('ai_platform.gpt02_canonical_publication_intent_guard()') IS NOT NULL
     OR EXISTS (
       SELECT 1 FROM pg_catalog.pg_policies
        WHERE schemaname = 'ai_platform' AND tablename = 'ai_audit_logs'
          AND policyname = 'gpt02_canonical_issuance_select_20261203'
     ) THEN
    RAISE EXCEPTION 'GPT02_CANONICAL_MIGRATION_OBJECT_ALREADY_EXISTS';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'ai_platform' AND c.relname = 'ai_audit_logs'
      AND c.relrowsecurity AND (c.relowner <> runtime_oid OR c.relforcerowsecurity)
  ) OR NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_policies
    WHERE schemaname = 'ai_platform' AND tablename = 'ai_audit_logs'
      AND policyname = 'ai_audit_logs_dev_runtime_insert'
      AND cmd = 'INSERT' AND 'aicore_dev_runtime' = ANY (roles)
  ) THEN
    RAISE EXCEPTION 'GPT02_CANONICAL_EXPECTED_AUDIT_RLS_MISSING';
  END IF;
  -- Existing audit privileges are prerequisites, not repaired or expanded here.
  IF NOT pg_catalog.has_table_privilege('aicore_dev_runtime', 'ai_platform.ai_audit_logs', 'SELECT')
     OR NOT pg_catalog.has_table_privilege('aicore_dev_runtime', 'ai_platform.ai_audit_logs', 'INSERT')
     OR pg_catalog.has_table_privilege('aicore_dev_runtime', 'ai_platform.ai_audit_logs', 'UPDATE,DELETE,TRUNCATE')
  THEN
    RAISE EXCEPTION 'GPT02_CANONICAL_AUDIT_PRIVILEGES_UNEXPECTED';
  END IF;
END
$guard$;

CREATE TABLE ai_platform.gpt02_canonical_publication_intents (
  id uuid PRIMARY KEY,
  version integer NOT NULL DEFAULT 1 CHECK (version = 1),
  scope text NOT NULL CHECK (scope = 'GPT02_CANONICAL_WORKER_PUBLICATION_CST_DEV'),
  environment text NOT NULL CHECK (environment = 'development'),
  project_id text NOT NULL CHECK (project_id = 'xssrfshdrtdfupgqwfdw'),
  principal text NOT NULL CHECK (principal = 'openclaw-vps-main'),
  canonical_path text NOT NULL CHECK (
    canonical_path = '/run/credentials/gpt02-reader-custody/worker-attestation.json'
  ),
  owner_id integer NOT NULL REFERENCES ai_platform.internal_users(id) ON DELETE RESTRICT,
  credential_id uuid NOT NULL REFERENCES ai_platform.ai_agent_service_tokens(id) ON DELETE RESTRICT,
  credential_binding text NOT NULL CHECK (credential_binding ~ '^[0-9a-f]{64}$'),
  nonce text NOT NULL CHECK (nonce ~ '^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$'),
  digest text NOT NULL CHECK (digest ~ '^[0-9a-f]{64}$'),
  envelope jsonb NOT NULL CHECK (
    pg_catalog.jsonb_typeof(envelope) = 'object'
    AND envelope ? 'receipt' AND envelope ? 'signature'
    AND (envelope - 'receipt' - 'signature') = '{}'::jsonb
    AND pg_catalog.jsonb_typeof(envelope->'receipt') = 'object'
    AND pg_catalog.jsonb_typeof(envelope->'signature') = 'string'
    AND pg_catalog.length(envelope->>'signature') BETWEEN 1 AND 512
    AND pg_catalog.octet_length(envelope::text) <= 16384
  ),
  issuance_audit_id integer NOT NULL REFERENCES ai_platform.ai_audit_logs(id) ON DELETE RESTRICT,
  ack_verified_at bigint NOT NULL,
  authorized_at bigint NOT NULL,
  expires_at bigint NOT NULL,
  state text NOT NULL CHECK (state IN ('AUTHORIZED', 'CLAIMED', 'VERIFIED')),
  claim_id uuid UNIQUE,
  claimed_at bigint,
  verified_at bigint,
  -- Permanent across all states and expiry. Never recycle a consumed nonce.
  CONSTRAINT gpt02_canonical_credential_nonce_once UNIQUE (credential_id, nonce),
  CONSTRAINT gpt02_canonical_bounded_fresh_authorization CHECK (
    ack_verified_at >= 0
    AND authorized_at >= ack_verified_at
    AND authorized_at - ack_verified_at <= 60000
    AND expires_at > authorized_at
    AND expires_at - authorized_at <= 60000
    AND expires_at - ack_verified_at <= 60000
    AND expires_at <= 9007199254740991
  ),
  CONSTRAINT gpt02_canonical_envelope_binding CHECK ((
    ((envelope->'receipt') - ARRAY['audience', 'project', 'scope', 'principal', 'service',
      'credentialId', 'credentialBinding', 'issuer', 'nonce', 'notBefore', 'expiresAt']) = '{}'::jsonb
    AND envelope->'receipt'->>'audience' = 'CST-DEV/GPT02/READER-CUSTODY/WORKER-ATTESTATION/v2'
    AND envelope->'receipt'->>'project' = project_id
    AND envelope->'receipt'->>'scope' = 'GPT02_READER_CREDENTIAL_CUSTODY_CST_DEV'
    AND envelope->'receipt'->>'principal' = principal
    AND envelope->'receipt'->>'service' = 'openclaw-vps-dev-consumer'
    AND envelope->'receipt'->>'issuer' = 'CST_DEV_AGENT_CREDENTIAL_ADMIN'
    AND envelope->'receipt'->>'credentialId' = credential_id::text
    AND envelope->'receipt'->>'credentialBinding' = credential_binding
    AND envelope->'receipt'->>'nonce' = nonce
    AND pg_catalog.jsonb_typeof(envelope->'receipt'->'notBefore') = 'number'
    AND pg_catalog.jsonb_typeof(envelope->'receipt'->'expiresAt') = 'number'
    AND (envelope->'receipt'->>'notBefore')::bigint >= 0
    AND (envelope->'receipt'->>'notBefore')::bigint <= authorized_at
    AND (envelope->'receipt'->>'expiresAt')::bigint <= 9007199254740991
    AND (envelope->'receipt'->>'expiresAt')::bigint
      - (envelope->'receipt'->>'notBefore')::bigint BETWEEN 1 AND 3600000
    AND expires_at <= (envelope->'receipt'->>'expiresAt')::bigint
  ) IS TRUE),
  CONSTRAINT gpt02_canonical_state_fields CHECK (
    (state = 'AUTHORIZED' AND claim_id IS NULL AND claimed_at IS NULL AND verified_at IS NULL)
    OR (state = 'CLAIMED' AND claim_id IS NOT NULL AND claimed_at IS NOT NULL
        AND claimed_at >= authorized_at AND claimed_at < expires_at AND verified_at IS NULL)
    OR (state = 'VERIFIED' AND claim_id IS NOT NULL AND claimed_at IS NOT NULL
        AND claimed_at >= authorized_at AND claimed_at < expires_at AND verified_at IS NOT NULL
        AND verified_at >= claimed_at AND verified_at < expires_at)
  )
);

CREATE INDEX gpt02_canonical_owner_idx
  ON ai_platform.gpt02_canonical_publication_intents(owner_id);
CREATE INDEX gpt02_canonical_issuance_audit_idx
  ON ai_platform.gpt02_canonical_publication_intents(issuance_audit_id);

ALTER TABLE ai_platform.gpt02_canonical_publication_intents ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_platform.gpt02_canonical_publication_intents FORCE ROW LEVEL SECURITY;

-- A separate, narrowly scoped policy. Do not modify the existing audit INSERT
-- policy or unrelated audit SELECT policies, and do not add an audit-table grant.
CREATE POLICY gpt02_canonical_issuance_select_20261203
  ON ai_platform.ai_audit_logs
  FOR SELECT TO aicore_dev_runtime
  USING (
    module = 'gpt02_reader_custody'
    AND action = 'issue_worker_custody_attestation'
    AND resource_type = 'ai_agent_service_token'
    AND resource_id IS NOT NULL
    AND actor_type = 'internal_user' AND actor_id IS NOT NULL
    AND status = 'success'
    AND details->>'audience' = 'CST-DEV/GPT02/READER-CUSTODY/WORKER-ATTESTATION/v2'
    AND details->>'project' = 'xssrfshdrtdfupgqwfdw'
    AND details->>'scope' = 'GPT02_READER_CREDENTIAL_CUSTODY_CST_DEV'
    AND details->>'principal' = 'openclaw-vps-main'
    AND details->>'service' = 'openclaw-vps-dev-consumer'
    AND details->>'delivery' = 'publisher_handoff_requested'
    AND details->'activeProofPublished' = 'false'::jsonb
  );

CREATE FUNCTION ai_platform.gpt02_canonical_publication_intent_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path TO pg_catalog
AS $function$
DECLARE
  now_ms bigint := floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint;
BEGIN
  IF TG_OP = 'DELETE' OR TG_OP = 'TRUNCATE' THEN
    RAISE EXCEPTION 'GPT02_CANONICAL_INTENT_PERMANENT';
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.state <> 'AUTHORIZED'
       OR NEW.claim_id IS NOT NULL OR NEW.claimed_at IS NOT NULL OR NEW.verified_at IS NOT NULL
       OR NEW.authorized_at > now_ms OR NEW.expires_at <= now_ms
       OR NEW.ack_verified_at > NEW.authorized_at
       OR now_ms - NEW.ack_verified_at > 60000
    THEN
      RAISE EXCEPTION 'GPT02_CANONICAL_AUTHORIZATION_NOT_FRESH';
    END IF;
    -- Ordinary SELECT preserves RLS and cannot re-enter row-locking policy
    -- checks. The application independently verifies cryptographic provenance.
    IF NOT EXISTS (
      SELECT 1 FROM ai_platform.ai_audit_logs a
      WHERE a.id = NEW.issuance_audit_id
        AND a.module = 'gpt02_reader_custody'
        AND a.action = 'issue_worker_custody_attestation'
        AND a.resource_type = 'ai_agent_service_token'
        AND a.resource_id = NEW.credential_id::text
        AND a.actor_type = 'internal_user' AND a.actor_id = NEW.owner_id::text
        AND a.status = 'success'
        AND a.details->>'audience' = 'CST-DEV/GPT02/READER-CUSTODY/WORKER-ATTESTATION/v2'
        AND a.details->>'project' = NEW.project_id
        AND a.details->>'scope' = 'GPT02_READER_CREDENTIAL_CUSTODY_CST_DEV'
        AND a.details->>'principal' = NEW.principal
        AND a.details->>'service' = 'openclaw-vps-dev-consumer'
        AND a.details->>'delivery' = 'publisher_handoff_requested'
        AND a.details->'activeProofPublished' = 'false'::jsonb
        AND a.details->>'credentialBinding' = NEW.credential_binding
        AND a.details->>'workerAttestationSha256' = NEW.digest
        AND a.details->'notBefore' = NEW.envelope->'receipt'->'notBefore'
        AND a.details->'expiresAt' = NEW.envelope->'receipt'->'expiresAt'
    ) THEN
      RAISE EXCEPTION 'GPT02_CANONICAL_ISSUANCE_AUDIT_MISMATCH';
    END IF;
    RETURN NEW;
  END IF;

  IF TG_OP <> 'UPDATE' THEN
    RAISE EXCEPTION 'GPT02_CANONICAL_OPERATION_DENIED';
  END IF;

  IF (to_jsonb(NEW) - ARRAY['state', 'claim_id', 'claimed_at', 'verified_at'])
       IS DISTINCT FROM
     (to_jsonb(OLD) - ARRAY['state', 'claim_id', 'claimed_at', 'verified_at'])
  THEN
    RAISE EXCEPTION 'GPT02_CANONICAL_BINDING_IMMUTABLE';
  END IF;
  IF OLD.expires_at <= now_ms THEN
    RAISE EXCEPTION 'GPT02_CANONICAL_INTENT_EXPIRED';
  END IF;

  IF OLD.state = 'AUTHORIZED' AND NEW.state = 'CLAIMED' THEN
    IF NEW.claim_id IS NULL OR NEW.claimed_at IS NULL OR NEW.verified_at IS NOT NULL
       OR NEW.claimed_at < OLD.authorized_at OR NEW.claimed_at > now_ms
       OR NEW.claimed_at >= OLD.expires_at
    THEN
      RAISE EXCEPTION 'GPT02_CANONICAL_CLAIM_INVALID';
    END IF;
    RETURN NEW;
  END IF;

  IF OLD.state = 'CLAIMED' AND NEW.state = 'VERIFIED' THEN
    IF NEW.claim_id IS DISTINCT FROM OLD.claim_id
       OR NEW.claimed_at IS DISTINCT FROM OLD.claimed_at
       OR NEW.verified_at IS NULL OR NEW.verified_at < OLD.claimed_at
       OR NEW.verified_at > now_ms OR NEW.verified_at >= OLD.expires_at
    THEN
      RAISE EXCEPTION 'GPT02_CANONICAL_READBACK_INVALID';
    END IF;
    RETURN NEW;
  END IF;

  -- There is no reset, retry or unclaim transition after an uncertain write.
  RAISE EXCEPTION 'GPT02_CANONICAL_TRANSITION_DENIED';
END
$function$;

REVOKE ALL ON FUNCTION ai_platform.gpt02_canonical_publication_intent_guard() FROM PUBLIC;
REVOKE ALL ON TABLE ai_platform.gpt02_canonical_publication_intents FROM PUBLIC;

-- Remove any default grants only on these NEW objects. Unknown default grants
-- are rejected by the final guard, rather than changing shared default ACLs.
DO $new_object_acl$
DECLARE role_name text;
BEGIN
  FOR role_name IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE rolname IN ('anon', 'authenticated', 'service_role', 'aicore_dev_runtime')
       OR rolname LIKE 'gpt02_%reader%'
  LOOP
    EXECUTE format('REVOKE ALL ON TABLE ai_platform.gpt02_canonical_publication_intents FROM %I', role_name);
    EXECUTE format('REVOKE ALL ON FUNCTION ai_platform.gpt02_canonical_publication_intent_guard() FROM %I', role_name);
  END LOOP;
END
$new_object_acl$;

CREATE TRIGGER gpt02_canonical_intent_guard
  BEFORE INSERT OR UPDATE OR DELETE
  ON ai_platform.gpt02_canonical_publication_intents
  FOR EACH ROW EXECUTE FUNCTION ai_platform.gpt02_canonical_publication_intent_guard();
CREATE TRIGGER gpt02_canonical_intent_no_truncate
  BEFORE TRUNCATE ON ai_platform.gpt02_canonical_publication_intents
  FOR EACH STATEMENT EXECUTE FUNCTION ai_platform.gpt02_canonical_publication_intent_guard();

CREATE POLICY gpt02_canonical_intent_select
  ON ai_platform.gpt02_canonical_publication_intents
  FOR SELECT TO aicore_dev_runtime
  USING (environment = 'development' AND project_id = 'xssrfshdrtdfupgqwfdw');
CREATE POLICY gpt02_canonical_intent_insert
  ON ai_platform.gpt02_canonical_publication_intents
  FOR INSERT TO aicore_dev_runtime
  WITH CHECK (
    environment = 'development' AND project_id = 'xssrfshdrtdfupgqwfdw'
    AND state = 'AUTHORIZED'
    AND claim_id IS NULL AND claimed_at IS NULL AND verified_at IS NULL
  );
CREATE POLICY gpt02_canonical_intent_transition
  ON ai_platform.gpt02_canonical_publication_intents
  FOR UPDATE TO aicore_dev_runtime
  USING (
    environment = 'development' AND project_id = 'xssrfshdrtdfupgqwfdw'
    -- Locking SELECT also applies this policy. VERIFIED must remain visible
    -- for idempotent readback; the trigger forbids all updates from VERIFIED.
    AND state IN ('AUTHORIZED', 'CLAIMED', 'VERIFIED')
    AND expires_at > floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint
  )
  WITH CHECK (
    environment = 'development' AND project_id = 'xssrfshdrtdfupgqwfdw'
    AND state IN ('CLAIMED', 'VERIFIED')
    AND expires_at > floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint
  );

GRANT SELECT, INSERT ON TABLE ai_platform.gpt02_canonical_publication_intents TO aicore_dev_runtime;
GRANT UPDATE (state, claim_id, claimed_at, verified_at)
  ON TABLE ai_platform.gpt02_canonical_publication_intents TO aicore_dev_runtime;

DO $verify$
DECLARE
  table_oid oid := 'ai_platform.gpt02_canonical_publication_intents'::regclass;
  guard_oid oid := 'ai_platform.gpt02_canonical_publication_intent_guard()'::regprocedure;
  runtime_oid oid := 'aicore_dev_runtime'::regrole;
  role_name text;
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_class c,
      LATERAL pg_catalog.aclexplode(coalesce(c.relacl, pg_catalog.acldefault('r', c.relowner))) a
    WHERE c.oid = table_oid
      AND (c.relowner = runtime_oid
        OR (a.grantee <> c.relowner AND a.grantee <> runtime_oid)
        OR (a.grantee = runtime_oid AND
          (a.privilege_type NOT IN ('SELECT', 'INSERT') OR a.is_grantable)))
  ) OR EXISTS (
    SELECT 1 FROM pg_catalog.pg_proc p,
      LATERAL pg_catalog.aclexplode(coalesce(p.proacl, pg_catalog.acldefault('f', p.proowner))) a
    WHERE p.oid = guard_oid AND (a.grantee <> p.proowner OR p.prosecdef)
  ) THEN
    RAISE EXCEPTION 'GPT02_CANONICAL_NEW_OBJECT_ACL_UNEXPECTED';
  END IF;
  IF pg_catalog.has_table_privilege('aicore_dev_runtime', table_oid, 'UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
     OR pg_catalog.has_function_privilege('aicore_dev_runtime', guard_oid, 'EXECUTE')
  THEN
    RAISE EXCEPTION 'GPT02_CANONICAL_RUNTIME_PRIVILEGES_TOO_BROAD';
  END IF;
  FOR role_name IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE rolname IN ('anon', 'authenticated', 'service_role') OR rolname LIKE 'gpt02_%reader%'
  LOOP
    IF pg_catalog.has_table_privilege(role_name, table_oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
       OR pg_catalog.has_function_privilege(role_name, guard_oid, 'EXECUTE')
    THEN
      RAISE EXCEPTION 'GPT02_CANONICAL_READER_OR_API_ACCESS_DENIED';
    END IF;
  END LOOP;
END
$verify$;

COMMIT;
