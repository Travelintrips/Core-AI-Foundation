-- READ ONLY: bounded catalog evidence, not service/timer or target-host proof.
-- The channel must independently verify CST-DEV xssrfshdrtdfupgqwfdw and TLS.
-- Password presence is a boolean; it DOES NOT prove verifier preservation.
-- Preservation is proved by the stage transaction's before/after fingerprint.
BEGIN READ ONLY;
SET LOCAL statement_timeout = '8s';
SET LOCAL search_path = pg_catalog, pg_temp;
SELECT pg_stat_clear_snapshot();
WITH expected(signature,body_sha256,owner_name,acl) AS (VALUES
 ('gpt02_relock_audit.relock_expired_phase_a()',
  '8096abe5059324231ac844d32f0677d343ab3f17278b02c188dd106a979cf011',
  'postgres','{postgres=X/postgres,dev_gpt02_relock_executor=X/postgres}'),
 ('gpt02_relock_audit.relock_expired_phase_b()',
  'be41e64b93ccbc3b47bb9101dd5b5775b374f4d79872b9fd2a9ccbb4cb5dc29f',
  'postgres','{postgres=X/postgres,dev_gpt02_relock_executor=X/postgres}'),
 ('gpt02_relock_audit.relock_reader_phase_a()',
  '93ac52db510517d521d49bab16e4ebd3c2b6428778f2c47a64c55ceedb4c0e84',
  'postgres','{postgres=X/postgres,dev_gpt02_relock_executor=X/postgres}'),
 ('gpt02_relock_audit.relock_reader_phase_b()',
  'f2ebe4c346b31c3512b42863273cbdc9575c88f243075189b6335f4502054ef8',
  'postgres','{postgres=X/postgres,dev_gpt02_relock_executor=X/postgres}'),
 ('gpt02_private.revoke_expired_scoped_reader_grants(name)',
  '35bd8991b2852339422ee50d49b51dc16ef58dc9fc54976f3b8041fdcd0bec90',
  'gpt02_store_owner','{gpt02_store_owner=X/gpt02_store_owner,postgres=X/gpt02_store_owner}')
), pins AS (
 SELECT e.signature,
   COALESCE(encode(sha256(convert_to(p.prosrc,'UTF8')),'hex')=e.body_sha256,false) AS source_matches,
   COALESCE(pg_get_userbyid(p.proowner)=e.owner_name,false) AS owner_matches,
   COALESCE(p.proacl=e.acl::aclitem[],false) AS acl_matches,
   COALESCE(p.prokind='f' AND p.prosecdef AND p.provolatile='v' AND l.lanname='plpgsql'
     AND p.proconfig=ARRAY['search_path=pg_catalog, pg_temp'],false) AS settings_match
 FROM expected e LEFT JOIN pg_proc p ON p.oid=to_regprocedure(e.signature)
 LEFT JOIN pg_language l ON l.oid=p.prolang
), executor AS (
 SELECT r.oid,r.rolcanlogin,r.rolconnlimit,r.rolpassword IS NOT NULL AS password_present,
   r.oid IS NOT NULL AS role_exists,
   COALESCE(NOT r.rolsuper AND NOT r.rolinherit AND NOT r.rolcreatedb
     AND NOT r.rolcreaterole AND NOT r.rolreplication AND NOT r.rolbypassrls,false) AS low_privilege,
   COALESCE(has_schema_privilege(r.oid,to_regnamespace('gpt02_relock_audit'),'USAGE'),false) AS audit_usage,
   COALESCE(has_schema_privilege(r.oid,to_regnamespace('gpt02_private'),'USAGE'),false) AS private_usage,
   COALESCE(has_function_privilege(r.oid,
     to_regprocedure('gpt02_private.revoke_expired_scoped_reader_grants(name)'),'EXECUTE'),false) AS helper_execute
 FROM (VALUES('dev_gpt02_relock_executor')) wanted(name)
 LEFT JOIN pg_authid r ON r.rolname=wanted.name
), memberships AS (
 SELECT (SELECT count(*) FROM pg_auth_members m WHERE m.member=e.oid) AS outgoing,
   (SELECT count(*) FROM pg_auth_members m WHERE m.roleid=e.oid) AS incoming,
   EXISTS(SELECT 1 FROM pg_auth_members m WHERE m.roleid=e.oid AND m.member='postgres'::regrole
     AND m.admin_option AND NOT m.inherit_option AND NOT m.set_option) AS creator_shape
 FROM executor e
), protected AS (
 SELECT count(r.oid) AS found_count,
   count(*) FILTER(WHERE r.oid IS NOT NULL AND NOT r.rolcanlogin AND r.rolconnlimit=0
     AND NOT r.rolsuper AND NOT r.rolinherit AND NOT r.rolcreatedb AND NOT r.rolcreaterole
     AND NOT r.rolreplication AND NOT r.rolbypassrls
     AND CASE WHEN wanted.name='dev_gpt02_relock_catalog_auditor'
       THEN r.rolpassword IS NOT NULL ELSE r.rolpassword IS NULL END) AS locked_baseline_count,
   COALESCE(bool_or(wanted.name='dev_gpt02_relock_catalog_auditor' AND r.rolpassword IS NOT NULL),false)
     AS auditor_password_present
 FROM (VALUES('dev_gpt02_relock_catalog_auditor'),('dev_gpt02_attestor_evidence'),
   ('dev_gpt02_issuer_evidence'),('gpt02_issuer_evidence_reader')) wanted(name)
 LEFT JOIN pg_authid r ON r.rolname=wanted.name
), windows AS (
 SELECT (SELECT count(*) FROM gpt02_relock_audit.writer_issuance_watchdog WHERE cleaned_at IS NULL) AS writer_pending,
   (SELECT count(*) FROM gpt02_relock_audit.writer_issuance_watchdog
     WHERE cleaned_at IS NULL AND expires_at<=clock_timestamp()) AS writer_expired_pending,
   (SELECT count(*) FROM gpt02_relock_audit.reader_issuance_watchdog WHERE cleaned_at IS NULL) AS reader_pending,
   (SELECT count(*) FROM gpt02_relock_audit.reader_issuance_watchdog
     WHERE cleaned_at IS NULL AND expires_at<=clock_timestamp()) AS reader_expired_pending,
   (SELECT count(DISTINCT r.oid) FROM gpt02_relock_audit.reader_issuance_watchdog w
     JOIN pg_authid r ON r.rolname=w.role_name WHERE w.expires_at<=clock_timestamp()
       AND (r.rolcanlogin OR r.rolconnlimit<>0 OR r.rolpassword IS NOT NULL)) AS expired_reader_roles_unlocked,
   (SELECT count(DISTINCT r.oid) FROM gpt02_relock_audit.reader_issuance_watchdog w
     JOIN pg_roles r ON r.rolname=w.role_name WHERE w.expires_at<=clock_timestamp()
       AND (has_schema_privilege(r.oid,to_regnamespace('gpt02_private'),'USAGE')
         OR EXISTS(SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
           WHERE n.nspname='gpt02_private' AND c.relname IN ('approvals','operator_links','receipts',
             'core_identity_receipts','post_consumption_fences','issuer_evidences','issuer_lease_consumptions')
             AND (has_table_privilege(r.oid,c.oid,'SELECT')
               OR has_any_column_privilege(r.oid,c.oid,'SELECT'))))) AS expired_reader_roles_with_grants
), sessions AS (
 SELECT count(*) FILTER(WHERE a.usename='dev_gpt02_relock_executor') AS executor_sessions,
   count(*) FILTER(WHERE a.usename IN ('dev_gpt02_relock_catalog_auditor',
     'dev_gpt02_attestor_evidence','dev_gpt02_issuer_evidence','gpt02_issuer_evidence_reader')) AS protected_sessions,
   count(*) FILTER(WHERE EXISTS(SELECT 1 FROM gpt02_relock_audit.reader_issuance_watchdog w
     WHERE w.role_name=a.usename AND w.expires_at<=clock_timestamp())) AS expired_reader_sessions
 FROM pg_stat_activity a
), relation_access AS (
 SELECT count(*) AS reachable_relations
 FROM executor e CROSS JOIN pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
 WHERE n.nspname !~ '^pg_' AND n.nspname<>'information_schema'
   AND c.relkind IN ('r','p','v','m','f') AND has_schema_privilege(e.oid,n.oid,'USAGE')
   AND (has_table_privilege(e.oid,c.oid,
     'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN')
     OR has_any_column_privilege(e.oid,c.oid,'SELECT,INSERT,UPDATE,REFERENCES'))
), sequence_access AS (
 SELECT count(*) AS reachable_sequences
 FROM executor e CROSS JOIN pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
 WHERE n.nspname !~ '^pg_' AND n.nspname<>'information_schema' AND c.relkind='S'
   AND has_schema_privilege(e.oid,n.oid,'USAGE') AND CASE WHEN c.relkind='S'
     THEN has_sequence_privilege(e.oid,c.oid,'USAGE,SELECT,UPDATE') ELSE false END
), definer_access AS (
 SELECT count(*) FILTER(WHERE p.oid IN (
     to_regprocedure('gpt02_relock_audit.relock_expired_phase_a()'),
     to_regprocedure('gpt02_relock_audit.relock_expired_phase_b()'),
     to_regprocedure('gpt02_relock_audit.relock_reader_phase_a()'),
     to_regprocedure('gpt02_relock_audit.relock_reader_phase_b()'))) AS expected_functions,
   count(*) FILTER(WHERE NOT EXISTS(SELECT 1 FROM expected x
     WHERE x.signature LIKE 'gpt02_relock_audit.%' AND p.oid=to_regprocedure(x.signature))) AS unexpected_functions
 FROM executor e CROSS JOIN pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
 WHERE n.nspname !~ '^pg_' AND n.nspname<>'information_schema'
   AND p.prosecdef AND has_schema_privilege(e.oid,n.oid,'USAGE')
   AND has_function_privilege(e.oid,p.oid,'EXECUTE')
), create_access AS (
 SELECT COALESCE(has_database_privilege(e.oid,current_database(),'CREATE'),false) AS database_create,
   (SELECT count(*) FROM pg_namespace n WHERE n.nspname !~ '^pg_' AND n.nspname<>'information_schema'
     AND has_schema_privilege(e.oid,n.oid,'CREATE')) AS schema_create
 FROM executor e
), assessment AS (
 SELECT COALESCE(session_user='postgres' AND current_user='postgres' AND current_database()='postgres'
   AND current_setting('server_version_num')::integer BETWEEN 170000 AND 179999
   AND (SELECT count(*) FROM pins WHERE source_matches AND owner_matches AND acl_matches AND settings_match)=5
   AND e.role_exists AND e.low_privilege AND e.rolconnlimit=1
   AND e.audit_usage AND NOT e.private_usage AND NOT e.helper_execute
   AND m.incoming=1 AND m.outgoing=0 AND m.creator_shape
   AND p.found_count=4 AND p.locked_baseline_count=4
   AND r.reachable_relations=0 AND q.reachable_sequences=0
   AND d.expected_functions=4 AND d.unexpected_functions=0
   AND NOT c.database_create AND c.schema_create=0,false) AS catalog_matches
 FROM executor e CROSS JOIN memberships m CROSS JOIN protected p CROSS JOIN relation_access r
 CROSS JOIN sequence_access q CROSS JOIN definer_access d CROSS JOIN create_access c
)
SELECT json_build_object(
 'stage','READ_ONLY_ATTESTATION','expectedProjectRef','xssrfshdrtdfupgqwfdw',
 'targetHostVerifiedByThisQuery',false,'serviceOrTimerVerifiedByThisQuery',false,
 'maintenanceOnly',true,'authorizationGranted',false,'signingPermitted',false,
 'dispatchPermitted',false,'releaseDecision','NO_GO',
 'stagedCatalogMatches',a.catalog_matches AND NOT e.rolcanlogin AND NOT e.password_present
   AND s.executor_sessions=0 AND s.protected_sessions=0 AND s.expired_reader_sessions=0
   AND w.writer_pending=0 AND w.reader_pending=0 AND w.expired_reader_roles_unlocked=0
   AND w.expired_reader_roles_with_grants=0,
 'postRunCatalogMatches',a.catalog_matches AND e.rolcanlogin AND e.password_present
   AND s.executor_sessions=0 AND s.protected_sessions=0 AND s.expired_reader_sessions=0
   AND w.writer_expired_pending=0 AND w.reader_expired_pending=0 AND w.expired_reader_roles_unlocked=0
   AND w.expired_reader_roles_with_grants=0,
 'executorDisabledAndIdle',e.role_exists AND NOT e.rolcanlogin AND e.rolconnlimit=1 AND s.executor_sessions=0,
 'functionPins',(SELECT json_agg(p ORDER BY signature) FROM pins p),
 'executor',json_build_object('exists',e.role_exists,'canLogin',e.rolcanlogin,
   'connectionLimit',e.rolconnlimit,'passwordPresent',e.password_present,'lowPrivilege',e.low_privilege,
   'auditSchemaUsage',e.audit_usage,'privateSchemaUsage',e.private_usage,'helperExecute',e.helper_execute,
   'incomingMemberships',m.incoming,'outgoingMemberships',m.outgoing,'creatorMembershipMatches',m.creator_shape),
 'protectedRoles',row_to_json(p),'windows',row_to_json(w),'sessions',row_to_json(s),
 'effectivePrivileges',json_build_object('relations',r.reachable_relations,'sequences',q.reachable_sequences,
   'maintenanceFunctions',d.expected_functions,'otherDefinerFunctions',d.unexpected_functions,
   'databaseCreate',c.database_create,'schemaCreate',c.schema_create),
 'auditorVerifierPreservation','NOT_PROVED_BY_PRESENCE_READBACK'
) AS attestation
FROM assessment a CROSS JOIN executor e CROSS JOIN memberships m CROSS JOIN protected p CROSS JOIN windows w
CROSS JOIN sessions s CROSS JOIN relation_access r CROSS JOIN sequence_access q CROSS JOIN definer_access d
CROSS JOIN create_access c;
COMMIT;
