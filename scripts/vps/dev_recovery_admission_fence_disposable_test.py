"""Explicit offline PostgreSQL fixture for persistent admission migration."""
from pathlib import Path
from dev_recovery_db_barrier_disposable_test import main, require

MIGRATION = Path(__file__).resolve().parents[1] / "migrations/20261231_core_ai_dev_recovery_admission_fence_DEV_ONLY.sql"
TABLES = ("ai_jobs", "ai_coding_tasks", "ai_coding_runs", "ai_coding_autonomous_tasks",
          "ai_coding_bridge_commands", "gpt02_canonical_publication_intents", "ai_workflow_executions")
ATTEMPT = "a" * 32
FIXTURE = """
CREATE ROLE aicore_dev_runtime LOGIN;
CREATE SCHEMA ai_platform; CREATE SCHEMA auth;
CREATE TABLE ai_platform.ai_jobs(id int PRIMARY KEY,status text,payload_json jsonb DEFAULT '{}',result_json jsonb);
CREATE TABLE ai_platform.ai_coding_tasks(id int PRIMARY KEY,status text,instruction text DEFAULT 'fixture',coding_status text);
CREATE TABLE ai_platform.ai_coding_runs(id int PRIMARY KEY,status text,task_id int);
CREATE TABLE ai_platform.ai_coding_autonomous_tasks(task_id int PRIMARY KEY,status text,cycle_count int DEFAULT 0);
CREATE TABLE ai_platform.ai_coding_bridge_commands(id int PRIMARY KEY,status text,command_type text,
 source text DEFAULT 'chatgpt-mcp-events',instruction text DEFAULT 'fixture',
 metadata_json jsonb NOT NULL DEFAULT '{}',updated_at timestamptz);
CREATE TABLE ai_platform.gpt02_canonical_publication_intents(id int PRIMARY KEY,state text,digest text DEFAULT 'fixture',verified_at timestamptz);
CREATE TABLE ai_platform.ai_workflow_executions(id int PRIMARY KEY,status text,inputs jsonb DEFAULT '{}');
CREATE TABLE ai_platform.ai_coding_bridge_presence(id int);
CREATE TABLE ai_platform.ai_coding_bridge_responses(id int);
CREATE TABLE auth.fixture_identity(id int);
GRANT USAGE ON SCHEMA ai_platform,auth TO aicore_dev_runtime;
GRANT SELECT,INSERT,UPDATE,DELETE ON ALL TABLES IN SCHEMA ai_platform,auth TO aicore_dev_runtime;
"""

