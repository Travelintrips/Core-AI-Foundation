"""Opt-in real PG17 fixture. No live DB, published port, or image pull."""
import os
import re
import secrets
import shutil
import subprocess
import tempfile
import time

from dev_recovery_db_write_barrier import PostDrainWriteBarrier, BarrierDenied, TABLES

IMAGE = "sha256:69bacad2d537e24ac7f3e54cf875c3f0c2e8a985a40db3f63d27ab777748cd67"
SCHEMA = """
CREATE ROLE aicore_dev_runtime LOGIN;
CREATE SCHEMA ai_platform; CREATE SCHEMA auth;
CREATE TABLE ai_platform.ai_jobs(id int,status text,job_type text,payload_json jsonb);
CREATE TABLE ai_platform.ai_coding_runs(id text,status text);
CREATE TABLE ai_platform.ai_coding_autonomous_tasks(id int,status text);
CREATE TABLE ai_platform.ai_coding_bridge_commands(id int,status text,command_type text,metadata_json jsonb);
CREATE TABLE ai_platform.ai_coding_bridge_presence(id int,lease_expires_at timestamptz);
CREATE TABLE ai_platform.ai_coding_bridge_responses(id int);
CREATE TABLE ai_platform.gpt02_canonical_publication_intents(id int,state text);
CREATE TABLE ai_platform.ai_workflow_executions(id int,status text);
CREATE TABLE auth.fixture_identity(id int);
GRANT USAGE ON SCHEMA ai_platform,auth TO aicore_dev_runtime;
GRANT SELECT,INSERT,UPDATE,DELETE ON ALL TABLES IN SCHEMA ai_platform,auth TO aicore_dev_runtime;
"""


def require(ok, reason):
    if not ok:
        raise RuntimeError(reason)


def cmd(*args):
    return subprocess.check_output(args, text=True, timeout=40).strip()


def verify_fixture(connect, psycopg):
    with connect("postgres") as setup:
        setup.execute(SCHEMA)
    with connect() as a, connect() as b:
        barrier = PostDrainWriteBarrier(a.cursor())
        proof = barrier.acquire()
        require(proof["relations"] == list(TABLES) and not proof["complete_admission_coverage"], "fixture receipt")
        b.execute("SET LOCAL lock_timeout='200ms'")
        try:
            b.execute("INSERT INTO ai_platform.ai_jobs(id,status) VALUES (1,'queued')")
        except psycopg.errors.LockNotAvailable:
            b.rollback()
        else:
            raise RuntimeError("work write not blocked")
        b.execute("INSERT INTO auth.fixture_identity VALUES (1)")
        b.commit()
        print("REAL_PG17_WORK_WRITE_BLOCKED_AUTH_WRITE_UNBLOCKED=PASS", flush=True)
        require(barrier.readback() == proof, "fixture receipt changed")
        a.rollback()
        try:
            barrier.readback()
        except BarrierDenied:
            pass
        else:
            raise RuntimeError("released transaction accepted")
        b.execute("INSERT INTO ai_platform.ai_jobs(id,status) VALUES (1,'queued')")
        b.commit()
        print("REAL_PG17_RELEASE_REOPENS_WRITE_STALE_RECEIPT_DENIED=PASS", flush=True)
        try:
            PostDrainWriteBarrier(a.cursor()).acquire()
        except BarrierDenied as exc:
            require(str(exc) == "DB_BARRIER_PRE_DRAIN_WORK_PRESENT", "wrong active-work denial")
            require(a.info.transaction_status == 0, "failed acquire did not roll back")
        else:
            raise RuntimeError("active work not rejected")
        print("REAL_PG17_ACTIVE_WORK_DENIED_BEFORE_LOCK=PASS", flush=True)
        b.execute("DELETE FROM ai_platform.ai_jobs")
        b.commit()
        b.execute("LOCK TABLE ai_platform.ai_jobs IN ROW EXCLUSIVE MODE")
        try:
            PostDrainWriteBarrier(a.cursor()).acquire()
        except psycopg.errors.LockNotAvailable:
            require(a.info.transaction_status == 0, "lock contention rollback failed")
        else:
            raise RuntimeError("contention accepted")
        b.rollback()
        print("REAL_PG17_NOWAIT_CONTENTION_DENIED=PASS", flush=True)

    # Reproduce current DEV runtime grants in the fixture only. Do not
    # expand live grants to force the barrier to pass.
    with connect("postgres") as setup:
        setup.execute("""
            REVOKE INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA ai_platform FROM aicore_dev_runtime;
            GRANT UPDATE ON ai_platform.ai_coding_autonomous_tasks TO aicore_dev_runtime;
            GRANT INSERT, UPDATE ON ai_platform.ai_coding_bridge_commands,
                ai_platform.ai_coding_bridge_presence, ai_platform.ai_coding_bridge_responses TO aicore_dev_runtime;
            GRANT INSERT ON ai_platform.ai_coding_runs, ai_platform.ai_jobs,
                ai_platform.gpt02_canonical_publication_intents TO aicore_dev_runtime;
        """)
    with connect() as restricted:
        try:
            PostDrainWriteBarrier(restricted.cursor()).acquire()
        except psycopg.errors.InsufficientPrivilege:
            require(restricted.info.transaction_status == 0, "insufficient privilege rollback failed")
        else:
            raise RuntimeError("restricted fixture unexpectedly acquired write barrier")
        print("REAL_PG17_CURRENT_DEV_GRANT_SHAPE_DENIES_BARRIER=PASS", flush=True)


def main(verify=verify_fixture):
    require(os.environ.get("CST_TEST_ISOLATED_PG") == "1", "explicit fixture opt-in required")
    import psycopg
    root = tempfile.mkdtemp(prefix="pr2085-pg-")
    socket = os.path.join(root, "socket")
    os.mkdir(socket, 0o777)
    os.chmod(socket, 0o777)
    name = "pr2085-pg-barrier-" + secrets.token_hex(6)
    cid = None
    try:
        cid = cmd("docker", "create", "--pull", "never", "--name", name,
                  "--network", "none", "--memory", "256m", "--cpus", "0.5",
                  "--pids-limit", "128", "--tmpfs", "/var/lib/postgresql/data:rw,size=256m",
                  "--mount", "type=bind,src=" + socket + ",dst=/var/run/postgresql",
                  "-e", "POSTGRES_HOST_AUTH_METHOD=trust", IMAGE, "postgres",
                  "-c", "listen_addresses=", "-c", "shared_buffers=32MB", "-c", "max_connections=10")
        require(bool(re.fullmatch("[0-9a-f]{64}", cid)), "invalid fixture id")
        cmd("docker", "start", cid)

        def connect(role="aicore_dev_runtime"):
            # Exact disposable Unix socket, no DSN or network fallback.
            return psycopg.connect(host=socket, dbname="postgres", user=role,
                                   connect_timeout=2)

        for _ in range(20):
            require(cmd("docker", "inspect", "--format", "{{.State.Running}}", cid) == "true",
                    "fixture exited")
            try:
                with connect("postgres") as setup:
                    setup.execute("SELECT 1")
                if "init process complete" in cmd("docker", "logs", cid):
                    break
            except psycopg.OperationalError:
                pass
            time.sleep(1)
        else:
            raise RuntimeError("fixture unavailable")
        verify(connect, psycopg)
    finally:
        if cid:
            cmd("docker", "rm", "-f", cid)
        shutil.rmtree(root)
        print("DISPOSABLE_PG_FIXTURE_REMOVED=PASS", flush=True)


if __name__ == "__main__":
    main()
