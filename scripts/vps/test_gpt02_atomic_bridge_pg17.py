#!/usr/bin/env python3
"""Real two-session PostgreSQL17 lock/queue/ACK rollback QA, localhost ONLY.

Testing an isolated disposable PG17 cluster. No DEV/PROD DB, model, network,
user credentials, dispatch, or release activation. Assumes Windows PG17 bins.
"""
from pathlib import Path
import os
import socket
import subprocess
import tempfile
import time

BIN = Path(r"C:\Program Files\PostgreSQL\17\bin")
checks = 0
def pass_if(condition, name):
    global checks
    if not condition:
        raise AssertionError("PG17_ATOMIC_FAILED_" + name)
    checks += 1
    print(f"PG17_ATOMIC_PASS[{checks}] {name}", flush=True)

def call(args, timeout=60, env=None):
    # pg_ctl starts a child postmaster on Windows. Captured pipes are inherited
    # by that child and may never reach EOF, hanging Python's communicate().
    # Never capture pg_ctl stdout/stderr; other psql commands can be captured.
    is_ctl=Path(str(args[0])).name.lower()=="pg_ctl.exe"
    return subprocess.run([str(arg) for arg in args],
        stdout=subprocess.DEVNULL if is_ctl else subprocess.PIPE,
        stderr=subprocess.DEVNULL if is_ctl else subprocess.PIPE,
        text=True, timeout=timeout,
        env={**os.environ, **(env or {})},
        creationflags=0x08000000 if os.name=="nt" else 0)

