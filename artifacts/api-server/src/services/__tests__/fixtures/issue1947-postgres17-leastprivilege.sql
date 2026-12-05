-- CST-DEV #1947 DISPOSABLE PostgreSQL 17 SECURITY FIXTURE EXTENSION ONLY.
-- Apply ONLY after issue1947-postgres17-disposable.sql inside a temporary
-- network-none PostgreSQL server with database qa_issue1947.
-- This file is NOT an application migration or a production role grant.
\set ON_ERROR_STOP on
DO $$
BEGIN
 IF current_database() <> 'qa_issue1947' OR inet_server_addr() IS NOT NULL THEN
   RAISE EXCEPTION 'DISPOSABLE_ONLY_NO_NETWORK_REQUIRED';
 END IF;
END $$;

CREATE ROLE qa_issue1947_signer NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS;
CREATE ROLE qa_issue1947_caller NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS;

GRANT USAGE ON SCHEMA qa_issue1947 TO qa_issue1947_signer, qa_issue1947_caller;
GRANT SELECT, INSERT, UPDATE ON qa_issue1947.nonces TO qa_issue1947_signer;
GRANT INSERT ON qa_issue1947.intent_events TO qa_issue1947_signer;
GRANT USAGE ON SEQUENCE qa_issue1947.intent_events_event_id_seq TO qa_issue1947_signer;

-- Explicitly constrain the signer to this test's Owner and review namespace.
-- FORCE ROW LEVEL SECURITY was applied to BOTH tables in the base fixture.
CREATE POLICY qa_nonce_select ON qa_issue1947.nonces
 FOR SELECT TO qa_issue1947_signer
 USING (owner_id = 1001 AND review_id LIKE 'issue1947-%');
CREATE POLICY qa_nonce_insert ON qa_issue1947.nonces
 FOR INSERT TO qa_issue1947_signer
 WITH CHECK (owner_id = 1001 AND review_id LIKE 'issue1947-%');
CREATE POLICY qa_nonce_update ON qa_issue1947.nonces
 FOR UPDATE TO qa_issue1947_signer
 USING (owner_id = 1001 AND review_id LIKE 'issue1947-%')
 WITH CHECK (owner_id = 1001 AND review_id LIKE 'issue1947-%');
CREATE POLICY qa_intent_insert ON qa_issue1947.intent_events
 FOR INSERT TO qa_issue1947_signer
 WITH CHECK (owner_id = 1001 AND action = 'DRAFT_INTENT_ONLY'
             AND review_id LIKE 'issue1947-%');

-- The caller has NO DML rights and only obtains EXECUTE privilege on
-- TWO reviewed stored functions. Only this local fixture grants the function
-- owner's narrow DML authority; it never grants postgres superuser to caller.
ALTER FUNCTION qa_issue1947.issue_nonce(text,integer,text,text,text,timestamptz)
 OWNER TO qa_issue1947_signer;
ALTER FUNCTION qa_issue1947.consume_nonce(text,integer,text,text,text,boolean,integer)
 OWNER TO qa_issue1947_signer;

ALTER FUNCTION qa_issue1947.issue_nonce(text,integer,text,text,text,timestamptz)
 SECURITY DEFINER;
ALTER FUNCTION qa_issue1947.consume_nonce(text,integer,text,text,text,boolean,integer)
 SECURITY DEFINER;

ALTER FUNCTION qa_issue1947.issue_nonce(text,integer,text,text,text,timestamptz)
 SET search_path = pg_catalog, qa_issue1947;
ALTER FUNCTION qa_issue1947.consume_nonce(text,integer,text,text,text,boolean,integer)
 SET search_path = pg_catalog, qa_issue1947;

REVOKE ALL ON ALL FUNCTIONS IN SCHEMA qa_issue1947 FROM PUBLIC;
GRANT EXECUTE ON FUNCTION
 qa_issue1947.issue_nonce(text,integer,text,text,text,timestamptz)
 TO qa_issue1947_caller;
GRANT EXECUTE ON FUNCTION
 qa_issue1947.consume_nonce(text,integer,text,text,text,boolean,integer)
 TO qa_issue1947_caller;

-- No direct SELECT, INSERT, UPDATE, DELETE on nonce or intent tables.
-- A future real application signer requires separate DBA & Owner approval.