def verify(connect, psycopg):
    def exec_as(sql, params=None, role="aicore_dev_runtime"):
        with connect(role) as c:
            with c.cursor() as q:
                q.execute(sql,params)
                return q.fetchall() if q.description else None

    def deny(sql, code="55000", role="aicore_dev_runtime", params=None):
        try:
            exec_as(sql,params,role)
        except psycopg.Error as exc:
            require(exc.sqlstate==code, f"unexpected denial {exc.sqlstate}, expected {code}")
        else:
            raise RuntimeError("unexpected success: " + sql[:80])

    with connect("postgres") as c:
        c.execute(FIXTURE)
        for table in TABLES:
            c.execute("ALTER TABLE ai_platform."+table+" ENABLE ROW LEVEL SECURITY")
            c.execute("CREATE POLICY fixture_dml ON ai_platform."+table+" FOR ALL TO aicore_dev_runtime USING(true) WITH CHECK(true)")
    with connect("postgres") as c:
        c.autocommit=True
        c.execute("CREATE ROLE fixture_extra_reader; ALTER DEFAULT PRIVILEGES IN SCHEMA ai_platform GRANT SELECT ON TABLES TO fixture_extra_reader")
        try:
            c.execute(MIGRATION.read_text())
        except psycopg.Error as e:
            require(e.sqlstate=="P0001" and "CONTROL_ACL_UNEXPECTED" in str(e),"unexpected ACL rejection")
            c.execute("ROLLBACK")
        else: raise RuntimeError("unexpected default ACL accepted")
        require(c.execute("SELECT to_regclass('ai_platform.dev_recovery_admission_fence')").fetchone()==(None,),"failed migration left object")
        c.execute("ALTER DEFAULT PRIVILEGES IN SCHEMA ai_platform REVOKE SELECT ON TABLES FROM fixture_extra_reader; DROP ROLE fixture_extra_reader")
        c.execute(MIGRATION.read_text())
    print("PERSISTENT_FENCE_UNEXPECTED_DEFAULT_ACL_ATOMIC_DENIAL=PASS",flush=True)
    exec_as("ALTER TABLE ai_platform.ai_jobs DISABLE TRIGGER dev_recovery_admission_row",role="postgres")
    deny("SELECT ai_platform.dev_recovery_admission_activate(0,%s)","P0001","postgres",(ATTEMPT,))
    exec_as("ALTER TABLE ai_platform.ai_jobs ENABLE ALWAYS TRIGGER dev_recovery_admission_row",role="postgres")
    # Before fencing ordinary writer works; activation must fail while
    # an earlier writer transaction holds the shared singleton row lock.
    with connect() as writer:
        writer.execute("INSERT INTO ai_platform.ai_jobs VALUES(1,'running','{}',NULL)")
        deny("SELECT ai_platform.dev_recovery_admission_activate(0,%s)", "55P03","postgres",(ATTEMPT,))
        writer.commit()
    exec_as("INSERT INTO ai_platform.ai_jobs(id,status) VALUES (2,'queued'),(3,'running')")
    exec_as("INSERT INTO ai_platform.ai_coding_tasks(id,status,instruction) VALUES(1,'CODING','fixture')")
    exec_as("INSERT INTO ai_platform.ai_coding_runs VALUES(1,'RUNNING',1)")
    exec_as("INSERT INTO ai_platform.ai_coding_autonomous_tasks VALUES(1,'ACTIVE',2)")
    exec_as("INSERT INTO ai_platform.ai_workflow_executions VALUES(1,'running','{}')")
    exec_as("INSERT INTO ai_platform.gpt02_canonical_publication_intents(id,state) VALUES(1,'AUTHORIZED'),(2,'CLAIMED')")
    exec_as("""INSERT INTO ai_platform.ai_coding_bridge_commands(id,status,command_type,metadata_json) VALUES
       (1,'RECEIVED','EXTERNAL_AGENT_WORK','{}'),
       (2,'PROCESSING','EXTERNAL_AGENT_WORK',jsonb_build_object('claimToken','old','assignedClientId','worker','claimedBy','worker','claimLeaseExpiresAt',(now()+interval '90 seconds')::text)),
       (3,'PROCESSING','EXTERNAL_AGENT_WORK',jsonb_build_object('claimToken','expired','assignedClientId','worker','claimedBy','worker','claimLeaseExpiresAt',(now()-interval '90 seconds')::text))""")
    deny("SELECT ai_platform.dev_recovery_admission_activate(0,%s)","42501",params=(ATTEMPT,))
    deny("UPDATE ai_platform.dev_recovery_admission_fence SET active=false","42501")
    deny("SELECT * FROM ai_platform.dev_recovery_admission_fence","42501")
    print("PERSISTENT_FENCE_OWNER_ONLY_AND_ACTIVATION_CONTENTION=PASS",flush=True)

    with connect() as stale:
        stale.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ")
        stale.execute("SELECT count(*) FROM ai_platform.ai_jobs")
        require(exec_as("SELECT ai_platform.dev_recovery_admission_activate(0,%s)",(ATTEMPT,),"postgres")==[(1,)],"activation failed")
        # Coordinator connection already closed. An old snapshot cannot bypass.
        try: stale.execute("INSERT INTO ai_platform.ai_jobs(id,status) VALUES(99,'queued')")
        except psycopg.Error as e: require(e.sqlstate in ("40001","55000"),"stale snapshot wrong denial"); stale.rollback()
        else: raise RuntimeError("stale snapshot bypass")
    proof=exec_as("SELECT ai_platform.dev_recovery_admission_readback(1,%s)",(ATTEMPT,),"postgres")[0][0]
    require(proof["active"] is True and proof["verified_triggers"]==14
            and proof["complete_admission_coverage"] is False,"bad readback")
    deny("SELECT ai_platform.dev_recovery_admission_readback(1,%s)","42501",params=(ATTEMPT,))
    exec_as("ALTER TABLE ai_platform.ai_jobs DISABLE TRIGGER dev_recovery_admission_row",role="postgres")
    deny("SELECT ai_platform.dev_recovery_admission_readback(1,%s)","P0001","postgres",(ATTEMPT,))
    exec_as("ALTER TABLE ai_platform.ai_jobs ENABLE ALWAYS TRIGGER dev_recovery_admission_row",role="postgres")
    print("PERSISTENT_FENCE_EXACT_LAYOUT_AND_GENERATION_READBACK=PASS",flush=True)
    for sql in [
      "INSERT INTO ai_platform.ai_jobs(id,status) VALUES(9,'queued')",
      "INSERT INTO ai_platform.ai_coding_tasks(id,status) VALUES(9,'PENDING')",
      "INSERT INTO ai_platform.ai_coding_runs(id,status) VALUES(9,'RUNNING')",
      "INSERT INTO ai_platform.ai_coding_autonomous_tasks(task_id,status) VALUES(9,'ACTIVE')",
      "INSERT INTO ai_platform.ai_coding_bridge_commands(id,status,command_type) VALUES(9,'RECEIVED','EXTERNAL_AGENT_WORK')",
      "INSERT INTO ai_platform.gpt02_canonical_publication_intents(id,state) VALUES(9,'AUTHORIZED')",
      "INSERT INTO ai_platform.ai_workflow_executions(id,status) VALUES(9,'pending')",
      "UPDATE ai_platform.ai_jobs SET status='running' WHERE id=2",
      "UPDATE ai_platform.ai_coding_autonomous_tasks SET cycle_count=cycle_count+1 WHERE task_id=1",
      "INSERT INTO ai_platform.ai_coding_autonomous_tasks VALUES(1,'ACTIVE',3) ON CONFLICT(task_id) DO UPDATE SET cycle_count=excluded.cycle_count",
      "UPDATE ai_platform.ai_coding_tasks SET status='COMPLETED',coding_status='RUNNING' WHERE id=1",
      "UPDATE ai_platform.gpt02_canonical_publication_intents SET state='CLAIMED' WHERE id=1",
      "UPDATE ai_platform.ai_coding_bridge_commands SET status='PROCESSING' WHERE id=1",
      "UPDATE ai_platform.ai_coding_bridge_commands SET metadata_json=metadata_json||'{\"claimToken\":\"new\"}' WHERE id=2",
      "UPDATE ai_platform.ai_jobs SET status='completed',payload_json='{\"changed\":true}' WHERE id=3",
      "DELETE FROM ai_platform.ai_jobs WHERE id=2",
      "UPDATE ai_platform.ai_coding_bridge_commands SET metadata_json=metadata_json||jsonb_build_object('claimLeaseExpiresAt',(now()+interval '90 seconds')::text) WHERE id=3",
    ]: deny(sql)
    deny("TRUNCATE ai_platform.ai_jobs",role="postgres")
    with connect("postgres") as replica:
        replica.execute("SET LOCAL session_replication_role=replica")
        try:
            replica.execute("INSERT INTO ai_platform.ai_jobs(id,status) VALUES(98,'queued')")
        except psycopg.Error as e:
            require(e.sqlstate=="55000","replica trigger wrong denial"); replica.rollback()
        else: raise RuntimeError("ENABLE ALWAYS trigger bypass")
    with connect("postgres") as owner:
        owner.execute("DELETE FROM ai_platform.dev_recovery_admission_fence")
        try:
            owner.execute("INSERT INTO ai_platform.ai_jobs(id,status) VALUES(97,'queued')")
        except psycopg.Error as e:
            require(e.sqlstate=="P0002","missing singleton wrong denial"); owner.rollback()
        else: raise RuntimeError("missing singleton opened fence")
    print("PERSISTENT_FENCE_ALL_7_INSERTS_CLAIMS_REDRIVE_DELETE_AND_STALE_SNAPSHOT_DENIED=PASS",flush=True)

    exec_as("INSERT INTO ai_platform.ai_coding_bridge_commands(id,status,command_type,metadata_json) VALUES(10,'RECEIVED','EVENT_BINDING','{\"passiveEventBinding\":true}')")
    deny("INSERT INTO ai_platform.ai_coding_bridge_commands(id,status,command_type,metadata_json) VALUES(11,'RECEIVED','EVENT_BINDING','{\"passiveEventBinding\":true,\"assignedClientId\":\"worker\"}')")
    deny("UPDATE ai_platform.ai_coding_bridge_commands SET status='PROCESSING' WHERE id=10")
    exec_as("INSERT INTO auth.fixture_identity VALUES(1)")
    exec_as("INSERT INTO ai_platform.ai_coding_bridge_presence VALUES(1)")
    exec_as("INSERT INTO ai_platform.ai_coding_bridge_responses VALUES(1)")
    exec_as("UPDATE ai_platform.ai_coding_bridge_commands SET metadata_json=metadata_json||jsonb_build_object('claimLeaseExpiresAt',(now()+interval '120 seconds')::text) WHERE id=2")
    exec_as("UPDATE ai_platform.ai_coding_bridge_commands SET status='COMPLETED',metadata_json=(metadata_json-'claimToken'-'claimLeaseExpiresAt')||'{\"completedBy\":\"worker\"}' WHERE id=2")
    exec_as("UPDATE ai_platform.ai_jobs SET status='completed',result_json='{\"ok\":true}' WHERE id=1")
    exec_as("UPDATE ai_platform.ai_coding_tasks SET status='COMPLETED' WHERE id=1")
    exec_as("UPDATE ai_platform.ai_coding_runs SET status='COMPLETED' WHERE id=1")
    exec_as("UPDATE ai_platform.ai_coding_autonomous_tasks SET status='COMPLETED' WHERE task_id=1")
    exec_as("UPDATE ai_platform.ai_workflow_executions SET status='completed' WHERE id=1")
    exec_as("UPDATE ai_platform.gpt02_canonical_publication_intents SET state='VERIFIED',verified_at=now() WHERE id=2")
    print("PERSISTENT_FENCE_PASSIVE_PRESENCE_AUTH_RENEWAL_AND_TERMINAL_ALLOWED=PASS",flush=True)

    deny("SELECT ai_platform.dev_recovery_admission_release(1,%s)","P0001","postgres",("b"*32,))
    deny("SELECT ai_platform.dev_recovery_admission_release(0,%s)","P0001","postgres",(ATTEMPT,))
    deny("SELECT ai_platform.dev_recovery_admission_release(1,%s)","42501",params=(ATTEMPT,))
    require(exec_as("SELECT ai_platform.dev_recovery_admission_release(1,%s)",(ATTEMPT,),"postgres")==[(2,)],"release failed")
    exec_as("INSERT INTO ai_platform.ai_jobs(id,status) VALUES(12,'queued')")
    deny("SELECT ai_platform.dev_recovery_admission_release(1,%s)","P0001","postgres",(ATTEMPT,))
    print("PERSISTENT_FENCE_EXACT_GENERATION_AND_ATTEMPT_RELEASE=PASS",flush=True)

if __name__=="__main__":
    main(verify)
