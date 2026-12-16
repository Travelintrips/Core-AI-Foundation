-- Inert #1947 design for a fresh, isolated PG17 QA database only.
-- Never import design/Policy B receipts. No signer, importer, release claim,
-- legacy data access, application login or deployment permission is defined.
-- Only a future independently authenticated issuer may supply original bytes.
BEGIN;
SET LOCAL search_path = pg_catalog;
DO $guard$
BEGIN
  IF current_database() <> 'cst_issue1947_ledger_fixture'
     OR current_user <> 'postgres'
     OR current_setting('server_version_num')::integer / 10000 <> 17
     OR inet_server_addr() IS NOT NULL OR inet_client_addr() IS NOT NULL
     OR EXISTS (SELECT FROM pg_namespace WHERE nspname NOT LIKE 'pg_%'
                AND nspname NOT IN ('public','information_schema'))
     OR EXISTS (SELECT FROM pg_class WHERE relnamespace = 'public'::regnamespace)
  THEN RAISE EXCEPTION 'Expected empty runner-local Issue 1947 ledger fixture';
  END IF;
END
$guard$;

CREATE SCHEMA cst_dev_release_1947_store;
CREATE SCHEMA cst_dev_release_1947;
REVOKE ALL ON SCHEMA cst_dev_release_1947_store, cst_dev_release_1947 FROM PUBLIC;

-- Store the actual receipt, never regenerate or sign one from a decision.
-- claims is a checked index over those bytes. The #2014 provider also requires
-- canonical bytes, pinned issuers, independent signatures and an exact grant.
CREATE TABLE cst_dev_release_1947_store.receipts (
    payload bytea NOT NULL CHECK (octet_length(payload) BETWEEN 1 AND 4096),
    claims jsonb NOT NULL,
    receipt_sha256 text GENERATED ALWAYS AS (encode(sha256(payload),'hex')) STORED PRIMARY KEY,
    receipt_id text GENERATED ALWAYS AS (claims->>'receipt_id') STORED NOT NULL UNIQUE,
    channel text GENERATED ALWAYS AS (
        CASE claims->>'kind'
          WHEN 'CST_DEV_ISSUE1947_STAGE2_RELEASE_REVIEW_V1' THEN 'stage2'
          WHEN 'CST_DEV_ISSUE1947_OWNER_RELEASE_INTENT_V1' THEN 'owner'
        END) STORED NOT NULL,
    issuer text GENERATED ALWAYS AS (claims->>'issuer') STORED NOT NULL,
    issued_at bigint GENERATED ALWAYS AS ((claims->>'issued_at')::bigint) STORED NOT NULL,
    expires_at bigint GENERATED ALWAYS AS ((claims->>'expires_at')::bigint) STORED NOT NULL,
    release_scope jsonb GENERATED ALWAYS AS (claims->'release') STORED NOT NULL,
    stage2_receipt_sha256 text GENERATED ALWAYS AS (claims->>'stage2_receipt_sha256') STORED
        REFERENCES cst_dev_release_1947_store.receipts (receipt_sha256),
    CHECK (convert_from(payload, 'UTF8') IS JSON OBJECT WITH UNIQUE KEYS),
    CHECK (convert_from(payload, 'UTF8')::jsonb = claims),
    CHECK (receipt_id ~ '^[0-9a-f]{32}$' AND receipt_id <> repeat('0',32)),
    CHECK (issuer ~ '^[a-zA-Z0-9_-]{3,64}$'),
    CHECK (issued_at > 0 AND expires_at > issued_at AND expires_at - issued_at <= 900),
    CHECK ((claims = jsonb_build_object(
        'repository','Travelintrips/Core-AI-Foundation','environment','development',
        'project','xssrfshdrtdfupgqwfdw','release',release_scope,'issuer',issuer,
        'receipt_id',receipt_id,'issued_at',issued_at,'expires_at',expires_at,
        'kind',claims->>'kind') ||
        CASE channel
          WHEN 'stage2' THEN jsonb_build_object(
              'decision','APPROVED_DEV_RELEASE_REVIEW_ONLY',
              'reviewer_report_sha256',claims->>'reviewer_report_sha256')
          WHEN 'owner' THEN jsonb_build_object(
              'decision','APPROVE_DEV_SOURCE_RELEASE_ONLY',
              'method','CST_HUB_GOOGLE_SUPERADMIN_EMAIL_OTP',
              'owner_id',(claims->>'owner_id')::bigint,
              'stage2_receipt_sha256',stage2_receipt_sha256)
        END) IS TRUE),
    CHECK ((CASE channel
        WHEN 'stage2' THEN (claims->>'reviewer_report_sha256') ~ '^[0-9a-f]{64}$'
                           AND (claims->>'reviewer_report_sha256') <> repeat('0',64)
        WHEN 'owner' THEN (claims->>'owner_id')::bigint BETWEEN 1 AND 9007199254740991
                          AND stage2_receipt_sha256 IS NOT NULL
    END) IS TRUE),
    CHECK ((release_scope = jsonb_build_object(
        'baseline_sha',release_scope->>'baseline_sha','source_sha',release_scope->>'source_sha',
        'merge_base_parent',release_scope->>'merge_base_parent',
        'pr_head_sha',release_scope->>'pr_head_sha','tree_sha',release_scope->>'tree_sha',
        'bundle_sha256',release_scope->>'bundle_sha256',
        'inventory_sha256',release_scope->>'inventory_sha256')
        AND release_scope->>'baseline_sha' ~ '^[0-9a-f]{40}$'
        AND release_scope->>'source_sha' ~ '^[0-9a-f]{40}$'
        AND release_scope->>'merge_base_parent' ~ '^[0-9a-f]{40}$'
        AND release_scope->>'pr_head_sha' ~ '^[0-9a-f]{40}$'
        AND release_scope->>'tree_sha' ~ '^[0-9a-f]{40}$'
        AND release_scope->>'bundle_sha256' ~ '^[0-9a-f]{64}$'
        AND release_scope->>'inventory_sha256' ~ '^[0-9a-f]{64}$') IS TRUE)
);
CREATE INDEX owner_stage_link ON cst_dev_release_1947_store.receipts (stage2_receipt_sha256)
    WHERE stage2_receipt_sha256 IS NOT NULL;

