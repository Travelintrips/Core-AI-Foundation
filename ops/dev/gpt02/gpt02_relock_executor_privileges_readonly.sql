-- Read-only effective-privilege inventory for the dedicated CST-DEV executor.
-- Returns object identities/permission booleans only, never application rows,
-- password verifiers, connection strings, credentials or signing envelopes.
-- PUBLIC privileges matter even for NOINHERIT roles.
WITH actor AS (
 SELECT oid,rolname,rolcanlogin,rolconnlimit,rolsuper,rolinherit,
        rolcreatedb,rolcreaterole,rolreplication,rolbypassrls
 FROM pg_roles WHERE rolname='dev_gpt02_relock_executor'
), objects AS (
 SELECT 'relation'::text AS kind,format('%I.%I',n.nspname,c.relname) AS object,
        has_table_privilege(a.oid,c.oid,
          'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN') AS table_access,
        has_any_column_privilege(a.oid,c.oid,
          'SELECT,INSERT,UPDATE,REFERENCES') AS column_access,
        false AS sequence_access,
        false AS function_execute,false AS expected_maintenance_function
 FROM actor a CROSS JOIN pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
 WHERE n.nspname !~ '^pg_' AND n.nspname<>'information_schema'
   AND c.relkind IN ('r','p','v','m','f')
   AND has_schema_privilege(a.oid,n.oid,'USAGE')
 UNION ALL
 SELECT 'sequence',format('%I.%I',n.nspname,c.relname),false,false,
        CASE WHEN c.relkind='S' THEN
          has_sequence_privilege(a.oid,c.oid,'USAGE,SELECT,UPDATE') ELSE false END,
        false,false
 FROM actor a CROSS JOIN pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
 WHERE n.nspname !~ '^pg_' AND n.nspname<>'information_schema'
   AND c.relkind='S' AND has_schema_privilege(a.oid,n.oid,'USAGE')
 UNION ALL
 SELECT 'security_definer',p.oid::regprocedure::text,false,false,false,
        has_function_privilege(a.oid,p.oid,'EXECUTE'),
        p.oid IN (to_regprocedure('gpt02_relock_audit.relock_expired_phase_a()'),
          to_regprocedure('gpt02_relock_audit.relock_expired_phase_b()'),
          to_regprocedure('gpt02_relock_audit.relock_reader_phase_a()'),
          to_regprocedure('gpt02_relock_audit.relock_reader_phase_b()'))
 FROM actor a CROSS JOIN pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
 WHERE n.nspname !~ '^pg_' AND n.nspname<>'information_schema'
   AND p.prosecdef AND has_schema_privilege(a.oid,n.oid,'USAGE')
)
SELECT (SELECT row_to_json(a) FROM actor a) AS executor,
       pg_has_role('postgres','gpt02_store_owner','SET') AS existing_helper_owner_access,
       (SELECT count(*) FROM objects WHERE table_access OR column_access) AS reachable_relations,
       (SELECT count(*) FROM objects WHERE sequence_access) AS reachable_sequences,
       (SELECT count(*) FROM objects WHERE function_execute AND
          expected_maintenance_function) AS reachable_maintenance_functions,
       (SELECT count(*) FROM objects WHERE function_execute AND
          NOT expected_maintenance_function) AS other_reachable_definer_functions,
       COALESCE((SELECT json_agg(o ORDER BY kind,object) FROM objects o
          WHERE table_access OR column_access OR sequence_access OR function_execute),'[]'::json) AS reachable_objects;
