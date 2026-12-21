-- PRE-RESERVATION rollback only: NEVER delete evidence or task records.
-- Independently verify project xssrfshdrtdfupgqwfdw and reviewed rollback first.
BEGIN;
DO $guard$
DECLARE fingerprint text;
BEGIN
  SELECT system_identifier::text INTO fingerprint FROM pg_catalog.pg_control_system();
  IF current_database() <> 'postgres'
     OR (SELECT oid FROM pg_catalog.pg_database WHERE datname=current_database()) <> 5
     OR fingerprint IS DISTINCT FROM '7637214177080662943'
     OR current_user<>'postgres'
  THEN RAISE EXCEPTION 'JOB08: DEV database identity/role mismatch'; END IF;
END;
$guard$;
LOCK TABLE public.ai_tasks,public.ai_execution_jobs IN ACCESS EXCLUSIVE MODE;
LOCK TABLE job08_dev.reservation,job08_dev.source_task,job08_dev.source_command,
  job08_dev.source_event,job08_dev.hub_ack,job08_dev._hub_task_write IN ACCESS EXCLUSIVE MODE;
DO $check$
BEGIN
  IF EXISTS(SELECT 1 FROM job08_dev.reservation) OR EXISTS(SELECT 1 FROM job08_dev.source_task)
    OR EXISTS(SELECT 1 FROM job08_dev.source_command) OR EXISTS(SELECT 1 FROM job08_dev.source_event)
    OR EXISTS(SELECT 1 FROM job08_dev.hub_ack) OR EXISTS(SELECT 1 FROM job08_dev._hub_task_write)
    OR EXISTS(SELECT 1 FROM public.ai_tasks h WHERE job08_dev._task_marker(h.task_number,h.title))
  THEN RAISE EXCEPTION 'JOB08: evidence or reservation exists; rollback prohibited'; END IF;
  IF (SELECT count(*) FROM pg_roles WHERE rolname IN('job08_dev_hub','job08_dev_receiver','job08_dev_worker')
    AND NOT rolcanlogin AND NOT rolsuper AND NOT rolbypassrls AND NOT rolcreaterole AND NOT rolcreatedb AND NOT rolreplication)<>3
    OR EXISTS(SELECT 1 FROM pg_auth_members m JOIN pg_roles r ON r.oid=m.roleid OR r.oid=m.member
      WHERE r.rolname IN('job08_dev_hub','job08_dev_receiver','job08_dev_worker')
        -- PG16+ CREATEROLE automatically grants its creator ADMIN OPTION,
        -- without INHERIT or SET, from bootstrap superuser (OID 10).
        -- DEV metadata independently confirmed this exact edge. It is not a
        -- runtime membership. Reject all other inbound/outbound edges,
        -- including additional grants to postgres and any consumer LOGIN.
        AND NOT (m.roleid=r.oid
          AND m.member=(SELECT oid FROM pg_roles WHERE rolname=current_user)
          AND m.grantor=10
          AND m.admin_option AND NOT m.inherit_option AND NOT m.set_option))
  THEN RAISE EXCEPTION 'JOB08: role drift or membership; rollback prohibited'; END IF;
  IF NOT EXISTS(SELECT 1 FROM pg_trigger t JOIN pg_proc p ON p.oid=t.tgfoid
      JOIN pg_namespace n ON n.oid=p.pronamespace WHERE t.tgrelid='public.ai_tasks'::regclass
      AND t.tgname='job08_dev_task_quarantine' AND n.nspname='job08_dev' AND p.proname='_guard_ai_tasks')
    OR NOT EXISTS(SELECT 1 FROM pg_trigger t JOIN pg_proc p ON p.oid=t.tgfoid
      JOIN pg_namespace n ON n.oid=p.pronamespace WHERE t.tgrelid='public.ai_execution_jobs'::regclass
      AND t.tgname='job08_dev_execution_quarantine' AND n.nspname='job08_dev' AND p.proname='_guard_execution_jobs')
  THEN RAISE EXCEPTION 'JOB08: trigger provenance mismatch'; END IF;
END;
$check$;
DROP TRIGGER job08_dev_task_quarantine ON public.ai_tasks;
DROP TRIGGER job08_dev_execution_quarantine ON public.ai_execution_jobs;
-- No CASCADE and no generic data/schema mutations besides removing our two triggers.
DROP FUNCTION job08_dev.read_receipt(uuid);
DROP FUNCTION job08_dev.ack(uuid,bigint,uuid,text);
DROP FUNCTION job08_dev.complete_b(uuid,bigint,text,integer);
DROP FUNCTION job08_dev.recover_b(uuid,text,text,integer,integer,text,integer,integer,text,text);
DROP FUNCTION job08_dev.checkpoint_a(uuid,bigint,text,integer);
DROP FUNCTION job08_dev.claim_a(uuid,text,text,integer,integer);
DROP FUNCTION job08_dev._validate_runner(text,text,integer,integer);
DROP FUNCTION job08_dev.admit_from_reserved(uuid,text,text,text);
DROP FUNCTION job08_dev.admit(uuid,text,text,text,text);
DROP FUNCTION job08_dev._live(uuid);
DROP FUNCTION job08_dev.register(uuid,text,text,text,timestamptz);
DROP FUNCTION job08_dev.reserve(uuid,bigint,text,text,text,timestamptz);
DROP FUNCTION job08_dev.read_singleton();
DROP FUNCTION job08_dev.source_snapshot(uuid);
DROP FUNCTION job08_dev._snapshot(uuid);
DROP FUNCTION job08_dev._assert_task_schema();
DROP FUNCTION job08_dev._guard_execution_jobs();
DROP FUNCTION job08_dev._guard_ai_tasks();
DROP FUNCTION job08_dev._task_exact(public.ai_tasks);
DROP FUNCTION job08_dev._task_marker(text,text);
DROP TABLE job08_dev.hub_ack;
DROP TABLE job08_dev.source_event;
DROP TABLE job08_dev.source_command;
DROP TABLE job08_dev.source_task;
DROP TABLE job08_dev.reservation;
DROP TABLE job08_dev._hub_task_write;
DROP SCHEMA job08_dev;
DROP ROLE job08_dev_hub,job08_dev_receiver,job08_dev_worker;
COMMIT;
