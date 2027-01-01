#!/usr/bin/env python3
"""Run real HTTP/Drizzle/Ed25519 checks against disposable loopback PG17.

DEV and PROD are never connected. This is a local integration proof, NOT
live browser callback/OTP/worker delivery. The Vitest file uses synthetic HTTP
authentication and pairing, blocks notification/model side effects, and binds
the REAL PostgreSQL17 Drizzle pool to the actual staged command/ACK writer.
The older continuation cases use a synthetic wake queue.
"""
from pathlib import Path
import os
import shutil
import socket
import subprocess
import uuid
from contextlib import contextmanager

BIN = Path(r"C:\Program Files\PostgreSQL\17\bin")
ROOT = Path(__file__).resolve().parents[2]

@contextmanager
def fixture_directory():
    # Python 3.13+ TemporaryDirectory uses a private ACL on Windows that
    # PostgreSQL's restricted initdb token cannot traverse. Create a unique
    # disposable directory under this authorized worktree, inheriting its ACL.
    directory = ROOT / (".gpt02-http-pg17-e2e-" + uuid.uuid4().hex)
    directory.mkdir()
    try:
        yield directory
    finally:
        # Never remove a live private database if pg_ctl stop failed.
        if (directory / "data" / "postmaster.pid").exists():
            print("PRIVATE_PG17_FIXTURE_RETAINED=" + str(directory), flush=True)
        else:
            shutil.rmtree(directory)


def call(argv, timeout=60, env=None, cwd=None):
    executable = Path(str(argv[0])).name.lower()
    is_ctl = executable == "pg_ctl.exe"
    return subprocess.run(
        [str(x) for x in argv],
        cwd=str(cwd) if cwd else None,
        stdout=subprocess.DEVNULL if is_ctl else subprocess.PIPE,
        stderr=subprocess.DEVNULL if is_ctl else subprocess.PIPE,
        text=True, encoding="utf-8", errors="replace",
        timeout=timeout,
        env={**os.environ, **(env or {})},
        creationflags=0x08000000 if os.name == "nt" else 0,
    )


def must(result, label):
    if result.returncode != 0:
        raise RuntimeError(label + ": " +
                           str(result.stderr or result.stdout)[-1200:])