-- One terminal event per digest. There is no "reactivate" event or mutable
-- current-state flag. No role is provisioned to write real decisions/events.
CREATE TABLE cst_dev_release_1947_store.terminal_events (
    receipt_sha256 text PRIMARY KEY REFERENCES cst_dev_release_1947_store.receipts,
    event_kind text NOT NULL CHECK (event_kind IN ('REVOKED','SPENT')),
    recorded_at timestamptz NOT NULL DEFAULT statement_timestamp()
);

CREATE ROLE fixture_ledger_projection NOLOGIN NOINHERIT NOBYPASSRLS;
REVOKE ALL ON ALL TABLES IN SCHEMA cst_dev_release_1947_store FROM PUBLIC;
ALTER TABLE cst_dev_release_1947_store.receipts ENABLE ROW LEVEL SECURITY;
ALTER TABLE cst_dev_release_1947_store.receipts FORCE ROW LEVEL SECURITY;
ALTER TABLE cst_dev_release_1947_store.terminal_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE cst_dev_release_1947_store.terminal_events FORCE ROW LEVEL SECURITY;
CREATE POLICY projection_read ON cst_dev_release_1947_store.receipts
    FOR SELECT TO fixture_ledger_projection USING (true);
CREATE POLICY projection_read ON cst_dev_release_1947_store.terminal_events
    FOR SELECT TO fixture_ledger_projection USING (true);
GRANT USAGE, CREATE ON SCHEMA cst_dev_release_1947_store TO fixture_ledger_projection;
GRANT SELECT ON cst_dev_release_1947_store.receipts,
                cst_dev_release_1947_store.terminal_events TO fixture_ledger_projection;

-- The inner barrier runs with a non-owner, non-login role under forced RLS.
-- CURRENT_USER still identifies the calling reader. Only metadata for the
-- referenced Stage 2 row is needed when checking an Owner receipt.
SET LOCAL ROLE fixture_ledger_projection;
CREATE VIEW cst_dev_release_1947_store.eligible WITH (security_barrier=true) AS
-- begin eligible
SELECT r.receipt_sha256, r.channel, r.receipt_id, r.issuer, r.issued_at,
       r.release_scope, r.stage2_receipt_sha256,
       CASE WHEN (CURRENT_USER = 'fixture_ledger_owner' AND r.channel = 'owner')
                 OR (CURRENT_USER = 'fixture_ledger_stage' AND r.channel = 'stage2')
            THEN r.payload END AS payload
FROM cst_dev_release_1947_store.receipts AS r
WHERE r.issued_at <= EXTRACT(EPOCH FROM statement_timestamp())
  AND r.expires_at > EXTRACT(EPOCH FROM statement_timestamp())
  AND NOT EXISTS (SELECT 1 FROM cst_dev_release_1947_store.terminal_events AS t
                  WHERE t.receipt_sha256 = r.receipt_sha256);
-- end eligible
RESET ROLE;
REVOKE CREATE ON SCHEMA cst_dev_release_1947_store FROM fixture_ledger_projection;

CREATE VIEW cst_dev_release_1947.stage2_receipts
    WITH (security_invoker=true, security_barrier=true) AS
-- begin stage2_receipts
SELECT receipt_sha256, payload, 'CURRENT_UNSPENT' AS state
FROM cst_dev_release_1947_store.eligible
WHERE channel = 'stage2' AND payload IS NOT NULL;
-- end stage2_receipts

CREATE VIEW cst_dev_release_1947.owner_receipts
    WITH (security_invoker=true, security_barrier=true) AS
-- begin owner_receipts
SELECT o.receipt_sha256, o.payload, 'CURRENT_UNSPENT' AS state
FROM cst_dev_release_1947_store.eligible AS o
JOIN cst_dev_release_1947_store.eligible AS s
  ON s.receipt_sha256 = o.stage2_receipt_sha256 AND s.channel = 'stage2'
 AND s.release_scope = o.release_scope AND s.issued_at <= o.issued_at
 AND s.receipt_id <> o.receipt_id AND lower(s.issuer) <> lower(o.issuer)
WHERE o.channel = 'owner' AND o.payload IS NOT NULL;
-- end owner_receipts

-- The invoker views have resolved the private relation at creation time.
-- Readers cannot resolve the private schema, inspect base tables or perform DML.
REVOKE ALL ON ALL TABLES IN SCHEMA cst_dev_release_1947 FROM PUBLIC;
REVOKE ALL ON cst_dev_release_1947_store.eligible FROM PUBLIC;
GRANT SELECT ON cst_dev_release_1947_store.eligible TO fixture_ledger_stage, fixture_ledger_owner;
GRANT USAGE ON SCHEMA cst_dev_release_1947 TO fixture_ledger_stage, fixture_ledger_owner;
GRANT SELECT ON cst_dev_release_1947.stage2_receipts TO fixture_ledger_stage;
GRANT SELECT ON cst_dev_release_1947.owner_receipts TO fixture_ledger_owner;
COMMIT;
