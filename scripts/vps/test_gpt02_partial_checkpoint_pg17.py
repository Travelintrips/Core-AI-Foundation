#!/usr/bin/env python3
"""Isolated PostgreSQL17 GPT02 PARTIAL SELECT/RLS QA. Not a deployment."""
from pathlib import Path
import json, os, socket, subprocess, tempfile

BIN=Path(r"C:\Program Files\PostgreSQL\17\bin")
passed=0
def run(cmd,timeout=65):
    quiet=Path(str(cmd[0])).name.lower()=="pg_ctl.exe"
    return subprocess.run([str(x) for x in cmd],text=True,timeout=timeout,
        stdout=subprocess.DEVNULL if quiet else subprocess.PIPE,
        stderr=subprocess.DEVNULL if quiet else subprocess.PIPE,
        creationflags=0x08000000 if os.name=="nt" else 0)
def check(ok,name):
    global passed
    if not ok: raise AssertionError(name)
    passed+=1
    print(f"PG17_PASS[{passed}] {name}",flush=True)
def main():
    ctl,init,psql=(BIN/f for f in ("pg_ctl.exe","initdb.exe","psql.exe"))
    for f in (ctl,init,psql):assert f.is_file(),f"PostgreSQL17 missing: {f}"
    with socket.socket(socket.AF_INET,socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1",0));port=s.getsockname()[1]
    with tempfile.TemporaryDirectory(prefix="gpt02-partial-pg17-") as temp:
        data=Path(temp)/"data";log=Path(temp)/"pg.log"
        check(run([init,"-D",data,"-U","qa_admin","--auth-host=trust",
                   "--auth-local=trust","--encoding=UTF8","--locale=C",
                   "--no-instructions"],90).returncode==0,"temporary_initdb")
        with (data/"postgresql.conf").open("a",encoding="ascii") as f:
            f.write(f"\nlisten_addresses='127.0.0.1'\nport={port}\n")
            f.write("unix_socket_directories=''\nmax_connections=16\n")
        started=False
        def sql(query,user="qa_admin",db="gpt02_partial_qa"):
            return run([psql,"-h","127.0.0.1","-p",port,"-U",user,"-d",db,
                       "-X","-q","-A","-t","-v","ON_ERROR_STOP=1","-c",query],25)
        def ok(query,user="qa_admin",db="gpt02_partial_qa"):
            result=sql(query,user,db)
            if result.returncode:raise AssertionError("SQL_FAILURE_"+result.stderr[-250:])
            return result.stdout.strip()
        try:
            check(run([ctl,"-D",data,"-l",log,"-w","start"],40).returncode==0,
                  "loopback_pg17_started")
            started=True
            check(ok("SHOW server_version;",db="postgres").startswith("17."),
                  "postgres_version_17")
            ok("CREATE DATABASE gpt02_partial_qa;",db="postgres")
            ddl="""
            BEGIN;
            CREATE ROLE gpt02_partial_qa_reader LOGIN NOINHERIT NOBYPASSRLS
             NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION CONNECTION LIMIT 2;
            REVOKE ALL ON DATABASE gpt02_partial_qa FROM PUBLIC;
            GRANT CONNECT ON DATABASE gpt02_partial_qa TO gpt02_partial_qa_reader;
            CREATE SCHEMA ai_platform;
            REVOKE ALL ON SCHEMA ai_platform FROM PUBLIC;
            GRANT USAGE ON SCHEMA ai_platform TO gpt02_partial_qa_reader;
            CREATE TABLE ai_platform.ai_coding_bridge_commands
              (id uuid PRIMARY KEY,source text,command_type text,status text,
               metadata_json jsonb);
            CREATE TABLE ai_platform.ai_coding_bridge_responses
              (id uuid PRIMARY KEY, command_id uuid REFERENCES ai_platform.ai_coding_bridge_commands(id),
               kind text,created_at timestamptz,checkpoint_json jsonb,metadata_json jsonb);
            ALTER TABLE ai_platform.ai_coding_bridge_commands ENABLE ROW LEVEL SECURITY;
            ALTER TABLE ai_platform.ai_coding_bridge_commands FORCE ROW LEVEL SECURITY;
            ALTER TABLE ai_platform.ai_coding_bridge_responses ENABLE ROW LEVEL SECURITY;
            ALTER TABLE ai_platform.ai_coding_bridge_responses FORCE ROW LEVEL SECURITY;
            GRANT SELECT ON ai_platform.ai_coding_bridge_commands,
              ai_platform.ai_coding_bridge_responses TO gpt02_partial_qa_reader;
            CREATE POLICY scoped_commands ON ai_platform.ai_coding_bridge_commands
              FOR SELECT TO gpt02_partial_qa_reader
              USING(source='ai-core' AND command_type='EXTERNAL_AGENT_WORK');
            CREATE POLICY scoped_responses ON ai_platform.ai_coding_bridge_responses
              FOR SELECT TO gpt02_partial_qa_reader USING(kind='CHECKPOINT');
            COMMIT;"""
            ok(ddl)
            check(ok("""SELECT rolcanlogin::text||'|'||rolbypassrls::text||'|'||
              rolsuper::text||'|'||rolconnlimit::text FROM pg_roles
              WHERE rolname='gpt02_partial_qa_reader'""")=="true|false|false|2",
              "limited_reader_role")
            check(ok("""SELECT relrowsecurity::text||'|'||relforcerowsecurity::text
              FROM pg_class WHERE oid='ai_platform.ai_coding_bridge_responses'::regclass""")=="true|true",
              "force_rls_enabled")
            for verb,q in (
              ("insert","INSERT INTO ai_platform.ai_coding_bridge_responses DEFAULT VALUES;"),
              ("update","UPDATE ai_platform.ai_coding_bridge_responses SET kind='FAILED';"),
              ("delete","DELETE FROM ai_platform.ai_coding_bridge_responses;")):
                check(sql(q,"gpt02_partial_qa_reader").returncode!=0,
                      "reader_cannot_"+verb)
            select="""SELECT r.id::text FROM ai_platform.ai_coding_bridge_responses r
              JOIN ai_platform.ai_coding_bridge_commands c ON c.id=r.command_id
              WHERE r.kind='CHECKPOINT' AND c.source='ai-core'
                AND c.command_type='EXTERNAL_AGENT_WORK'
                AND r.checkpoint_json->>'kind'='GPT02_PARTIAL_CHECKPOINT_V1'
                AND r.checkpoint_json->>'jobId'='GPT02-1782'
                AND c.metadata_json->>'conversationId'='OWNER_01'
                AND c.metadata_json->>'targetConversationId'='SESSION_01'
                AND c.metadata_json->>'assignedClientId'='WORKER_01'
                AND c.metadata_json #>> '{wakeBinding,bindingFingerprint}'='PIN_01'
              ORDER BY CASE
                WHEN r.checkpoint_json->>'checkpointRevision' ~ '^[1-9][0-9]{0,6}$'
                THEN (r.checkpoint_json->>'checkpointRevision')::integer
                ELSE 0 END DESC,
                r.created_at DESC,r.id DESC LIMIT 2"""
            check(ok(select,"gpt02_partial_qa_reader")=="","missing_checkpoint_no_match")
            c="11111111-1111-4111-8111-111111111111"
            a="22222222-2222-4222-8222-222222222222"
            b="33333333-3333-4333-8333-333333333333"
            valid_binding = json.dumps({
                'conversationId':'OWNER_01','targetConversationId':'SESSION_01',
                'assignedClientId':'WORKER_01',
                'wakeBinding':{'bindingFingerprint':'PIN_01'},
            },separators=(',',':'))
            ok(f"""INSERT INTO ai_platform.ai_coding_bridge_commands VALUES
                ('{c}','ai-core','EXTERNAL_AGENT_WORK','RECEIVED','{valid_binding}'::jsonb)""")
            def seed(identifier, revision=4, command_id=c):
                cp=json.dumps({'kind':'GPT02_PARTIAL_CHECKPOINT_V1',
                  'jobId':'GPT02-1782','checkpointRevision':revision},separators=(',',':'))
                ok(f"""INSERT INTO ai_platform.ai_coding_bridge_responses VALUES
                  ('{identifier}','{command_id}','CHECKPOINT',clock_timestamp(),
                   '{cp}'::jsonb,'{{}}'::jsonb)""")
            seed(a)
            check(ok(select,"gpt02_partial_qa_reader")==a,"exact_checkpoint_selected")
            seed(b)
            check(len(ok(select,"gpt02_partial_qa_reader").splitlines())==2,
                  "duplicate_evidence_detected")
            ok(f"""UPDATE ai_platform.ai_coding_bridge_responses
              SET created_at=clock_timestamp()-interval '20 minutes' WHERE id='{b}'""")
            check(ok(select,"gpt02_partial_qa_reader").splitlines()==[a,b],
                  "stale_evidence_still_visible_for_replay_detection")
            ok(f"""UPDATE ai_platform.ai_coding_bridge_responses
              SET kind='COMPLETED' WHERE id IN ('{a}','{b}')""")
            check(ok(select,"gpt02_partial_qa_reader")=="","noncheckpoint_kind_excluded")
            ok(f"UPDATE ai_platform.ai_coding_bridge_responses SET kind='CHECKPOINT' WHERE id='{a}'")
            newer='44444444-4444-4444-8444-444444444444'
            seed(newer,revision=5)
            ordered=ok(select,'gpt02_partial_qa_reader').splitlines()
            check(ordered[0]==newer and ordered[1]==a,
                  'newer_revision_has_precedence_over_old_request')
            check(ok(select.replace("'PIN_01'","'WRONG_BINDING'"),
                  'gpt02_partial_qa_reader')=='','other_browser_binding_not_visible')
            other_cmd='55555555-5555-4555-8555-555555555555'
            other_binding=json.dumps({'conversationId':'OTHER_OWNER','targetConversationId':'OTHER_CHAT',
                 'assignedClientId':'OTHER_WORKER','wakeBinding':{'bindingFingerprint':'OTHER_PIN'}},
                 separators=(',',':'))
            ok(f"""INSERT INTO ai_platform.ai_coding_bridge_commands VALUES
                ('{other_cmd}','ai-core','EXTERNAL_AGENT_WORK','RECEIVED','{other_binding}'::jsonb)""")
            foreign='66666666-6666-4666-8666-666666666666'
            seed(foreign,revision=6,command_id=other_cmd)
            check(ok(select,'gpt02_partial_qa_reader').splitlines()==ordered,
                  'foreign_owner_newer_revision_is_ignored')
            ok(f"""UPDATE ai_platform.ai_coding_bridge_responses
              SET created_at=clock_timestamp()-interval '20 minutes' WHERE id='{newer}'""")
            check(ok(select,'gpt02_partial_qa_reader').splitlines()==[newer,a],
                  'expired_newer_revision_still_blocks_fresh_old_revision')
            print(f"LOCAL_GPT02_PARTIAL_POSTGRES17_QA={passed}/{passed}_PASS",flush=True)
            print("MODEL_CALLS=0 DATABASE_DEV_PROD_CONNECTIONS=0 WAKE_CALLS=0",flush=True)
        finally:
            if started:
                stopped=run([ctl,"-D",data,"-m","fast","-w","stop"],30)
                print("PRIVATE_PG17_STOPPED="+str(stopped.returncode==0),flush=True)
if __name__=="__main__":main()