def main():
    init, ctl, psql = (BIN / n for n in ("initdb.exe", "pg_ctl.exe", "psql.exe"))
    for executable in (init, ctl, psql):
        if not executable.is_file():
            raise RuntimeError("PG17_BINARIES_MISSING")
    pnpm = shutil.which("pnpm.cmd") or shutil.which("pnpm")
    if not pnpm:
        raise RuntimeError("PNPM_NOT_FOUND")
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    with fixture_directory() as directory:
        data = directory / "data"
        log = directory / "postgres.log"
        must(call([init, "-D", data, "-U", "gpt02_test_admin",
                   "--auth-local=trust", "--auth-host=trust",
                   "--encoding=UTF8", "--locale=C", "--no-instructions"], 90),
             "TEMP_POSTGRES_INIT_FAILED")
        with (data / "postgresql.conf").open("a", encoding="ascii") as conf:
            conf.write("\nlisten_addresses='127.0.0.1'\n")
            conf.write(f"port={port}\n")
            conf.write("unix_socket_directories=''\nmax_connections=15\n")
        started = False

        def psql_query(statement, database="gpt02_partial_e2e"):
            return call([psql, "-h", "127.0.0.1", "-p", str(port),
                         "-d", database, "-U", "gpt02_test_admin",
                         "-X", "-q", "-v", "ON_ERROR_STOP=1", "-c", statement], 30)

        try:
            must(call([ctl, "-D", data, "-l", log, "-w", "start"], 45),
                 "TEMP_POSTGRES_START_FAILED")
            started = True
            print("TEMP_PG17_LOCALHOST_STARTED=true", flush=True)
            must(psql_query("CREATE DATABASE gpt02_partial_e2e;", "postgres"),
                 "TEMP_DB_CREATE_FAILED")
            setup = """
            CREATE SCHEMA ai_platform;
            CREATE ROLE gpt02_partial_e2e_runtime LOGIN NOINHERIT NOSUPERUSER
              NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION;
            GRANT CONNECT ON DATABASE gpt02_partial_e2e
              TO gpt02_partial_e2e_runtime;
            CREATE TABLE ai_platform.ai_coding_tasks (
              id uuid PRIMARY KEY, repository text NOT NULL,
              commit_sha text NOT NULL, status text NOT NULL);
            INSERT INTO ai_platform.ai_coding_tasks VALUES
              ('55555555-5555-4555-8555-555555555555','Travelintrips/Core-AI-Foundation',repeat('a',40),'READY_REVIEW'),
              ('66666666-6666-4666-8666-666666666666','Travelintrips/Core-AI-Foundation',repeat('b',40),'READY_REVIEW'),
              ('88888888-8888-4888-8888-888888888888','Travelintrips/Core-AI-Foundation',repeat('a',40),'READY_REVIEW');
            CREATE TABLE ai_platform.ai_coding_bridge_commands (
              id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
              task_id uuid REFERENCES ai_platform.ai_coding_tasks(id) ON DELETE SET NULL,
              external_command_id text NOT NULL DEFAULT gen_random_uuid()::text,
              source text NOT NULL, command_type text NOT NULL,
              instruction text NOT NULL DEFAULT '', authority_json jsonb NOT NULL DEFAULT '{}',
              status text NOT NULL DEFAULT 'RECEIVED', metadata_json jsonb NOT NULL,
              received_at timestamptz NOT NULL DEFAULT now(), processed_at timestamptz,
              created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
              UNIQUE(source,external_command_id));
            CREATE TABLE ai_platform.ai_coding_bridge_responses (
              id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
              task_id uuid REFERENCES ai_platform.ai_coding_tasks(id) ON DELETE SET NULL,
              command_id uuid NOT NULL REFERENCES
                ai_platform.ai_coding_bridge_commands(id),
              kind text NOT NULL, message text NOT NULL DEFAULT '', acknowledged_at timestamptz,
              created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
              checkpoint_json jsonb NOT NULL DEFAULT '{}', metadata_json jsonb NOT NULL DEFAULT '{}');
            GRANT USAGE ON SCHEMA ai_platform TO gpt02_partial_e2e_runtime;
            -- SELECT FOR SHARE requires UPDATE on at least one column;
            -- fixture-only grants, not a production/runtime migration.
            GRANT SELECT, UPDATE(id) ON ai_platform.ai_coding_tasks TO gpt02_partial_e2e_runtime;
            GRANT SELECT,INSERT,UPDATE ON
              ai_platform.ai_coding_bridge_commands,
              ai_platform.ai_coding_bridge_responses
              TO gpt02_partial_e2e_runtime;
            -- Disposable fixture equivalents of existing read-only guards.
            CREATE TABLE ai_platform.ai_coding_bridge_reconciliation_ledger (command_id uuid PRIMARY KEY);
            CREATE TABLE ai_platform.gpt02_dev_recovery_reservations (candidate_command_id uuid PRIMARY KEY);
            CREATE TABLE ai_platform.gpt02_dev_recovery_command_links (child_command_id uuid PRIMARY KEY);
            CREATE FUNCTION ai_platform.is_dev_bridge_command_reconciled(uuid) RETURNS boolean
              LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,ai_platform AS
              'SELECT EXISTS(SELECT 1 FROM ai_platform.ai_coding_bridge_reconciliation_ledger WHERE command_id=$1)';
            CREATE FUNCTION ai_platform.gpt02_dev_generic_claim_allowed(uuid) RETURNS boolean
              LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,ai_platform AS
              'SELECT $1 IS NOT NULL AND NOT EXISTS(SELECT 1 FROM ai_platform.gpt02_dev_recovery_reservations WHERE candidate_command_id=$1) AND NOT EXISTS(SELECT 1 FROM ai_platform.gpt02_dev_recovery_command_links WHERE child_command_id=$1)';
            REVOKE ALL ON FUNCTION ai_platform.is_dev_bridge_command_reconciled(uuid),ai_platform.gpt02_dev_generic_claim_allowed(uuid) FROM PUBLIC;
            GRANT EXECUTE ON FUNCTION ai_platform.is_dev_bridge_command_reconciled(uuid),ai_platform.gpt02_dev_generic_claim_allowed(uuid) TO gpt02_partial_e2e_runtime;
            ALTER TABLE ai_platform.ai_coding_bridge_commands
              ENABLE ROW LEVEL SECURITY;
            ALTER TABLE ai_platform.ai_coding_bridge_responses
              ENABLE ROW LEVEL SECURITY;
            CREATE POLICY bound_commands ON ai_platform.ai_coding_bridge_commands
              FOR ALL TO gpt02_partial_e2e_runtime
              USING (metadata_json->>'conversationId' =
                current_setting('app.ai_core_mcp_channel', true))
              WITH CHECK (metadata_json->>'conversationId' =
                current_setting('app.ai_core_mcp_channel', true));
            CREATE POLICY bound_responses ON ai_platform.ai_coding_bridge_responses
              FOR ALL TO gpt02_partial_e2e_runtime
              USING (EXISTS (
                SELECT 1 FROM ai_platform.ai_coding_bridge_commands c
                 WHERE c.id=command_id
                   AND c.metadata_json->>'conversationId' =
                       current_setting('app.ai_core_mcp_channel', true)))
              WITH CHECK (EXISTS (
                SELECT 1 FROM ai_platform.ai_coding_bridge_commands c
                 WHERE c.id=command_id
                   AND c.metadata_json->>'conversationId' =
                       current_setting('app.ai_core_mcp_channel', true)));
            """
            must(psql_query(setup), "TEMP_SCHEMA_ROLE_RLS_SETUP_FAILED")
            print("TEMP_PG17_ROLE_RLS_READY=true", flush=True)
            env = {
                "CST_GPT02_PG17_DISPOSABLE": "true",
                "CST_GPT02_PG17_PORT": str(port),
                "APP_ENV": "development",
                "NODE_ENV": "test",
                "CI": "true",
                "NO_COLOR": "1",
                "SUPABASE_URL_DEV": "https://xssrfshdrtdfupgqwfdw.supabase.co",
                # Deliberately invalid: the real @workspace/db module MUST NOT
                # access a live Supabase database in this isolated test.
                "SUPABASE_DEV_DATABASE_URL":
                    "postgresql://never:connect@127.0.0.1:1/blocked",
            }
            result = call([
                pnpm, "--filter", "@workspace/api-server", "exec", "vitest",
                "run", "src/routes/__tests__/gpt02-partial-http-pg17-integration.test.ts",
                "--reporter=dot", "--no-cache",
                * (["-t", "batch claim atomically binds each part"]
                   if os.environ.get("CST_GPT02_PG17_BATCH_CLAIM_ONLY") == "true" else
                   ["-t", "batch aggregate readback rejects incomplete"]
                   if os.environ.get("CST_GPT02_PG17_BATCH_RECEIPT_ONLY") == "true" else
                   ["-t", "batch staging atomically persists exact parts"]
                   if os.environ.get("CST_GPT02_PG17_BATCH_STAGE_ONLY") == "true" else
                   ["-t", "batch preflight validates large exact evidence"]
                   if os.environ.get("CST_GPT02_PG17_BATCH_ONLY") == "true" else []),
            ], 180, env=env, cwd=ROOT)
            print("GPT02_HTTP_PG17_TEST_EXIT=" + str(result.returncode),
                  flush=True)
            output = (result.stdout or "") + "\n" + (result.stderr or "")
            filtered = [line for line in output.splitlines()
                        if ("Test Files" in line or "Tests " in line or
                            "Error" in line or "FAIL" in line or "passed" in line)]
            for line in filtered[-14:]:
                print(ascii(line[:300]), flush=True)
            if result.returncode != 0:
                print("TEST_OUTPUT_TAIL=" + ascii(output[-5300:]), flush=True)
                raise RuntimeError("HTTP_REAL_PG17_INTEGRATION_FAILED")
            print("GPT02_HTTP_PG17_REAL_DRIVER_E2E=PASS_NO_LIVE_DEV", flush=True)
            print("MODEL_CALLS=0 WORKER_DISPATCH=0 LIVE_DB_CONNECTIONS=0", flush=True)
        finally:
            if started:
                status = call([ctl, "-D", data, "-m", "fast", "-w", "stop"], 30)
                print("PRIVATE_PG17_STOPPED=" +
                      str(status.returncode == 0), flush=True)


if __name__ == "__main__":
    main()
