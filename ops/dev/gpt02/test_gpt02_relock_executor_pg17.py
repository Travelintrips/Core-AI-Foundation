#!/usr/bin/env python3
"""Exercise the review-only executor transition in a disposable PostgreSQL 17.6.

Run from any directory with Python 3 and Docker available. The image is pinned;
the container has no network, published ports, host bind mounts or live data.
All connections use trust authentication on loopback *inside* that container.
The fixed password literal below is synthetic fixture state, never a credential
used for authentication. No DEV/PROD connection or credential path is accepted.

This harness intentionally tests a non-superuser postgres role. fixture_root is
used only to construct/damage/inspect the disposable fixture and clean it up.
The owner membership granted in one fixture step is NOT an application recipe:
the real connection currently lacks that access and must fail atomically.
"""

from __future__ import annotations

import hashlib
import json
from pathlib import Path
import re
import shutil
import subprocess
import sys
import time
import uuid


IMAGE = (
    "postgres:17.6-alpine@sha256:"
    "ef257d85f76e48da1c64832459b59fcaba1a4dac97bf5d7450c77753542eee94"
)
HERE = Path(__file__).resolve().parent
EXECUTOR = "dev_gpt02_relock_executor"
AUDITOR = "dev_gpt02_relock_catalog_auditor"
WRITER = "dev_gpt02_attestor_evidence"
READER = "dev_gpt02_task_990201_0123456789ab"
FIXED_ROLES = (WRITER, "dev_gpt02_issuer_evidence", "gpt02_issuer_evidence_reader")
TABLES = (
    "approvals", "operator_links", "receipts", "core_identity_receipts",
    "post_consumption_fences", "issuer_evidences", "issuer_lease_consumptions",
)
PHASES = (
    "relock_expired_phase_a", "relock_expired_phase_b",
    "relock_reader_phase_a", "relock_reader_phase_b",
)
OLD_PIN = "session_user <> 'dev_gpt02_relock_catalog_auditor'"
NEW_PIN = "session_user <> 'dev_gpt02_relock_executor'"


class FixtureFailure(RuntimeError):
    pass