def main():
    ctl,init,psql=(BIN / fn for fn in ("pg_ctl.exe","initdb.exe","psql.exe"))
    for fn in (ctl,init,psql):
        if not fn.is_file():
            raise RuntimeError("LOCAL_POSTGRES17_BINARY_MISSING")
    with socket.socket(socket.AF_INET,socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1",0))
        port=sock.getsockname()[1]
    with tempfile.TemporaryDirectory(prefix="gpt02-atomic-pg17-") as temp:
        root=Path(temp)
        data=root/"data"
        log=root/"postgres.log"
        result=call([init,"-D",data,"-U","qa_admin","--auth-local=trust",
            "--auth-host=trust","--encoding=UTF8","--locale=C","--no-instructions"],90)
        pass_if(result.returncode==0,"private_pg17_initdb")
        with (data/"postgresql.conf").open("a",encoding="ascii") as conf:
            conf.write(f"\nlisten_addresses='127.0.0.1'\nport={port}\n")
            conf.write("unix_socket_directories=''\nmax_connections=20\n")
        started=False
        active=[]
        def args(sql,user="qa_admin",database="gpt02_atomic_qa"):
            return [str(psql),"-h","127.0.0.1","-p",str(port),"-d",database,
                "-U",user,"-X","-q","-A","-t","-v","ON_ERROR_STOP=1","-c",sql]
        def query(sql,env=None):
            return call(args(sql),env=env,timeout=15)
        def val(sql):
            r=query(sql)
            if r.returncode:
                raise AssertionError("SQL_FAILURE_"+r.stderr[-400:])
            return r.stdout.strip()
        def background(sql, name):
            env={**os.environ,"PGAPPNAME":name}
            proc=subprocess.Popen(args(sql),stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE,stderr=subprocess.PIPE,text=True,env=env,
                creationflags=0x08000000 if os.name=="nt" else 0)
            active.append(proc)
            return proc
        def wait_for_queue_lock(name, relation_count=2):
            # Deterministic barrier: confirm BOTH relation locks granted in
            # the other backend, not just a fragile elapsed-time sleep.
            for _ in range(100):
                count=int(val(f"""SELECT count(*) FROM pg_locks l
                  JOIN pg_stat_activity a ON a.pid=l.pid
                  WHERE a.application_name='{name}'
                    AND l.mode='ShareRowExclusiveLock' AND l.granted
                    AND l.relation IN (
                      'ai_platform.ai_coding_bridge_commands'::regclass,
                      'ai_platform.ai_coding_bridge_responses'::regclass
                    )""") or "0")
                if count>=relation_count:
                    return True
                time.sleep(0.02)
            return False
        def wait_for_row_exclusive(name):
            for _ in range(100):
                count=int(val(f"""SELECT count(*) FROM pg_locks l
                  JOIN pg_stat_activity a ON a.pid=l.pid
                  WHERE a.application_name='{name}'
                    AND l.mode='RowExclusiveLock' AND l.granted
                    AND l.relation='ai_platform.ai_coding_bridge_responses'::regclass""") or "0")
                if count>0:return True
                time.sleep(0.02)
            return False
        try:
            status=call([ctl,"-D",data,"-l",log,"-w","start"],45)
            pass_if(status.returncode==0,"private_loopback_pg17_started")
            started=True
            ver=call(args("SHOW server_version;",database="postgres"))
            pass_if(ver.returncode==0 and ver.stdout.strip().startswith("17."),
                "postgres_version_17")
            created=call(args("CREATE DATABASE gpt02_atomic_qa;",database="postgres"))
            pass_if(created.returncode==0,"disposable_database_created")
            val("""CREATE SCHEMA ai_platform;
            CREATE TABLE ai_platform.ai_coding_bridge_commands (
              id uuid PRIMARY KEY,source text NOT NULL,command_type text NOT NULL,
              status text,metadata_json jsonb NOT NULL);
            CREATE TABLE ai_platform.ai_coding_bridge_responses (
              id uuid PRIMARY KEY,
              command_id uuid NOT NULL REFERENCES ai_platform.ai_coding_bridge_commands(id),
              kind text NOT NULL, created_at timestamptz NOT NULL DEFAULT NOW(),
              checkpoint_json jsonb, metadata_json jsonb);
            """)
            # Mirror the current CST-DEV application role's essential grants
            # (SELECT/INSERT/UPDATE, no DELETE/TRUNCATE/superuser/bypass RLS).
            val("""CREATE ROLE gpt02_atomic_app LOGIN NOINHERIT NOSUPERUSER
              NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION;
              CREATE ROLE gpt02_atomic_reader LOGIN NOINHERIT NOSUPERUSER
              NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION;
              GRANT USAGE ON SCHEMA ai_platform
                TO gpt02_atomic_app,gpt02_atomic_reader;
              GRANT SELECT,INSERT,UPDATE ON
                ai_platform.ai_coding_bridge_commands,
                ai_platform.ai_coding_bridge_responses TO gpt02_atomic_app;
              GRANT SELECT ON ai_platform.ai_coding_bridge_commands,
                ai_platform.ai_coding_bridge_responses TO gpt02_atomic_reader;""")
            role_lock="""BEGIN;
                LOCK TABLE ai_platform.ai_coding_bridge_commands,
                ai_platform.ai_coding_bridge_responses IN SHARE ROW EXCLUSIVE MODE NOWAIT;
                ROLLBACK;"""
            app_role_result=call(args(role_lock,user="gpt02_atomic_app"))
            pass_if(app_role_result.returncode==0,
                "runtime_equivalent_update_grants_allow_atomic_lock")
            read_only_result=call(args(role_lock,user="gpt02_atomic_reader"))
            pass_if(read_only_result.returncode!=0 and
                "permission denied" in read_only_result.stderr.lower(),
                "select_only_role_cannot_acquire_writer_conflicting_lock")
            source_command="11111111-1111-4111-8111-111111111111"
            queue_command="22222222-2222-4222-8222-222222222222"
            queue_ack="33333333-3333-4333-8333-333333333333"
            concurrent_cp="44444444-4444-4444-8444-444444444444"
            concurrent_cp2="55555555-5555-4555-8555-555555555555"
            blocked_command="66666666-6666-4666-8666-666666666666"
            rollback_command="77777777-7777-4777-8777-777777777777"
            val(f"""INSERT INTO ai_platform.ai_coding_bridge_commands
              VALUES ('{source_command}','ai-core','EXTERNAL_AGENT_WORK','RECEIVED','{{}}')""")
            # Holder models the exact bridge transaction: acquire self-exclusive writer-conflicting locks,
            # read the source, INSERT new command+ACK in same transaction.
            holder_sql=f"""
              BEGIN;
              SET LOCAL lock_timeout='1000ms';
              LOCK TABLE ai_platform.ai_coding_bridge_commands,
                ai_platform.ai_coding_bridge_responses IN SHARE ROW EXCLUSIVE MODE NOWAIT;
              SELECT pg_sleep(4);
              INSERT INTO ai_platform.ai_coding_bridge_commands
                VALUES ('{queue_command}','ai-core','EXTERNAL_AGENT_WORK','RECEIVED','{{}}');
              INSERT INTO ai_platform.ai_coding_bridge_responses
                VALUES ('{queue_ack}','{queue_command}','ACK',NOW(),'{{}}','{{}}');
              COMMIT;"""
            holder=background(holder_sql,"gpt02_atomic_holder")
            pass_if(wait_for_queue_lock("gpt02_atomic_holder"),
                "both_tables_locked_during_queue_transaction")

            # A second concurrent admission cannot also get the queue lock
            # and then deadlock with the first transaction's INSERT.
            rival_id="bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"
            rival=query(f"""BEGIN;
              SET LOCAL lock_timeout='450ms';
              LOCK TABLE ai_platform.ai_coding_bridge_commands,
                ai_platform.ai_coding_bridge_responses IN SHARE ROW EXCLUSIVE MODE NOWAIT;
              INSERT INTO ai_platform.ai_coding_bridge_commands
                VALUES('{rival_id}','ai-core','EXTERNAL_AGENT_WORK','RECEIVED','{{}}');
              COMMIT;""")
            pass_if(rival.returncode!=0 and
                ("could not obtain lock" in rival.stderr.lower() or
                 "lock timeout" in rival.stderr.lower()),
                "parallel_second_queue_rejected_at_lock_not_deadlocked")
            pass_if(val(f"""SELECT count(*) FROM ai_platform.ai_coding_bridge_commands
              WHERE id='{rival_id}'""")=="0",
                "denied_parallel_queue_never_inserts_bridge_command")
            insert_superseding=f"""
              BEGIN;
              SET LOCAL lock_timeout='450ms';
              INSERT INTO ai_platform.ai_coding_bridge_responses
                VALUES('{concurrent_cp}','{source_command}','CHECKPOINT',NOW(),
                       '{{"checkpointRevision":5}}','{{}}');
              COMMIT;"""
            blocked=query(insert_superseding)
            pass_if(blocked.returncode!=0 and
                ("lock timeout" in blocked.stderr.lower() or "55P03" in blocked.stderr),
                "concurrent_checkpoint_insert_blocked_until_queue_commit")
            h_out,h_err=holder.communicate(timeout=20)
            pass_if(holder.returncode==0,
                "self_insert_command_and_ack_succeeds_with_writer_conflicting_locks")
            pass_if(val(f"""SELECT (SELECT count(*) FROM ai_platform.ai_coding_bridge_commands
              WHERE id='{queue_command}')::text || '|' ||
              (SELECT count(*) FROM ai_platform.ai_coding_bridge_responses
              WHERE id='{queue_ack}')::text""")=="1|1",
                "queue_command_and_ack_committed_together")
            pass_if(val(f"""SELECT count(*) FROM ai_platform.ai_coding_bridge_responses
              WHERE id='{concurrent_cp}'""")=="0",
                "failed_concurrent_checkpoint_insert_had_no_partial_write")

            # Reverse race: a checkpoint writer already holds RowExclusive;
            # a queue must NOT wait through it or enqueue based on an old read.
            writer_sql=f"""
              BEGIN;
              INSERT INTO ai_platform.ai_coding_bridge_responses
                VALUES('{concurrent_cp2}','{source_command}','CHECKPOINT',NOW(),
                       '{{"checkpointRevision":6}}','{{}}');
              SELECT pg_sleep(3);
              COMMIT;"""
            writer=background(writer_sql,"gpt02_atomic_writer")
            pass_if(wait_for_row_exclusive("gpt02_atomic_writer"),
                "active_superseding_writer_lock_detected")
            attempt=query(f"""
              BEGIN;
              SET LOCAL lock_timeout='1000ms';
              LOCK TABLE ai_platform.ai_coding_bridge_commands,
                ai_platform.ai_coding_bridge_responses IN SHARE ROW EXCLUSIVE MODE NOWAIT;
              INSERT INTO ai_platform.ai_coding_bridge_commands
                VALUES('{blocked_command}','ai-core','EXTERNAL_AGENT_WORK','RECEIVED','{{}}');
              COMMIT;""")
            pass_if(attempt.returncode!=0 and
                ("could not obtain lock" in attempt.stderr.lower() or
                 "lock timeout" in attempt.stderr.lower()),
                "active_checkpoint_writer_denies_atomic_queue")
            pass_if(val(f"""SELECT count(*) FROM ai_platform.ai_coding_bridge_commands
              WHERE id='{blocked_command}'""")=="0",
                "denied_lock_cannot_create_queue_command")
            w_out,w_err=writer.communicate(timeout=20)
            pass_if(writer.returncode==0,"original_writer_can_commit_after_denied_queue")
            pass_if(val(f"""SELECT count(*) FROM ai_platform.ai_coding_bridge_responses
              WHERE id='{concurrent_cp2}'""")=="1",
                "superseding_checkpoint_persisted_after_writer_commit")

            # A later ACK failure must roll back the parent command as well.
            failed=query(f"""
              BEGIN;
              LOCK TABLE ai_platform.ai_coding_bridge_commands,
                ai_platform.ai_coding_bridge_responses IN SHARE ROW EXCLUSIVE MODE NOWAIT;
              INSERT INTO ai_platform.ai_coding_bridge_commands
                VALUES('{rollback_command}','ai-core','EXTERNAL_AGENT_WORK','RECEIVED','{{}}');
              INSERT INTO ai_platform.ai_coding_bridge_responses
                VALUES('88888888-8888-4888-8888-888888888888',
                  '99999999-9999-4999-8999-999999999999','ACK',NOW(),'{{}}','{{}}');
              COMMIT;""")
            pass_if(failed.returncode!=0,"failed_ack_causes_transaction_abort")
            pass_if(val(f"""SELECT count(*) FROM ai_platform.ai_coding_bridge_commands
              WHERE id='{rollback_command}'""")=="0",
                "failed_ack_rolls_back_queue_command")
            print(f"LOCAL_GPT02_ATOMIC_POSTGRES17_QA={checks}/{checks}_PASS",flush=True)
            print("REAL_DB_CONNECTIONS=0 MODEL_CALLS=0 WORKER_DISPATCH=0 PROD_TOUCHED=false",flush=True)
        finally:
            for process in active:
                if process.poll() is None:
                    process.terminate()
                    try:process.communicate(timeout=5)
                    except subprocess.TimeoutExpired:
                        process.kill()
                        process.communicate(timeout=5)
            if started:
                stopped=call([ctl,"-D",data,"-m","fast","-w","stop"],30)
                print("PRIVATE_PG17_STOPPED="+str(stopped.returncode==0),flush=True)

if __name__=="__main__":
    main()
