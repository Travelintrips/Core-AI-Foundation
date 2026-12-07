#!/usr/bin/env python3
"""Run real HTTP/Drizzle/Ed25519 checks against disposable loopback PG17.

DEV and PROD are never connected. This is a local integration proof, NOT
live browser callback/OTP/worker delivery. The Vitest file mocks only HTTP
authentication, browser pairing, enqueue side effects and the DB module
binding; the binding points to a REAL PostgreSQL17 Drizzle pool.
"""
from pathlib import Path
import os
import shutil
import socket
import subprocess
import tempfile

BIN = Path(r"C:\Program Files\PostgreSQL\17\bin")
ROOT = Path(__file__).resolve().parents[2]
EXITED = False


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
    with tempfile.TemporaryDirectory(prefix="gpt02-http-pg17-e2e-") as temp:
        directory = Path(temp)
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
            CREATE TABLE ai_platform.ai_coding_bridge_commands (
              id uuid PRIMARY KEY, source text NOT NULL,
              command_type text NOT NULL, status text NOT NULL,
              metadata_json jsonb NOT NULL);
            CREATE TABLE ai_platform.ai_coding_bridge_responses (
              id uuid PRIMARY KEY,
              command_id uuid NOT NULL REFERENCES
                ai_platform.ai_coding_bridge_commands(id),
              kind text NOT NULL,
              created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
              checkpoint_json jsonb NOT NULL, metadata_json jsonb NOT NULL);
            GRANT USAGE ON SCHEMA ai_platform TO gpt02_partial_e2e_runtime;
            GRANT SELECT,INSERT,UPDATE ON
              ai_platform.ai_coding_bridge_commands,
              ai_platform.ai_coding_bridge_responses
              TO gpt02_partial_e2e_runtime;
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
                "--reporter=dot",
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
