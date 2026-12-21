\set ON_ERROR_STOP 1
CREATE SCHEMA job08_fixture;
GRANT USAGE ON SCHEMA job08_fixture TO job08_dev_hub,job08_dev_worker,job08_dev_receiver,aicore_dev_runtime;
CREATE FUNCTION job08_fixture.expect_denied(q text, expected_message text) RETURNS void LANGUAGE plpgsql AS $$
DECLARE refused boolean:=false; message text;
BEGIN
  BEGIN EXECUTE q;
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS message=MESSAGE_TEXT;
    refused:=position(expected_message in message)>0;
    IF NOT refused THEN RAISE EXCEPTION 'wrong refusal: %',message; END IF;
  END;
  IF NOT refused THEN RAISE EXCEPTION 'expected denial: %',q; END IF;
END
$$;
CREATE FUNCTION job08_fixture.require(ok boolean,label text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN IF ok IS DISTINCT FROM true THEN RAISE EXCEPTION 'fixture assertion failed: %',label; END IF; END
$$;
SELECT job08_fixture.require(NOT has_function_privilege('aicore_dev_runtime','job08_dev.register(uuid,text,text,text,timestamptz)','EXECUTE'),'Core cannot register');
SELECT job08_fixture.require(NOT has_function_privilege('aicore_dev_runtime','job08_dev.claim_a(uuid,text,text,integer,integer)','EXECUTE'),'Core cannot claim');
SELECT job08_fixture.require(NOT has_function_privilege('job08_dev_worker','job08_dev.admit(uuid,text,text,text,text)','EXECUTE'),'worker cannot admit');
SELECT job08_fixture.require(has_function_privilege('aicore_dev_runtime','job08_dev.admit_from_reserved(uuid,text,text,text)','EXECUTE'),'Core-only bound Owner admission');
SELECT job08_fixture.require(NOT has_function_privilege('job08_dev_worker','job08_dev.admit_from_reserved(uuid,text,text,text)','EXECUTE') AND NOT has_function_privilege('job08_dev_receiver','job08_dev.admit_from_reserved(uuid,text,text,text)','EXECUTE') AND NOT has_function_privilege('job08_dev_hub','job08_dev.admit_from_reserved(uuid,text,text,text)','EXECUTE'),'no temporary role can admit');
SELECT job08_fixture.require(NOT has_function_privilege('job08_dev_worker','job08_dev.ack(uuid,bigint,uuid,text)','EXECUTE'),'worker cannot ACK');
SELECT job08_fixture.require(NOT has_function_privilege('job08_dev_hub','job08_dev.ack(uuid,bigint,uuid,text)','EXECUTE'),'registrar cannot ACK');
SELECT job08_fixture.require(NOT has_function_privilege('job08_dev_receiver','job08_dev.register(uuid,text,text,text,timestamptz)','EXECUTE'),'receiver cannot register');
SELECT job08_fixture.require(NOT has_function_privilege('job08_dev_receiver','job08_dev.complete_b(uuid,bigint,text,integer)','EXECUTE'),'receiver cannot complete');
SELECT job08_fixture.require(NOT has_table_privilege('job08_dev_worker','job08_dev.reservation','SELECT'),'worker cannot read approval ref table');
SELECT job08_fixture.require(NOT has_table_privilege('job08_dev_hub','job08_dev.source_command','UPDATE'),'registrar cannot edit source');
SELECT job08_fixture.require(NOT has_table_privilege('aicore_dev_runtime','job08_dev.hub_ack','INSERT'),'Core cannot insert ACK');
SELECT job08_fixture.require(NOT has_table_privilege('job08_dev_receiver','job08_dev.hub_ack','INSERT'),'receiver cannot directly insert ACK');

-- Unrelated generic task remains untouched and permitted.
INSERT INTO public.ai_tasks(title) VALUES('unrelated disposable fixture');
INSERT INTO public.ai_execution_jobs(company_id,task_id) VALUES('default',196);
SET ROLE job08_dev_hub;
SELECT job08_fixture.expect_denied(format('SELECT job08_dev.register(%L,%L,%L,%L,clock_timestamp()+interval ''3 minutes'')','12345678-1234-1abc-89ab-123456789abc',repeat('a',64),'fixture-hub-owner',repeat('b',40)),'preconfigured job UUIDv4 required');
SELECT job08_dev.register('12345678-1234-4abc-89ab-123456789abc'::uuid,repeat('a',64),'fixture-hub-owner',repeat('b',40),clock_timestamp()+interval '3 minutes') AS reservation \gset
SELECT set_config('job08.fixture_job_id',(:'reservation'::jsonb->>'job_id'),false);
SELECT set_config('job08.fixture_hub_id',(:'reservation'::jsonb->>'hub_task_id'),false);
SELECT job08_fixture.require((:'reservation'::jsonb->>'owner_approval_ref')=repeat('a',64),'owner-only ref returned');
SELECT job08_fixture.require((:'reservation'::jsonb->>'job_id')='12345678-1234-4abc-89ab-123456789abc','preconfigured UUID persisted');
SELECT job08_fixture.expect_denied(format('SELECT job08_dev.register(%L,%L,%L,%L,clock_timestamp()+interval ''3 minutes'')','12345678-1234-4abc-89ab-123456789abd',repeat('a',64),'fixture-hub-owner',repeat('b',40)),'singleton already bound');
SELECT job08_fixture.expect_denied(format('SELECT job08_dev.register(%L,%L,%L,%L,clock_timestamp()+interval ''3 minutes'')','12345678-1234-4abc-89ab-123456789abc',repeat('f',64),'different',repeat('b',40)),'singleton already bound');
RESET ROLE;
SELECT job08_fixture.expect_denied(format('UPDATE public.ai_tasks SET title=%L WHERE id=%s','ordinary edit',current_setting('job08.fixture_hub_id')),'quarantined');
SELECT job08_fixture.expect_denied(format('DELETE FROM public.ai_tasks WHERE id=%s',current_setting('job08.fixture_hub_id')),'quarantined');
SELECT job08_fixture.expect_denied(format('INSERT INTO public.ai_execution_jobs(company_id,task_id) VALUES(%L,%s)','default',current_setting('job08.fixture_hub_id')),'generic execution linkage denied');
SET ROLE aicore_dev_runtime;
SELECT job08_fixture.expect_denied(format('SELECT job08_dev.admit(%L,%L,%L,%L,%L)',current_setting('job08.fixture_job_id'),repeat('f',64),'fixture-core-owner',repeat('c',40),repeat('d',64)),'invalid independent Core admission');
SELECT job08_fixture.expect_denied(format('SELECT job08_dev.admit_from_reserved(%L,%L,%L,%L)',current_setting('job08.fixture_job_id'),'unbound-owner',repeat('c',40),repeat('d',64)),'invalid bound Core Owner admission');
SELECT job08_dev.admit_from_reserved(current_setting('job08.fixture_job_id')::uuid,'core-owner:fixture',repeat('c',40),repeat('d',64)) AS admitted \gset
SELECT job08_fixture.require((:'admitted'::jsonb->>'source_state')='ADMITTED','admitted');
RESET ROLE;
SET ROLE job08_dev_worker;
SELECT job08_fixture.require(NOT (job08_dev.source_snapshot(current_setting('job08.fixture_job_id')::uuid) ? 'owner_approval_ref'),'owner ref redacted');
SELECT job08_fixture.require(NOT (job08_dev.source_snapshot(current_setting('job08.fixture_job_id')::uuid) ? 'admission_ref'),'admission ref redacted');
SELECT job08_dev.claim_a(current_setting('job08.fixture_job_id')::uuid,'runner-a','process-a',21000,5);
SELECT job08_fixture.expect_denied(format('SELECT job08_dev.claim_a(%L,%L,%L,21001,5)',current_setting('job08.fixture_job_id'),'runner-a2','process-a2'),'A claim denied');
SELECT job08_fixture.expect_denied(format('SELECT job08_dev.checkpoint_a(%L,1,%L,52)',current_setting('job08.fixture_job_id'),'runner-a'),'invalid A checkpoint');
SELECT job08_dev.checkpoint_a(current_setting('job08.fixture_job_id')::uuid,1,'runner-a',53);
-- This is only a nonce-shaped fake attestation for database fixtures; live receiver independently verifies Ed25519.
SELECT set_config('job08.fixture_attestation',repeat('x',80),false);
SELECT set_config('job08.fixture_exit_digest',encode(sha256(convert_to(current_setting('job08.fixture_attestation'),'UTF8')),'hex'),false);
SELECT job08_fixture.expect_denied(format('SELECT job08_dev.recover_b(%L,%L,%L,21001,60,%L,21000,9,%L,%L)',current_setting('job08.fixture_job_id'),'runner-b','process-b','process-a',current_setting('job08.fixture_exit_digest'),current_setting('job08.fixture_attestation')),'B recovery denied');
SELECT pg_sleep(5.1);
SELECT job08_fixture.expect_denied(format('SELECT job08_dev.checkpoint_a(%L,1,%L,53)',current_setting('job08.fixture_job_id'),'runner-a'),'stale or duplicate A checkpoint');
SELECT job08_fixture.expect_denied(format('SELECT job08_dev.recover_b(%L,%L,%L,21001,60,%L,21000,15,%L,%L)',current_setting('job08.fixture_job_id'),'runner-b','process-b','process-a',current_setting('job08.fixture_exit_digest'),current_setting('job08.fixture_attestation')),'actual SIGKILL evidence');
SELECT job08_fixture.expect_denied(format('SELECT job08_dev.recover_b(%L,%L,%L,21000,60,%L,21000,9,%L,%L)',current_setting('job08.fixture_job_id'),'runner-b','process-b','process-a',current_setting('job08.fixture_exit_digest'),current_setting('job08.fixture_attestation')),'B recovery denied');
SELECT job08_dev.recover_b(current_setting('job08.fixture_job_id')::uuid,'runner-b','process-b',21001,60,'process-a',21000,9,current_setting('job08.fixture_exit_digest'),current_setting('job08.fixture_attestation'));
SELECT job08_fixture.expect_denied(format('SELECT job08_dev.complete_b(%L,1,%L,67)',current_setting('job08.fixture_job_id'),'runner-a'),'invalid B completion');
SELECT job08_fixture.expect_denied(format('SELECT job08_dev.complete_b(%L,2,%L,66)',current_setting('job08.fixture_job_id'),'runner-b'),'invalid B completion');
SELECT job08_dev.complete_b(current_setting('job08.fixture_job_id')::uuid,2,'runner-b',67) AS completed \gset
SELECT job08_fixture.require((:'completed'::jsonb->>'result_value')='67','single 67 result');
SELECT job08_fixture.expect_denied(format('SELECT job08_dev.complete_b(%L,2,%L,67)',current_setting('job08.fixture_job_id'),'runner-b'),'stale or duplicate B completion');
RESET ROLE;
SET ROLE job08_dev_receiver;
SELECT job08_dev.source_snapshot(current_setting('job08.fixture_job_id')::uuid) AS verified \gset
SELECT set_config('job08.fixture_result_id',(:'verified'::jsonb->>'result_id'),false);
SELECT set_config('job08.fixture_snapshot_digest',(:'verified'::jsonb->>'source_snapshot_sha256'),false);
SELECT job08_fixture.require(jsonb_array_length(:'verified'::jsonb->'source_events')=5,'exact source events');
SELECT job08_fixture.expect_denied(format('SELECT job08_dev.ack(%L,%s,%L,%L)',current_setting('job08.fixture_job_id'),current_setting('job08.fixture_hub_id'),current_setting('job08.fixture_result_id'),repeat('0',64)),'independent source digest mismatch');
SELECT job08_dev.ack(current_setting('job08.fixture_job_id')::uuid,current_setting('job08.fixture_hub_id')::bigint,current_setting('job08.fixture_result_id')::uuid,current_setting('job08.fixture_snapshot_digest')) AS ack \gset
SELECT job08_fixture.require((:'ack'::jsonb->>'ack_state')='FINAL_ACK_PASS','fixture ACK');
SELECT job08_fixture.require(job08_dev.read_receipt(current_setting('job08.fixture_job_id')::uuid)=:'ack'::jsonb,'independent receipt readback');
SELECT job08_fixture.require(job08_dev.ack(current_setting('job08.fixture_job_id')::uuid,current_setting('job08.fixture_hub_id')::bigint,current_setting('job08.fixture_result_id')::uuid,current_setting('job08.fixture_snapshot_digest'))=:'ack'::jsonb,'one idempotent receipt');
RESET ROLE;
SELECT job08_fixture.require((SELECT count(*)=1 FROM job08_dev.reservation),'single reservation');
SELECT job08_fixture.require((SELECT count(*)=1 FROM job08_dev.hub_ack),'single ACK');
SELECT job08_fixture.require((SELECT count(*)=1 FROM job08_dev.source_command WHERE result_value=67),'single source result');
SELECT job08_fixture.require((SELECT status='completed' FROM public.ai_tasks WHERE id=current_setting('job08.fixture_hub_id')::integer),'exact Hub task complete');
SELECT job08_fixture.require(NOT EXISTS(SELECT 1 FROM public.ai_execution_jobs WHERE task_id=current_setting('job08.fixture_hub_id')::integer),'no generic job linkage');
SELECT 'JOB08_DISPOSABLE_DB_FIXTURE_PASS_ONLY' AS result;
