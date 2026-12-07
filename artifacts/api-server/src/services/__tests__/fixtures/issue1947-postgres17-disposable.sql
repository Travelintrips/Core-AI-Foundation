-- CST-DEV Issue #1947: disposable PostgreSQL 17 QA FIXTURE ONLY.
-- NEVER apply to Supabase CST-DEV / PROD. Not a migration.
-- Requires database qa_issue1947 over a local UNIX socket, with a disposable
-- Docker network-none, tmpfs-backed, auto-removed container.
-- Has NO application Owner approval route, no production grant, no worker action.
\set ON_ERROR_STOP on
DO $$
BEGIN
 IF current_database() <> 'qa_issue1947' OR inet_server_addr() IS NOT NULL THEN
   RAISE EXCEPTION 'DISPOSABLE_ONLY_NO_NETWORK_REQUIRED';
 END IF;
END $$;
CREATE SCHEMA qa_issue1947;
CREATE ROLE qa_issue1947_noaccess NOLOGIN;
CREATE TABLE qa_issue1947.nonces(
 review_id text PRIMARY KEY,
 owner_id integer NOT NULL,
 nonce_sha256 text NOT NULL UNIQUE CHECK(nonce_sha256 ~ '^[0-9a-f]{64}$'),
 session_sha256 text NOT NULL CHECK(session_sha256 ~ '^[0-9a-f]{64}$'),
 binding_sha256 text NOT NULL CHECK(binding_sha256 ~ '^[0-9a-f]{64}$'),
 state text NOT NULL CHECK(state IN ('PENDING','CONSUMED','INVALIDATED')),
 expires_at timestamptz NOT NULL
);
CREATE TABLE qa_issue1947.intent_events(
 event_id bigserial PRIMARY KEY,
 review_id text NOT NULL UNIQUE REFERENCES qa_issue1947.nonces(review_id),
 nonce_sha256 text NOT NULL UNIQUE,
 owner_id integer NOT NULL,
 action text NOT NULL DEFAULT 'DRAFT_INTENT_ONLY'
   CHECK(action='DRAFT_INTENT_ONLY'),
 captured_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
ALTER TABLE qa_issue1947.nonces ENABLE ROW LEVEL SECURITY;
ALTER TABLE qa_issue1947.nonces FORCE ROW LEVEL SECURITY;
ALTER TABLE qa_issue1947.intent_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE qa_issue1947.intent_events FORCE ROW LEVEL SECURITY;
REVOKE ALL ON SCHEMA qa_issue1947 FROM PUBLIC;
REVOKE ALL ON ALL TABLES IN SCHEMA qa_issue1947 FROM PUBLIC;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA qa_issue1947 FROM PUBLIC;

CREATE OR REPLACE FUNCTION qa_issue1947.issue_nonce(
 p_review_id text, p_owner_id integer,
 p_nonce text, p_session text, p_binding text,
 p_expiry timestamptz
) RETURNS text LANGUAGE plpgsql SECURITY INVOKER AS $$
BEGIN
 IF current_database() <> 'qa_issue1947' THEN RAISE EXCEPTION 'FIXTURE_ONLY'; END IF;
 IF p_review_id !~ '^issue1947-[a-z0-9-]{3,55}$'
    OR p_owner_id <= 0
    OR p_nonce !~ '^[0-9a-f]{64}$'
    OR p_session !~ '^[0-9a-f]{64}$'
    OR p_binding !~ '^[0-9a-f]{64}$'
    OR p_expiry <= clock_timestamp()
    OR p_expiry > clock_timestamp() + interval '90 seconds'
 THEN RETURN 'SCOPE_OR_EXPIRY_INVALID'; END IF;
 INSERT INTO qa_issue1947.nonces(review_id,owner_id,nonce_sha256,session_sha256,binding_sha256,state,expires_at)
 VALUES(p_review_id,p_owner_id,p_nonce,p_session,p_binding,'PENDING',p_expiry)
 ON CONFLICT(review_id) DO UPDATE
 SET owner_id=EXCLUDED.owner_id,nonce_sha256=EXCLUDED.nonce_sha256,
     session_sha256=EXCLUDED.session_sha256,
     binding_sha256=EXCLUDED.binding_sha256,expires_at=EXCLUDED.expires_at,state='PENDING'
 WHERE qa_issue1947.nonces.state='PENDING';
 IF NOT FOUND THEN RETURN 'ALREADY_FINAL'; END IF;
 RETURN 'ISSUED';
END
$$;

CREATE OR REPLACE FUNCTION qa_issue1947.consume_nonce(
 p_review_id text, p_owner_id integer,
 p_nonce text,p_session text,p_binding text,
 p_fail_audit boolean DEFAULT false,
 p_hold_ms integer DEFAULT 0
) RETURNS text LANGUAGE plpgsql SECURITY INVOKER AS $$
DECLARE v qa_issue1947.nonces%ROWTYPE;
BEGIN
 IF current_database() <> 'qa_issue1947' THEN RAISE EXCEPTION 'FIXTURE_ONLY'; END IF;
 IF p_hold_ms < 0 OR p_hold_ms > 2000 THEN RETURN 'INVALID_TEST_HOLD'; END IF;
 SELECT * INTO v FROM qa_issue1947.nonces
 WHERE review_id=p_review_id FOR UPDATE;
 IF NOT FOUND OR v.state <> 'PENDING' OR v.expires_at <= clock_timestamp()
 THEN RETURN 'EXPIRED_OR_REPLAYED'; END IF;
 IF v.owner_id <> p_owner_id OR v.nonce_sha256 <> p_nonce
    OR v.session_sha256 <> p_session OR v.binding_sha256 <> p_binding
 THEN
    UPDATE qa_issue1947.nonces SET state='INVALIDATED'
    WHERE review_id=p_review_id AND state='PENDING';
    RETURN 'BINDING_MISMATCH';
 END IF;
 UPDATE qa_issue1947.nonces SET state='CONSUMED'
 WHERE review_id=p_review_id AND state='PENDING';
 IF p_hold_ms > 0 THEN PERFORM pg_sleep(p_hold_ms::numeric / 1000); END IF;
 IF p_fail_audit THEN RAISE EXCEPTION 'SIMULATED_ATOMIC_AUDIT_INSERT_FAILURE'; END IF;
 INSERT INTO qa_issue1947.intent_events(review_id,nonce_sha256,owner_id)
 VALUES(p_review_id,p_nonce,p_owner_id);
 RETURN 'DRAFT_INTENT_CAPTURED';
END
$$;

REVOKE ALL ON ALL FUNCTIONS IN SCHEMA qa_issue1947 FROM PUBLIC;