class Harness:
    def __init__(self) -> None:
        self.name = "gpt02-executor-qa-" + uuid.uuid4().hex[:16]
        self.started = False
        self.passed = 0
        self.children: list[subprocess.Popen[str]] = []
        self.candidate = (HERE / "gpt02_relock_executor_stage.CANDIDATE.sql").read_text()
        self.snapshot = (HERE / "fixtures/relock_before_executor.sql").read_text()
        self.inventory = (HERE / "gpt02_relock_executor_privileges_readonly.sql").read_text()
        self.attestation = (HERE / "gpt02_relock_executor_attest_readonly.sql").read_text()
        self.abort = (HERE / "gpt02_relock_executor_abort.CANDIDATE.sql").read_text()
        self.expected_bodies: dict[str, tuple[str, str]] = {}
        pattern = re.compile(
            r"CREATE OR REPLACE FUNCTION ([^(]+)\(([^)]*)\).*?"
            r"AS \$function\$(.*?)\$function\$;", re.S,
        )
        for name, args, body in pattern.findall(self.snapshot):
            signature = name + ("(name)" if args else "()")
            if body.count(OLD_PIN) != 1:
                raise FixtureFailure("fixture must contain exactly one caller pin per function")
            self.expected_bodies[signature] = (
                hashlib.sha256(body.encode()).hexdigest(),
                hashlib.sha256(body.replace(OLD_PIN, NEW_PIN).encode()).hexdigest(),
            )
        if len(self.expected_bodies) != 5:
            raise FixtureFailure("fixture must contain exactly five function bodies")

    def passed_case(self, name: str) -> None:
        self.passed += 1
        print(json.dumps({"stage": "DISPOSABLE_PG17", "case": name, "status": "PASS"}), flush=True)

    def docker(self, *args: str, timeout: int = 45) -> subprocess.CompletedProcess[str]:
        return subprocess.run(["docker", *args], text=True, capture_output=True, timeout=timeout)

    def psql_command(self, user: str) -> list[str]:
        if not re.fullmatch(r"[a-z_][a-z_0-9]*", user):
            raise FixtureFailure("fixture role name rejected")
        return ["docker", "exec", "-i", self.name, "psql", "-X", "-q", "-w",
                "-v", "ON_ERROR_STOP=1", "-h", "127.0.0.1", "-U", user,
                "-d", "postgres", "-A", "-t"]

    def query(self, user: str, statement: str, expect_error: str | None = None) -> str:
        result = subprocess.run(self.psql_command(user), input=statement, text=True,
                                capture_output=True, timeout=30)
        if expect_error is not None:
            if result.returncode == 0 or expect_error not in result.stderr:
                headline = next((line for line in result.stderr.splitlines()
                                 if "ERROR:" in line or "FATAL:" in line),
                                "unexpected SQL success" if result.returncode == 0 else "SQL failed without headline")
                raise FixtureFailure("expected denial " + expect_error + "; observed " + headline[:240])
            return result.stderr
        if result.returncode != 0:
            # All input/data here are synthetic, but do not dump SQL bodies or
            # catalog rows. A PostgreSQL error headline is sufficient to debug.
            headline = next((line for line in result.stderr.splitlines()
                             if "ERROR:" in line or "FATAL:" in line), "SQL failed")
            raise FixtureFailure(headline[:240])
        return result.stdout.strip()

    def scalar(self, statement: str, user: str = "fixture_root") -> str:
        return self.query(user, statement)

    def require(self, statement: str, explanation: str) -> None:
        if self.scalar(statement) != "t":
            raise FixtureFailure(explanation)

    def start_query(self, user: str, statement: str) -> subprocess.Popen[str]:
        process = subprocess.Popen(self.psql_command(user), stdin=subprocess.PIPE,
                                   stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        assert process.stdin is not None
        process.stdin.write(statement)
        process.stdin.close()
        process.stdin = None
        self.children.append(process)
        return process

    def wait_for(self, predicate, explanation: str, timeout: float = 5.0) -> None:
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            if predicate():
                return
            time.sleep(0.05)
        raise FixtureFailure(explanation)

    def start_session(self, user: str) -> subprocess.Popen[str]:
        process = self.start_query(user, "SELECT pg_sleep(45);\n")
        self.wait_for(lambda: self.scalar(
            f"SELECT count(*)=1 FROM pg_stat_activity WHERE usename='{user}' "
            "AND query LIKE 'SELECT pg_sleep%';"
        ) == "t", "fixture target session did not start")
        return process

    def finish_killed_session(self, process: subprocess.Popen[str]) -> None:
        _, error = process.communicate(timeout=5)
        if process.returncode == 0 or "terminating connection" not in error:
            raise FixtureFailure("fixture backend termination was not observed by client")

    def state(self) -> str:
        # Digest every relevant catalog field; no password/verifier is emitted.
        return self.scalar("""
          SELECT encode(sha256(convert_to(json_build_object(
            'functions',(SELECT json_agg(row_to_json(x) ORDER BY identity) FROM (
              SELECT p.oid::regprocedure::text identity,p.prosrc,p.proacl,p.proconfig,p.proowner
              FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
              WHERE n.nspname IN ('gpt02_private','gpt02_relock_audit')) x),
            'roles',(SELECT json_agg(row_to_json(r) ORDER BY rolname) FROM pg_authid r
              WHERE rolname IN ('dev_gpt02_relock_executor','dev_gpt02_relock_catalog_auditor',
                'dev_gpt02_attestor_evidence','dev_gpt02_issuer_evidence','gpt02_issuer_evidence_reader')),
            'memberships',(SELECT json_agg(row_to_json(m) ORDER BY roleid,member,grantor)
              FROM pg_auth_members m WHERE roleid='dev_gpt02_relock_executor'::regrole
                OR member='dev_gpt02_relock_executor'::regrole),
            'schemas',(SELECT json_agg(row_to_json(n) ORDER BY nspname)
              FROM pg_namespace n WHERE nspname IN ('gpt02_private','gpt02_relock_audit'))
            )::text,'UTF8')),'hex');
        """)

    def rejected_candidate(self, error: str, case: str) -> None:
        before = self.state()
        self.query("postgres", self.candidate, expect_error=error)
        if self.state() != before:
            raise FixtureFailure("failed candidate was not atomic: " + case)
        self.passed_case(case)

    def attest(self) -> dict:
        result = json.loads(self.query("postgres", self.attestation))
        if any(result.get(key) is not False for key in (
            "authorizationGranted", "signingPermitted", "dispatchPermitted",
            "targetHostVerifiedByThisQuery", "serviceOrTimerVerifiedByThisQuery",
        )) or result.get("releaseDecision") != "NO_GO":
            raise FixtureFailure("catalog readback made an authorization, service or host claim")
        if result.get("auditorVerifierPreservation") != "NOT_PROVED_BY_PRESENCE_READBACK":
            raise FixtureFailure("catalog readback claimed auditor preservation from presence")
        text = json.dumps(result)
        if "SCRAM-SHA-" in text or "disposable-fixture-state-only" in text:
            raise FixtureFailure("catalog readback emitted a fixture credential or verifier")
        return result

    def bootstrap(self) -> None:
        if shutil.which("docker") is None:
            raise FixtureFailure("Docker is required; no live-database fallback exists")
        result = self.docker("run", "--rm", "-d", "--network", "none", "--name", self.name,
                             "-e", "POSTGRES_USER=fixture_root",
                             "-e", "POSTGRES_HOST_AUTH_METHOD=trust", IMAGE)
        if result.returncode:
            raise FixtureFailure("could not start pinned, network-isolated PostgreSQL fixture")
        self.started = True
        isolation = self.docker("inspect", "--format", '{{json .HostConfig}}', self.name)
        config = json.loads(isolation.stdout) if isolation.returncode == 0 else {}
        if (config.get("NetworkMode") != "none" or config.get("Binds")
                or config.get("PortBindings") or config.get("PublishAllPorts")):
            raise FixtureFailure("fixture isolation did not match network-none/no-host-bind/no-port policy")
        deadline = time.monotonic() + 30
        while time.monotonic() < deadline:
            ready = subprocess.run(self.psql_command("fixture_root"), input="SELECT 1;",
                                   capture_output=True, text=True, timeout=3)
            if ready.returncode == 0 and ready.stdout.strip() == "1":
                break
            time.sleep(0.2)
        else:
            raise FixtureFailure("disposable PostgreSQL readiness timed out")
        if self.scalar("SELECT current_setting('server_version');") != "17.6":
            raise FixtureFailure("fixture is not the reviewed PostgreSQL 17.6")
        self.query("fixture_root", f"""
          CREATE ROLE postgres LOGIN CREATEROLE INHERIT NOSUPERUSER NOCREATEDB
            NOREPLICATION NOBYPASSRLS PASSWORD NULL;
          GRANT CREATE ON DATABASE postgres TO postgres;
          GRANT SELECT ON pg_authid TO postgres;
          GRANT pg_signal_backend,pg_read_all_stats TO postgres;
          CREATE ROLE gpt02_store_owner NOLOGIN NOINHERIT NOSUPERUSER NOCREATEROLE
            NOCREATEDB NOREPLICATION NOBYPASSRLS;
          CREATE ROLE {EXECUTOR} NOLOGIN NOINHERIT NOSUPERUSER NOCREATEROLE
            NOCREATEDB NOREPLICATION NOBYPASSRLS CONNECTION LIMIT 1 PASSWORD NULL;
          GRANT {EXECUTOR} TO postgres WITH ADMIN TRUE, INHERIT FALSE, SET FALSE;
          CREATE ROLE {AUDITOR} NOLOGIN NOINHERIT NOSUPERUSER NOCREATEROLE
            NOCREATEDB NOREPLICATION NOBYPASSRLS CONNECTION LIMIT 0
            PASSWORD 'disposable-fixture-state-only';
          CREATE SCHEMA gpt02_relock_audit AUTHORIZATION postgres;
          REVOKE ALL ON SCHEMA gpt02_relock_audit FROM PUBLIC;
          CREATE SCHEMA gpt02_private AUTHORIZATION gpt02_store_owner;
          REVOKE ALL ON SCHEMA gpt02_private FROM PUBLIC;
          GRANT USAGE ON SCHEMA gpt02_private TO postgres;
          GRANT USAGE ON SCHEMA gpt02_relock_audit TO {AUDITOR};
          CREATE TABLE gpt02_relock_audit.writer_issuance_watchdog (
            role_name name NOT NULL,task_id bigint NOT NULL CHECK(task_id>139),
            scope_sha256 text NOT NULL UNIQUE CHECK(scope_sha256~'^[0-9a-f]{{64}}$'),
            created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
            previous_valid_until timestamptz,expires_at timestamptz NOT NULL,
            cleaned_at timestamptz,
            PRIMARY KEY(role_name,task_id),
            CHECK(expires_at>created_at AND expires_at<=created_at+interval '120 seconds'),
            CHECK(cleaned_at IS NULL OR cleaned_at>=created_at));
          ALTER TABLE gpt02_relock_audit.writer_issuance_watchdog OWNER TO postgres;
          CREATE UNIQUE INDEX writer_one_pending ON gpt02_relock_audit.writer_issuance_watchdog(role_name)
            WHERE cleaned_at IS NULL;
          CREATE TABLE gpt02_relock_audit.reader_issuance_watchdog (
            role_name name NOT NULL,task_id bigint NOT NULL,
            expires_at timestamptz NOT NULL,cleaned_at timestamptz,
            PRIMARY KEY(role_name,task_id));
          ALTER TABLE gpt02_relock_audit.reader_issuance_watchdog OWNER TO postgres;
          CREATE UNIQUE INDEX reader_one_pending ON gpt02_relock_audit.reader_issuance_watchdog(role_name)
            WHERE cleaned_at IS NULL;
        """)
        for role in FIXED_ROLES:
            self.query("fixture_root", f"""
              CREATE ROLE {role} NOLOGIN NOINHERIT NOSUPERUSER NOCREATEROLE NOCREATEDB
                NOREPLICATION NOBYPASSRLS CONNECTION LIMIT 0 PASSWORD NULL;
              GRANT {role} TO postgres WITH ADMIN TRUE, INHERIT FALSE, SET FALSE;
            """)
        for table in TABLES:
            self.query("fixture_root", f"""
              CREATE TABLE gpt02_private.{table}(id bigint,marker text);
              ALTER TABLE gpt02_private.{table} OWNER TO gpt02_store_owner;
              ALTER TABLE gpt02_private.{table} ENABLE ROW LEVEL SECURITY;
              ALTER TABLE gpt02_private.{table} FORCE ROW LEVEL SECURITY;
              REVOKE ALL ON gpt02_private.{table} FROM PUBLIC;
            """)
        self.query("fixture_root", self.snapshot)
        for phase in PHASES:
            self.query("fixture_root", f"""
              REVOKE ALL ON FUNCTION gpt02_relock_audit.{phase}() FROM PUBLIC;
              GRANT EXECUTE ON FUNCTION gpt02_relock_audit.{phase}() TO {AUDITOR};
            """)
        self.query("fixture_root", """
          REVOKE ALL ON FUNCTION gpt02_private.revoke_expired_scoped_reader_grants(name) FROM PUBLIC;
          GRANT EXECUTE ON FUNCTION gpt02_private.revoke_expired_scoped_reader_grants(name) TO postgres;
        """)
        self.require("SELECT NOT rolsuper FROM pg_roles WHERE rolname='postgres';",
                     "fixture admin must not be superuser")

    def stage_tests(self) -> None:
        before = self.state()
        report = self.attest()
        if report["stagedCatalogMatches"] or report["postRunCatalogMatches"]:
            raise FixtureFailure("pre-transition catalog incorrectly matched after-state pins")
        if self.state() != before:
            raise FixtureFailure("read-only attestation changed the fixture")
        self.passed_case("attestation_rejects_pre_transition_state_without_mutation")
        self.rejected_candidate("EXECUTOR_STAGE_EXISTING_HELPER_OWNER_ACCESS_REQUIRED",
                                "existing_helper_owner_access_missing_is_atomic")
        # Fixture-only modeling of a *pre-existing* authorized owner path. Never
        # run this grant on DEV as a workaround for the preceding blocker.
        self.query("fixture_root", "GRANT gpt02_store_owner TO postgres WITH ADMIN FALSE, INHERIT FALSE, SET TRUE;")
        altered = self.snapshot.replace("DECLARE item record; role_row record; n integer:=0;",
                                        "DECLARE item record; role_row record; n integer := 0;", 1)
        self.query("fixture_root", altered)
        self.rejected_candidate("EXECUTOR_STAGE_FUNCTION_SOURCE_OR_ACL_DRIFT", "source_body_drift_is_atomic")
        self.query("fixture_root", self.snapshot)
        self.query("fixture_root", f"GRANT EXECUTE ON FUNCTION gpt02_private.revoke_expired_scoped_reader_grants(name) TO {EXECUTOR};")
        self.rejected_candidate("EXECUTOR_STAGE_FUNCTION_SOURCE_OR_ACL_DRIFT", "helper_acl_drift_is_atomic")
        self.query("fixture_root", f"REVOKE EXECUTE ON FUNCTION gpt02_private.revoke_expired_scoped_reader_grants(name) FROM {EXECUTOR};")
        self.query("fixture_root", "CREATE TABLE public.fixture_public_table(id int); GRANT SELECT ON public.fixture_public_table TO PUBLIC;")
        self.rejected_candidate("EXECUTOR_STAGE_EFFECTIVE_PRIVILEGE_DRIFT", "public_table_privilege_is_atomic")
        self.query("fixture_root", "DROP TABLE public.fixture_public_table;")
        self.query("fixture_root", "CREATE TABLE public.fixture_public_maintain(id int); GRANT MAINTAIN ON public.fixture_public_maintain TO PUBLIC;")
        self.rejected_candidate("EXECUTOR_STAGE_EFFECTIVE_PRIVILEGE_DRIFT", "public_maintain_only_privilege_is_atomic")
        self.query("fixture_root", "DROP TABLE public.fixture_public_maintain;")
        self.query("fixture_root", "CREATE SEQUENCE public.fixture_public_sequence; GRANT USAGE ON public.fixture_public_sequence TO PUBLIC;")
        self.rejected_candidate("EXECUTOR_STAGE_EFFECTIVE_PRIVILEGE_DRIFT", "public_sequence_privilege_is_atomic")
        self.query("fixture_root", "DROP SEQUENCE public.fixture_public_sequence;")
        self.query("fixture_root", f"""
          INSERT INTO gpt02_relock_audit.writer_issuance_watchdog
            (role_name,task_id,scope_sha256,expires_at)
          VALUES('{WRITER}',990199,repeat('a',64),clock_timestamp()+interval '60 seconds');
        """)
        self.rejected_candidate("EXECUTOR_STAGE_OPEN_WINDOW_DENIED", "pending_window_blocks_staging_atomically")
        self.query("fixture_root", "DELETE FROM gpt02_relock_audit.writer_issuance_watchdog;")
        self.concurrent_role_drift_test()
        before_verifier = self.scalar(f"SELECT encode(sha256(convert_to(rolpassword,'UTF8')),'hex') FROM pg_authid WHERE rolname='{AUDITOR}';")
        self.query("postgres", self.candidate)
        actual = json.loads(self.scalar("""
          SELECT json_object_agg(p.oid::regprocedure::text,encode(sha256(convert_to(p.prosrc,'UTF8')),'hex'))
          FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
          WHERE n.nspname IN ('gpt02_relock_audit','gpt02_private');
        """))
        if actual != {sig: pair[1] for sig, pair in self.expected_bodies.items()}:
            raise FixtureFailure("staged bodies differ from only the reviewed caller-pin substitution")
        after_verifier = self.scalar(f"SELECT encode(sha256(convert_to(rolpassword,'UTF8')),'hex') FROM pg_authid WHERE rolname='{AUDITOR}';")
        if before_verifier != after_verifier:
            raise FixtureFailure("auditor verifier changed")
        self.require(f"SELECT NOT rolcanlogin AND rolconnlimit=1 AND rolpassword IS NULL FROM pg_authid WHERE rolname='{EXECUTOR}';",
                     "staging activated executor or changed inert role state")
        inventory = self.query("postgres", self.inventory).split("|")
        if len(inventory) != 7 or inventory[2:6] != ["0", "0", "4", "0"]:
            raise FixtureFailure("post-stage effective privilege inventory is not zero relations/zero sequences/four functions")
        self.passed_case("exact_body_acl_transition_preserves_inert_roles_and_auditor_verifier")
        before = self.state()
        report = self.attest()
        if (report["stagedCatalogMatches"] is not True or report["postRunCatalogMatches"] is not False
                or len(report["functionPins"]) != 5 or report["executor"]["passwordPresent"] is not False):
            raise FixtureFailure("read-only attestation did not identify the exact inert staged catalog")
        if self.state() != before:
            raise FixtureFailure("staged catalog attestation changed fixture state")
        self.passed_case("attestation_identifies_staged_catalog_without_claiming_activation")
        self.attestation_drift_test()

    def attestation_drift_test(self) -> None:
        before = self.state()
        definition = self.scalar("SELECT pg_get_functiondef('gpt02_relock_audit.relock_expired_phase_a()'::regprocedure);").rstrip().rstrip(";") + ";\n"
        changed = definition.replace("n integer:=0;", "n integer := 0;", 1)
        if changed == definition:
            raise FixtureFailure("fixture function source substitution did not apply")
        self.query("fixture_root", changed)
        report = self.attest()
        if report["stagedCatalogMatches"] or all(pin["source_matches"] for pin in report["functionPins"]):
            raise FixtureFailure("attestation missed exact function source drift")
        self.query("fixture_root", definition)
        self.query("fixture_root", "DROP FUNCTION gpt02_relock_audit.relock_expired_phase_a();")
        report = self.attest()
        if report["stagedCatalogMatches"] or report["postRunCatalogMatches"]:
            raise FixtureFailure("attestation treated a missing function as a match")
        self.query("fixture_root", definition + f"""
          ALTER FUNCTION gpt02_relock_audit.relock_expired_phase_a() OWNER TO postgres;
          REVOKE ALL ON FUNCTION gpt02_relock_audit.relock_expired_phase_a() FROM PUBLIC;
          GRANT EXECUTE ON FUNCTION gpt02_relock_audit.relock_expired_phase_a() TO {EXECUTOR};
          GRANT EXECUTE ON FUNCTION gpt02_private.revoke_expired_scoped_reader_grants(name) TO {EXECUTOR};
        """)
        report = self.attest()
        if report["stagedCatalogMatches"] or report["executor"]["helperExecute"] is not True:
            raise FixtureFailure("attestation missed owner-helper ACL drift")
        self.query("fixture_root", f"REVOKE EXECUTE ON FUNCTION gpt02_private.revoke_expired_scoped_reader_grants(name) FROM {EXECUTOR};")
        self.query("fixture_root", """
          CREATE TABLE public.fixture_attest_maintain(id int);
          GRANT MAINTAIN ON public.fixture_attest_maintain TO PUBLIC;
          CREATE SEQUENCE public.fixture_attest_sequence;
          GRANT USAGE ON public.fixture_attest_sequence TO PUBLIC;
        """)
        report = self.attest()
        if (report["stagedCatalogMatches"] or report["effectivePrivileges"]["relations"] != 1
                or report["effectivePrivileges"]["sequences"] != 1):
            raise FixtureFailure("attestation missed effective PUBLIC MAINTAIN or sequence access")
        self.query("fixture_root", "DROP TABLE public.fixture_attest_maintain; DROP SEQUENCE public.fixture_attest_sequence;")
        if self.state() != before or self.attest()["stagedCatalogMatches"] is not True:
            raise FixtureFailure("fixture did not return to exact staged state after attestation drift tests")
        self.passed_case("attestation_detects_source_missing_function_helper_acl_and_public_privilege_drift")

    def concurrent_role_drift_test(self) -> None:
        before = self.state()
        holder = self.start_query("fixture_root", """
          SET application_name='gpt02_fixture_lock_holder';
          BEGIN;
          LOCK TABLE gpt02_relock_audit.writer_issuance_watchdog IN ROW EXCLUSIVE MODE;
          SELECT pg_sleep(25);
          COMMIT;
        """)
        self.wait_for(lambda: self.scalar("""
          SELECT EXISTS(SELECT 1 FROM pg_stat_activity
            WHERE application_name='gpt02_fixture_lock_holder' AND wait_event='PgSleep');
        """) == "t", "fixture watchdog lock holder did not start")
        candidate = self.start_query("postgres", "SET application_name='gpt02_fixture_candidate';\n" + self.candidate)
        self.wait_for(lambda: self.scalar("""
          SELECT EXISTS(SELECT 1 FROM pg_stat_activity
            WHERE application_name='gpt02_fixture_candidate' AND wait_event_type='Lock');
        """) == "t", "candidate did not pause after preflight on the watchdog lock")
        self.query("fixture_root", f"ALTER ROLE {EXECUTOR} CONNECTION LIMIT 2;")
        independent_change = self.state()
        self.query("fixture_root", """
          SELECT pg_terminate_backend(pid,3000) FROM pg_stat_activity
          WHERE application_name='gpt02_fixture_lock_holder';
        """)
        self.finish_killed_session(holder)
        _, error = candidate.communicate(timeout=10)
        if candidate.returncode == 0 or "EXECUTOR_STAGE_ROLE_OR_VERIFIER_CHANGED" not in error:
            headline = next((line for line in error.splitlines() if "ERROR:" in line), "no SQL error")
            raise FixtureFailure("concurrent role drift was not rejected: " + headline[:240])
        if self.state() != independent_change:
            raise FixtureFailure("candidate did not roll back functions/ACLs after concurrent role drift")
        self.query("fixture_root", f"ALTER ROLE {EXECUTOR} CONNECTION LIMIT 1;")
        if self.state() != before:
            raise FixtureFailure("fixture role drift restoration did not restore exact baseline")
        self.passed_case("mid_stage_role_drift_is_detected_without_reverting_independent_change")

    def authority_tests(self) -> None:
        for phase in PHASES:
            denial = ("RELOCK_INDEPENDENT_CALLER_REQUIRED" if "expired" in phase
                      else "SCOPED_RELOCK_INDEPENDENT_AUDITOR_REQUIRED")
            self.query("fixture_root", f"SELECT gpt02_relock_audit.{phase}();", expect_error=denial)
        self.query("fixture_root", f"ALTER ROLE {AUDITOR} LOGIN CONNECTION LIMIT 1;")
        for phase in PHASES:
            self.query(AUDITOR, f"SELECT gpt02_relock_audit.{phase}();", expect_error="permission denied for function")
        self.query("fixture_root", f"ALTER ROLE {AUDITOR} NOLOGIN CONNECTION LIMIT 0;")
        self.passed_case("wrong_native_identity_and_retired_auditor_are_denied")
        # Trust-auth exists only inside the network-none fixture. This LOGIN is
        # not part of the candidate and does not create or exercise credentials.
        self.query("fixture_root", f"ALTER ROLE {EXECUTOR} LOGIN PASSWORD 'disposable-fixture-state-only';")
        for phase in PHASES:
            if self.scalar(f"SELECT gpt02_relock_audit.{phase}();", EXECUTOR) != "0":
                raise FixtureFailure("empty maintenance phase did not return zero")
        for statement in (
            "SELECT * FROM gpt02_relock_audit.writer_issuance_watchdog;",
            "DELETE FROM gpt02_relock_audit.writer_issuance_watchdog;",
            "UPDATE gpt02_relock_audit.reader_issuance_watchdog SET cleaned_at=clock_timestamp();",
        ):
            self.query(EXECUTOR, statement, expect_error="permission denied for table")
        self.query(EXECUTOR, f"ALTER ROLE {WRITER} LOGIN;", expect_error="permission denied")
        self.query(EXECUTOR, f"SELECT gpt02_private.revoke_expired_scoped_reader_grants('{READER}');",
                   expect_error="permission denied for schema")
        self.query(EXECUTOR, "SET ROLE postgres;", expect_error="permission denied to set role")
        self.passed_case("executor_can_only_invoke_phases_not_read_write_alter_or_call_helper")

    def writer_tests(self) -> None:
        self.query("fixture_root", f"""
          BEGIN;
          ALTER ROLE {WRITER} LOGIN CONNECTION LIMIT 1 PASSWORD 'disposable-fixture-state-only'
            VALID UNTIL '2035-01-01T00:00:00Z';
          INSERT INTO gpt02_relock_audit.writer_issuance_watchdog
            (role_name,task_id,scope_sha256,previous_valid_until,expires_at)
          VALUES('{WRITER}',990200,repeat('b',64),'2035-01-01T00:00:00Z',clock_timestamp()+interval '60 seconds');
          COMMIT;
        """)
        for phase in PHASES[:2]:
            if self.scalar(f"SELECT gpt02_relock_audit.{phase}();", EXECUTOR) != "0":
                raise FixtureFailure("unexpired writer window was processed")
        target_session = self.start_session(WRITER)
        self.query("fixture_root", f"""
          UPDATE gpt02_relock_audit.writer_issuance_watchdog
          SET created_at=clock_timestamp()-interval '3 seconds',
              expires_at=clock_timestamp()-interval '1 second'
          WHERE role_name='{WRITER}';
        """)
        self.query(EXECUTOR, "SELECT gpt02_relock_audit.relock_expired_phase_b();",
                   expect_error="RELOCK_PHASE_A_NOT_COMMITTED")
        self.passed_case("unexpired_writer_untouched_and_phase_b_before_a_denied")
        for _ in range(2):
            if self.scalar("SELECT gpt02_relock_audit.relock_expired_phase_a();", EXECUTOR) != "1":
                raise FixtureFailure("writer phase A should count one still-pending role on each retry")
        self.require(f"""
          SELECT NOT rolcanlogin AND rolconnlimit=0 AND rolpassword IS NULL
            AND rolvaliduntil='2035-01-01T00:00:00Z'::timestamptz
          FROM pg_authid WHERE rolname='{WRITER}';
        """, "writer phase A did not commit locked state and restore prior validity")
        self.require(f"SELECT count(*)=1 FROM pg_stat_activity WHERE usename='{WRITER}';",
                     "phase A unexpectedly terminated the writer session")
        self.query(EXECUTOR, "BEGIN; SELECT gpt02_relock_audit.relock_expired_phase_b(); SELECT 1/0; COMMIT;",
                   expect_error="division by zero")
        self.finish_killed_session(target_session)
        self.require(f"SELECT cleaned_at IS NULL FROM gpt02_relock_audit.writer_issuance_watchdog WHERE role_name='{WRITER}';",
                     "failed phase B unexpectedly committed cleanup")
        self.require(f"SELECT NOT rolcanlogin AND rolpassword IS NULL FROM pg_authid WHERE rolname='{WRITER}';",
                     "failed phase B undid separately committed phase A")
        self.passed_case("writer_separate_commit_survives_phase_b_rollback_and_session_termination")
        if self.scalar("SELECT gpt02_relock_audit.relock_expired_phase_b();", EXECUTOR) != "1":
            raise FixtureFailure("writer cleanup retry did not complete")
        for phase in PHASES[:2]:
            if self.scalar(f"SELECT gpt02_relock_audit.{phase}();", EXECUTOR) != "0":
                raise FixtureFailure("cleaned writer window was processed again")
        self.require(f"SELECT cleaned_at>=expires_at FROM gpt02_relock_audit.writer_issuance_watchdog WHERE role_name='{WRITER}';",
                     "writer cleanup audit timestamp was not recorded")
        self.passed_case("writer_retry_completes_once_then_repeated_phases_are_noops")

    def reader_tests(self) -> None:
        self.query("fixture_root", f"""
          CREATE ROLE {READER} LOGIN NOINHERIT NOSUPERUSER NOCREATEROLE NOCREATEDB
            NOREPLICATION NOBYPASSRLS CONNECTION LIMIT 1 PASSWORD 'disposable-fixture-state-only';
          GRANT {READER} TO postgres WITH ADMIN TRUE, INHERIT FALSE, SET FALSE;
          SET ROLE gpt02_store_owner;
          GRANT USAGE ON SCHEMA gpt02_private TO {READER};
        """ + "\n".join(
            f"GRANT SELECT ON gpt02_private.{table} TO {READER};\n"
            f"GRANT SELECT(marker) ON gpt02_private.{table} TO {READER};" for table in TABLES
        ) + f"""
          RESET ROLE;
          INSERT INTO gpt02_relock_audit.reader_issuance_watchdog(role_name,task_id,expires_at)
          VALUES('{READER}',990202,clock_timestamp()-interval '1 second');
        """)
        self.query(EXECUTOR, "SELECT gpt02_relock_audit.relock_reader_phase_a();",
                   expect_error="SCOPED_RELOCK_ROLE_TASK_MISMATCH")
        self.query("fixture_root", f"UPDATE gpt02_relock_audit.reader_issuance_watchdog SET task_id=990201 WHERE role_name='{READER}';")
        self.query("fixture_root", f"GRANT {READER} TO postgres WITH INHERIT TRUE;")
        self.query(EXECUTOR, "SELECT gpt02_relock_audit.relock_reader_phase_a();",
                   expect_error="SCOPED_RELOCK_ROLE_MEMBERSHIP_DRIFT")
        self.query("fixture_root", f"GRANT {READER} TO postgres WITH INHERIT FALSE;")
        self.require(f"SELECT rolcanlogin AND rolpassword IS NOT NULL FROM pg_authid WHERE rolname='{READER}';",
                     "denied reader phases altered target role")
        self.passed_case("reader_task_scope_and_membership_drift_fail_before_role_changes")
        target_session = self.start_session(READER)
        self.query(EXECUTOR, "SELECT gpt02_relock_audit.relock_reader_phase_b();",
                   expect_error="SCOPED_RELOCK_PHASE_A_NOT_COMMITTED")
        if self.scalar("SELECT gpt02_relock_audit.relock_reader_phase_a();", EXECUTOR) != "1":
            raise FixtureFailure("reader phase A did not process expired scope")
        self.query("fixture_root", "ALTER TABLE gpt02_private.approvals NO FORCE ROW LEVEL SECURITY;")
        self.query(EXECUTOR, "SELECT gpt02_relock_audit.relock_reader_phase_b();",
                   expect_error="RELOCK_PRIVATE_OWNER_OR_RLS_DRIFT")
        self.finish_killed_session(target_session)
        self.require(f"SELECT cleaned_at IS NULL FROM gpt02_relock_audit.reader_issuance_watchdog WHERE role_name='{READER}';",
                     "reader helper failure committed cleanup")
        self.require(f"SELECT NOT rolcanlogin AND rolconnlimit=0 AND rolpassword IS NULL FROM pg_authid WHERE rolname='{READER}';",
                     "reader helper failure reverted separately committed lock")
        self.require(f"SELECT has_schema_privilege('{READER}','gpt02_private','USAGE') AND has_table_privilege('{READER}','gpt02_private.approvals','SELECT');",
                     "failed helper unexpectedly changed grants")
        self.query("fixture_root", "ALTER TABLE gpt02_private.approvals FORCE ROW LEVEL SECURITY;")
        self.passed_case("reader_helper_failure_leaves_locked_retryable_scope_without_cleanup")
        if self.scalar("SELECT gpt02_relock_audit.relock_reader_phase_b();", EXECUTOR) != "1":
            raise FixtureFailure("reader cleanup retry did not complete")
        self.require(f"""
          SELECT NOT has_schema_privilege('{READER}','gpt02_private','USAGE')
            AND NOT EXISTS(SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
              WHERE n.nspname='gpt02_private' AND c.relkind='r'
                AND (has_table_privilege('{READER}',c.oid,'SELECT')
                  OR has_any_column_privilege('{READER}',c.oid,'SELECT')))
            AND NOT EXISTS(SELECT 1 FROM pg_attribute a
              CROSS JOIN LATERAL aclexplode(a.attacl) acl
              WHERE acl.grantee='{READER}'::regrole AND acl.privilege_type='SELECT')
            AND (SELECT cleaned_at IS NOT NULL FROM gpt02_relock_audit.reader_issuance_watchdog
              WHERE role_name='{READER}');
        """, "reader table/column/schema grants or cleanup state remain")
        for phase in PHASES[2:]:
            if self.scalar(f"SELECT gpt02_relock_audit.{phase}();", EXECUTOR) != "0":
                raise FixtureFailure("cleaned reader scope was processed again")
        self.passed_case("reader_retry_revokes_all_seven_table_and_column_grants_and_repeats_noop")

    def concurrency_test(self) -> None:
        held = self.start_session(EXECUTOR)
        self.query(EXECUTOR, "SELECT gpt02_relock_audit.relock_expired_phase_a();",
                   expect_error="too many connections for role")
        self.query("fixture_root", f"SELECT pg_terminate_backend(pid,3000) FROM pg_stat_activity WHERE usename='{EXECUTOR}';")
        self.finish_killed_session(held)
        if self.scalar("SELECT gpt02_relock_audit.relock_expired_phase_a();", EXECUTOR) != "0":
            raise FixtureFailure("executor did not recover after concurrent connection denial")
        self.query("fixture_root", f"ALTER ROLE {EXECUTOR} NOLOGIN;")
        self.passed_case("native_connection_limit_one_prevents_concurrent_executor_sessions")

    def post_run_attestation_tests(self) -> None:
        report = self.attest()
        if report["postRunCatalogMatches"] is not True or report["stagedCatalogMatches"] is not False:
            raise FixtureFailure("post-run attestation did not match completed idle maintenance state")
        self.passed_case("attestation_identifies_idle_post_run_state_without_service_or_authorization_claim")
        self.query("fixture_root", f"""
          SET ROLE gpt02_store_owner;
          GRANT SELECT(marker) ON gpt02_private.approvals TO {READER};
          RESET ROLE;
        """)
        report = self.attest()
        if report["postRunCatalogMatches"] or report["windows"]["expired_reader_roles_with_grants"] != 1:
            raise FixtureFailure("attestation missed a column grant restored after reader cleanup")
        self.query("fixture_root", f"""
          SET ROLE gpt02_store_owner;
          REVOKE SELECT(marker) ON gpt02_private.approvals FROM {READER};
          RESET ROLE;
        """)
        if self.attest()["postRunCatalogMatches"] is not True:
            raise FixtureFailure("post-run catalog did not recover after fixture grant removal")
        self.passed_case("attestation_detects_expired_reader_column_grant_restored_after_cleanup")

    def executor_verifier_state(self) -> str:
        # Synthetic fixture only. Return a digest to the test, never its input.
        return self.scalar(f"""
          SELECT rolconnlimit::text || ':' || encode(sha256(convert_to(rolpassword,'UTF8')),'hex')
          FROM pg_authid WHERE rolname='{EXECUTOR}';
        """)

    def abort_tests(self) -> None:
        self.query("fixture_root", f"ALTER ROLE {EXECUTOR} LOGIN;")
        before = self.state()
        self.query("fixture_root", self.abort, expect_error="EXECUTOR_ABORT_NATIVE_DEV_ADMIN_REQUIRED")
        if self.state() != before:
            raise FixtureFailure("wrong native abort caller changed the catalog")
        self.passed_case("abort_rejects_wrong_native_administrator_without_mutation")

        # Real-world blocker remains: abort must work without helper-owner SET
        # and despite ordinary phase ACL drift. No restore is needed to lock.
        self.query("fixture_root", f"""
          REVOKE gpt02_store_owner FROM postgres;
          REVOKE EXECUTE ON FUNCTION gpt02_relock_audit.relock_expired_phase_a() FROM {EXECUTOR};
        """)
        self.require("SELECT NOT pg_has_role('postgres','gpt02_store_owner','SET');",
                     "fixture helper-owner access was not removed")
        preserved = self.executor_verifier_state()
        session = self.start_session(EXECUTOR)
        result = json.loads(self.query("postgres", self.abort))
        if result.get("scope") != "EXECUTOR_DISABLED_AND_IDLE" or result.get("authorizationGranted") is not False:
            raise FixtureFailure("abort did not emit a maintenance-only disabled-state receipt")
        self.finish_killed_session(session)
        if self.executor_verifier_state() != preserved:
            raise FixtureFailure("abort changed executor connection limit or verifier")
        report = self.attest()
        if report["executorDisabledAndIdle"] is not True or report["postRunCatalogMatches"]:
            raise FixtureFailure("abort did not independently disable executor under phase ACL drift")
        self.require(f"SELECT NOT has_function_privilege('{EXECUTOR}','gpt02_relock_audit.relock_expired_phase_a()','EXECUTE');",
                     "abort unexpectedly restored phase ACLs")
        self.passed_case("abort_locks_and_terminates_without_helper_owner_access_or_phase_acl_readiness")

        self.query("fixture_root", f"""
          GRANT EXECUTE ON FUNCTION gpt02_relock_audit.relock_expired_phase_a() TO {EXECUTOR};
          ALTER ROLE {EXECUTOR} LOGIN;
        """)
        session = self.start_session(EXECUTOR)
        # Remove a real capability only in the disposable cluster. The first
        # transaction must still commit its login lock before this denial.
        self.query("fixture_root", "REVOKE EXECUTE ON FUNCTION pg_catalog.pg_terminate_backend(integer,bigint) FROM PUBLIC;")
        self.query("postgres", self.abort, expect_error="permission denied for function pg_terminate_backend")
        self.require(f"SELECT NOT rolcanlogin AND rolconnlimit=1 FROM pg_authid WHERE rolname='{EXECUTOR}';",
                     "termination denial rolled back the committed executor login lock")
        self.require(f"SELECT count(*)=1 FROM pg_stat_activity WHERE usename='{EXECUTOR}';",
                     "termination-denial fixture lost its still-connected backend")
        if self.executor_verifier_state() != preserved:
            raise FixtureFailure("failed abort changed executor verifier or connection limit")
        self.query(EXECUTOR, "SELECT 1;", expect_error="is not permitted to log in")
        # Also exercise a client that continues after SQL errors. It must not
        # receive the success receipt from an already-aborted second phase.
        command = [part.replace("ON_ERROR_STOP=1", "ON_ERROR_STOP=0")
                   for part in self.psql_command("postgres")]
        continued = subprocess.run(command, input=self.abort, text=True,
                                   capture_output=True, timeout=30)
        if ("permission denied for function pg_terminate_backend" not in continued.stderr
                or "RESULT_VERIFIED" in continued.stdout):
            raise FixtureFailure("continue-on-error client received a false abort success receipt")
        self.passed_case("abort_commits_login_lock_before_termination_failure_and_never_emits_false_success")
        self.query("fixture_root", "GRANT EXECUTE ON FUNCTION pg_catalog.pg_terminate_backend(integer,bigint) TO PUBLIC;")
        self.query("postgres", self.abort)
        self.finish_killed_session(session)
        locked_state = self.state()
        self.query("postgres", self.abort)
        if self.state() != locked_state or self.executor_verifier_state() != preserved:
            raise FixtureFailure("repeated abort changed already-disabled state")
        if self.attest()["executorDisabledAndIdle"] is not True:
            raise FixtureFailure("abort retry did not verify zero executor sessions")
        self.passed_case("abort_retry_terminates_remaining_session_and_repeated_abort_is_idempotent")

    def close(self) -> None:
        if self.started:
            self.docker("rm", "-f", self.name, timeout=15)
        for child in self.children:
            if child.poll() is None:
                child.terminate()
            try:
                child.communicate(timeout=5)
            except subprocess.TimeoutExpired:
                child.kill()
                child.communicate()


def main() -> int:
    if len(sys.argv) != 1:
        print("This disposable harness accepts no host, connection or credential arguments.", file=sys.stderr)
        return 2
    harness = Harness()
    try:
        harness.bootstrap()
        harness.stage_tests()
        harness.authority_tests()
        harness.writer_tests()
        harness.reader_tests()
        harness.post_run_attestation_tests()
        harness.concurrency_test()
        harness.abort_tests()
        print(json.dumps({"stage": "DISPOSABLE_PG17", "status": "PASS",
                          "passed_cases": harness.passed, "postgres": "17.6",
                          "live_database_contacted": False}), flush=True)
        return 0
    except (FixtureFailure, subprocess.SubprocessError, OSError) as error:
        print(json.dumps({"stage": "DISPOSABLE_PG17", "status": "FAIL",
                          "passed_cases": harness.passed, "reason": str(error)[:300],
                          "live_database_contacted": False}), flush=True)
        return 1
    finally:
        harness.close()


if __name__ == "__main__":
    raise SystemExit(main())
