#!/usr/bin/env python3
"""Execute the GPT02 source migration only in a new, private PostgreSQL fixture.

There is deliberately no DSN, URL, hostname, port or existing-cluster argument.
The harness self-starts initdb/pg_ctl under a fresh temporary directory, disables
TCP, uses one private Unix socket, and verifies the actual server data directory
before applying any SQL. Child processes do not inherit PG*, database URLs,
passwords, service files or the user's psql startup file.

All Owner/credential/audit rows and roles below are isolated schema fixtures.
The envelope signature is explicitly unsigned fixture text: these tests do not
verify cryptographic authority, publish a file, sign anything or prove E2E.
Missing binaries, root execution or a failed origin check are hard failures.
"""
from __future__ import annotations

import argparse
import base64
from concurrent.futures import ThreadPoolExecutor
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time
import uuid

ROOT = Path(__file__).resolve().parent.parent
MIGRATION = ROOT / "scripts/migrations/20261203_gpt02_canonical_publication_intents_DEV_ONLY.sql"
TABLE = "ai_platform.gpt02_canonical_publication_intents"
FUNCTION = "ai_platform.gpt02_canonical_publication_intent_guard()"
RUNTIME = "aicore_dev_runtime"
DATABASE = "gpt02_canonical_fixture"
ADMIN = "gpt02_fixture_admin"
PORT = "55439"
CREDENTIAL = "02d5f2f3-4f05-4ae9-95b5-45cb7d80d95d"
BINDING = "a" * 64
TARGET = {
    "audience": "CST-DEV/GPT02/READER-CUSTODY/WORKER-ATTESTATION/v2",
    "project": "xssrfshdrtdfupgqwfdw",
    "scope": "GPT02_READER_CREDENTIAL_CUSTODY_CST_DEV",
    "principal": "openclaw-vps-main",
    "service": "openclaw-vps-dev-consumer",
}
READERS = ("anon", "authenticated", "service_role", "gpt02_owner_ledger_reader_dev", "gpt02_owner_ledger_reader_1782_dev")


def literal(value: str) -> str:
    return "'" + value.replace("'", "''") + "'"


def json_literal(value: object) -> str:
    return literal(json.dumps(value, separators=(",", ":"))) + "::jsonb"


def postgres_binaries(requested: str | None) -> Path:
    if requested:
        candidates = [Path(requested).resolve()]
    else:
        # Prefer the hosted project's major version, then another installed
        # supported version. This inspects executable paths only, never a DB.
        candidates = [Path("/usr/lib/postgresql/17/bin")]
        versions = list(Path("/usr/lib/postgresql").glob("*/bin"))
        candidates += sorted(versions, key=lambda p: int(p.parent.name) if p.parent.name.isdigit() else 0, reverse=True)
        initdb = shutil.which("initdb")
        if initdb:
            candidates.append(Path(initdb).resolve().parent)
    for candidate in candidates:
        if all((candidate / name).is_file() and os.access(candidate / name, os.X_OK) for name in ("initdb", "pg_ctl", "psql")):
            return candidate
    raise RuntimeError("PostgreSQL initdb, pg_ctl and psql are required; no fixture was started")


class Fixture:
    def __init__(self, binaries: Path):
        if os.geteuid() == 0:
            raise RuntimeError("Run this isolated fixture as a non-root runner; no database was touched")
        self.binaries = binaries
        self.root = Path(tempfile.mkdtemp(prefix="gpt02-canonical-pg-")).resolve()
        self.data = self.root / "data"
        self.socket = self.root / "socket"
        self.socket.mkdir(mode=0o700)
        self.config = self.root / "client"
        self.config.mkdir(mode=0o700)
        self.marker = self.root / "fixture-origin"
        self.marker_value = str(uuid.uuid4())
        self.marker.write_text(self.marker_value)
        for name in ("pgpass", "pg_service.conf", "psqlrc"):
            path = self.config / name
            path.write_text("")
            path.chmod(0o600)
        self.env = {
            "PATH": "/usr/bin:/bin", "LANG": "C", "LC_ALL": "C", "TZ": "UTC",
            "PGPASSFILE": str(self.config / "pgpass"),
            "PGSERVICEFILE": str(self.config / "pg_service.conf"),
            "PGSYSCONFDIR": str(self.config),
            "PSQLRC": str(self.config / "psqlrc"),
        }
        self.started = False
        self.origin_verified = False
        self.counter = 0

    def command(self, name: str, *arguments: str, source: str | None = None) -> subprocess.CompletedProcess[str]:
        return subprocess.run(
            [str(self.binaries / name), *arguments], input=source, text=True,
            capture_output=True, env=self.env, cwd=self.root, timeout=30,
        )

    @staticmethod
    def success(result: subprocess.CompletedProcess[str], operation: str) -> str:
        if result.returncode:
            # Only fixture diagnostics are emitted. There is no inherited
            # connection context, real data or installed credential here.
            raise AssertionError(operation + ": " + (result.stderr or result.stdout)[-800:].strip())
        return result.stdout.strip()

    def psql(self, source: str, *, database: str = DATABASE) -> subprocess.CompletedProcess[str]:
        if not self.started or self.marker.read_text() != self.marker_value:
            raise RuntimeError("Fixture origin marker is unavailable")
        return self.command("psql", "-X", "--no-psqlrc", "--quiet", "--no-align", "--tuples-only",
                            "--host", str(self.socket), "--port", PORT, "--username", ADMIN,
                            "--dbname", database, "--set", "ON_ERROR_STOP=1", source=source)

    def start(self) -> None:
        version = self.success(self.command("initdb", "--version"), "PostgreSQL version")
        print(version, flush=True)
        self.success(self.command("initdb", "-D", str(self.data), "--username", ADMIN,
                                  "--auth-local=trust", "--auth-host=reject", "--no-locale", "--encoding=UTF8"),
                     "private initdb")
        # The socket location contains only mkdtemp-generated characters.
        with (self.data / "postgresql.conf").open("a") as conf:
            conf.write("\nlisten_addresses = ''\n")
            conf.write("unix_socket_directories = " + literal(str(self.socket)) + "\n")
            conf.write("unix_socket_permissions = 0700\nport = " + PORT + "\n")
            conf.write("max_connections = 12\nfsync = on\n")
        self.success(self.command("pg_ctl", "-D", str(self.data), "-l", str(self.root / "postgres.log"),
                                  "-w", "-t", "15", "start"), "private pg_ctl start")
        self.started = True
        actual = self.success(self.psql(
            "SELECT current_setting('data_directory'), current_setting('listen_addresses'), "
            "current_setting('unix_socket_directories'), current_user;", database="postgres"),
            "private server origin")
        expected = "|".join((str(self.data), "", str(self.socket), ADMIN))
        if actual != expected:
            raise RuntimeError("Fixture server origin mismatch; migration refused")
        self.origin_verified = True
        self.success(self.psql("CREATE DATABASE " + DATABASE + ";", database="postgres"), "fixture database")
        self.sql(BOOTSTRAP)
        self.audit_acl_before = self.sql(AUDIT_ACL)
        self.sql(MIGRATION.read_text())

    def sql(self, source: str, *, role: str | None = None, error: str | None = None) -> str:
        if not self.origin_verified:
            raise RuntimeError("Refusing SQL before private server origin verification")
        if role is not None:
            if role not in (RUNTIME, *READERS):
                raise RuntimeError("Unexpected fixture role")
            source = "SET ROLE " + role + ";\n" + source
        result = self.psql(source)
        if error is not None:
            if result.returncode == 0 or error.lower() not in result.stderr.lower():
                raise AssertionError("Expected fixture rejection " + error + ": " + (result.stderr or result.stdout)[-800:])
            return ""
        return self.success(result, "fixture SQL")

    def stop(self) -> None:
        if self.started or (self.data / "postmaster.pid").exists():
            result = self.command("pg_ctl", "-D", str(self.data), "-m", "immediate", "-w", "-t", "10", "stop")
            if result.returncode:
                raise RuntimeError("Private fixture shutdown failed; retained " + str(self.root))
            self.started = False
        shutil.rmtree(self.root)

    def lineage(self, *, audit_overrides: dict | None = None) -> dict:
        self.counter += 1
        now = int(time.time() * 1000) - 100
        nonce = base64.urlsafe_b64encode(self.counter.to_bytes(32, "big")).rstrip(b"=").decode()
        receipt = {**TARGET, "credentialId": CREDENTIAL, "credentialBinding": BINDING,
                   "issuer": "CST_DEV_AGENT_CREDENTIAL_ADMIN", "nonce": nonce,
                   "notBefore": now - 1000, "expiresAt": now + 600000}
        digest = hashlib.sha256(json.dumps(receipt, separators=(",", ":")).encode()).hexdigest()
        details = {**TARGET, "credentialBinding": BINDING, "workerAttestationSha256": digest,
                   "attestorPublicKeySha256": "b" * 64, "notBefore": receipt["notBefore"],
                   "expiresAt": receipt["expiresAt"], "delivery": "publisher_handoff_requested",
                   "activeProofPublished": False}
        audit = {"module": "gpt02_reader_custody", "action": "issue_worker_custody_attestation",
                 "resource_id": CREDENTIAL, "resource_type": "ai_agent_service_token",
                 "actor_id": "1", "actor_type": "internal_user", "status": "success"}
        audit.update(audit_overrides or {})
        columns = ", ".join(audit)
        values = ", ".join(literal(value) for value in audit.values())
        audit_id = int(self.sql("INSERT INTO ai_platform.ai_audit_logs (" + columns + ", details) VALUES (" +
                                values + ", " + json_literal(details) + ") RETURNING id;"))
        return {"nonce": nonce, "digest": digest, "audit": audit_id,
                "envelope": {"receipt": receipt, "signature": "UNSIGNED_DATABASE_FIXTURE_DO_NOT_PUBLISH"}}

    def intent(self, lineage: dict, *, ttl: int = 45000, edits: dict | None = None) -> dict:
        now = int(time.time() * 1000) - 100
        row = {
            "id": str(uuid.uuid4()), "version": 1, "scope": "GPT02_CANONICAL_WORKER_PUBLICATION_CST_DEV",
            "environment": "development", "project_id": TARGET["project"], "principal": TARGET["principal"],
            "canonical_path": "/run/credentials/gpt02-reader-custody/worker-attestation.json",
            "owner_id": 1, "credential_id": CREDENTIAL, "credential_binding": BINDING,
            "nonce": lineage["nonce"], "digest": lineage["digest"], "envelope": lineage["envelope"],
            "issuance_audit_id": lineage["audit"], "ack_verified_at": now - 50,
            "authorized_at": now, "expires_at": now + ttl, "state": "AUTHORIZED",
            "claim_id": None, "claimed_at": None, "verified_at": None,
        }
        row.update(edits or {})
        return row

    def insert(self, row: dict, *, error: str | None = None) -> None:
        def value(item: object) -> str:
            if item is None:
                return "NULL"
            if isinstance(item, dict):
                return json_literal(item)
            return str(item) if isinstance(item, int) else literal(str(item))
        self.sql("INSERT INTO " + TABLE + " (" + ", ".join(row) + ") VALUES (" +
                 ", ".join(value(item) for item in row.values()) + ");", role=RUNTIME, error=error)

    def claim(self, row: dict, claim_id: str | None = None) -> str:
        claim_id = claim_id or str(uuid.uuid4())
        return self.sql("WITH changed AS (UPDATE " + TABLE + " SET state='CLAIMED', claim_id=" + literal(claim_id) +
                        "::uuid, claimed_at=floor(extract(epoch FROM clock_timestamp())*1000)::bigint WHERE id=" +
                        literal(row["id"]) + "::uuid AND state='AUTHORIZED' RETURNING id) SELECT count(*) FROM changed;",
                        role=RUNTIME)


AUDIT_ACL = """SELECT string_agg(grantee || ':' || privilege_type, ',' ORDER BY grantee, privilege_type)
FROM information_schema.role_table_grants
WHERE table_schema='ai_platform' AND table_name='ai_audit_logs';"""

BOOTSTRAP = """
CREATE ROLE aicore_dev_runtime NOLOGIN NOSUPERUSER NOBYPASSRLS;
CREATE ROLE anon NOLOGIN;
CREATE ROLE authenticated NOLOGIN;
CREATE ROLE service_role NOLOGIN BYPASSRLS;
CREATE ROLE gpt02_owner_ledger_reader_dev NOLOGIN;
CREATE ROLE gpt02_owner_ledger_reader_1782_dev NOLOGIN;
CREATE SCHEMA ai_platform;
CREATE TABLE ai_platform.internal_users (id integer PRIMARY KEY);
CREATE TABLE ai_platform.ai_agent_service_tokens (id uuid PRIMARY KEY);
CREATE TABLE ai_platform.ai_audit_logs (
  id serial PRIMARY KEY, module text NOT NULL, action text NOT NULL,
  resource_id text, resource_type text, actor_id text, actor_type text,
  tenant_id text, details jsonb, status text NOT NULL DEFAULT 'success',
  created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE ai_platform.ai_audit_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_platform.ai_audit_logs FORCE ROW LEVEL SECURITY;
CREATE POLICY ai_audit_logs_dev_runtime_insert ON ai_platform.ai_audit_logs
  FOR INSERT TO aicore_dev_runtime WITH CHECK (true);
GRANT USAGE ON SCHEMA ai_platform TO aicore_dev_runtime, anon, authenticated, service_role,
  gpt02_owner_ledger_reader_dev, gpt02_owner_ledger_reader_1782_dev;
GRANT SELECT, INSERT ON ai_platform.ai_audit_logs TO aicore_dev_runtime;
GRANT USAGE ON SEQUENCE ai_platform.ai_audit_logs_id_seq TO aicore_dev_runtime;
INSERT INTO ai_platform.internal_users VALUES (1);
INSERT INTO ai_platform.ai_agent_service_tokens VALUES ('02d5f2f3-4f05-4ae9-95b5-45cb7d80d95d');
"""


def checks(f: Fixture) -> None:
    completed = 0

    def passed(name: str) -> None:
        nonlocal completed
        completed += 1
        print("PASS " + name, flush=True)

    assert f.sql(AUDIT_ACL) == f.audit_acl_before
    assert f.sql("SELECT relrowsecurity AND relforcerowsecurity FROM pg_class WHERE oid=" + literal(TABLE) + "::regclass;") == "t"
    passed("migration applies and preserves existing shared audit privileges")

    lineage = f.lineage()
    row = f.intent(lineage)
    f.insert(row)
    claim_id = str(uuid.uuid4())
    assert f.claim(row, claim_id) == "1"
    assert f.claim(row) == "0"
    f.sql("UPDATE " + TABLE + " SET state='VERIFIED', verified_at=floor(extract(epoch FROM clock_timestamp())*1000)::bigint "
          "WHERE id=" + literal(row["id"]) + "::uuid AND state='CLAIMED';", role=RUNTIME)
    # Real row locking invokes UPDATE RLS. This catches the historical
    # "VERIFIED disappeared during idempotent readback" policy regression.
    assert f.sql("SELECT state FROM " + TABLE + " WHERE id=" + literal(row["id"]) + "::uuid FOR UPDATE;", role=RUNTIME) == "VERIFIED"
    assert f.sql("SELECT state FROM " + TABLE + " WHERE id=" + literal(row["id"]) + "::uuid FOR SHARE;", role=RUNTIME) == "VERIFIED"
    passed("authorized to claimed to verified, once, with verified locking readback")

    f.insert(f.intent(lineage), error="gpt02_canonical_credential_nonce_once")
    for target in ("AUTHORIZED", "CLAIMED", "VERIFIED"):
        f.sql("UPDATE " + TABLE + " SET state=" + literal(target) + " WHERE id=" + literal(row["id"]) + "::uuid;",
              role=RUNTIME, error="GPT02_CANONICAL_TRANSITION_DENIED")
    passed("permanent nonce uniqueness and no reset or outgoing verified transition")

    fresh = f.intent(f.lineage())
    f.insert(fresh)
    f.sql("UPDATE " + TABLE + " SET digest=" + literal("c" * 64) + " WHERE id=" + literal(fresh["id"]) + "::uuid;",
          role=RUNTIME, error="permission denied")
    f.sql("UPDATE " + TABLE + " SET digest=" + literal("c" * 64) + " WHERE id=" + literal(fresh["id"]) + "::uuid;",
          error="GPT02_CANONICAL_BINDING_IMMUTABLE")
    f.sql("DELETE FROM " + TABLE + " WHERE id=" + literal(fresh["id"]) + "::uuid;", role=RUNTIME, error="permission denied")
    f.sql("DELETE FROM " + TABLE + " WHERE id=" + literal(fresh["id"]) + "::uuid;", error="GPT02_CANONICAL_INTENT_PERMANENT")
    f.sql("TRUNCATE " + TABLE + ";", role=RUNTIME, error="permission denied")
    f.sql("TRUNCATE " + TABLE + ";", error="GPT02_CANONICAL_INTENT_PERMANENT")
    passed("column ACL plus immutable trigger and permanent delete/truncate fence")

    for role in READERS:
        f.sql("SELECT id FROM " + TABLE + ";", role=role, error="permission denied")
        assert f.sql("SELECT has_function_privilege(" + literal(role) + ", " + literal(FUNCTION) + ", 'EXECUTE');") == "f"
    assert f.sql("SELECT has_function_privilege(" + literal(RUNTIME) + ", " + literal(FUNCTION) + ", 'EXECUTE');") == "f"
    passed("API roles, bypass-RLS service role and restricted readers receive no new access")

    wrong = f.intent(f.lineage(audit_overrides={"actor_id": "2"}))
    f.insert(wrong, error="GPT02_CANONICAL_ISSUANCE_AUDIT_MISMATCH")
    wrong = f.intent(f.lineage(), edits={"digest": "f" * 64})
    f.insert(wrong, error="GPT02_CANONICAL_ISSUANCE_AUDIT_MISMATCH")
    wrong = f.intent(f.lineage(audit_overrides={"action": "unrelated_fixture_action"}))
    f.insert(wrong, error="GPT02_CANONICAL_ISSUANCE_AUDIT_MISMATCH")
    passed("independent issuance audit must bind exact Owner, credential, digest and action")

    for edit in ("extra", "missing"):
        lineage2 = f.lineage()
        receipt = dict(lineage2["envelope"]["receipt"])
        if edit == "extra":
            receipt["callerApproved"] = True
        else:
            del receipt["nonce"]
        bad = f.intent(lineage2, edits={"envelope": {**lineage2["envelope"], "receipt": receipt}})
        f.insert(bad, error="gpt02_canonical_envelope_binding")
    f.insert(f.intent(f.lineage(), ttl=61000), error="gpt02_canonical_bounded_fresh_authorization")
    bad = f.intent(f.lineage())
    bad["ack_verified_at"] -= 61000
    f.insert(bad, error="GPT02_CANONICAL_AUTHORIZATION_NOT_FRESH")
    passed("strict envelope shape, bounded 60-second intent and fresh ACK")

    expiring_lineage = f.lineage()
    expiring = f.intent(expiring_lineage, ttl=800)
    f.insert(expiring)
    # Intentionally bounded, fixture-only expiry; no production clock or lease.
    time.sleep(0.85)
    assert f.claim(expiring) == "0"
    f.insert(f.intent(expiring_lineage), error="gpt02_canonical_credential_nonce_once")
    passed("expired intent cannot be claimed or recycle its nonce")

    rollback = f.intent(f.lineage())
    f.insert(rollback)
    f.sql("BEGIN; UPDATE " + TABLE + " SET state='CLAIMED', claim_id=" + literal(str(uuid.uuid4())) +
          "::uuid, claimed_at=floor(extract(epoch FROM clock_timestamp())*1000)::bigint WHERE id=" +
          literal(rollback["id"]) + "::uuid; "
          "INSERT INTO ai_platform.ai_audit_logs(module,action,status) VALUES('fixture','forced_failure',NULL); COMMIT;",
          role=RUNTIME, error="null value")
    assert f.sql("SELECT state FROM " + TABLE + " WHERE id=" + literal(rollback["id"]) + "::uuid;", role=RUNTIME) == "AUTHORIZED"
    passed("failed audit transaction rolls claim back atomically")

    concurrent = f.intent(f.lineage())
    f.insert(concurrent)
    with ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(lambda _: f.claim(concurrent), range(2)))
    assert sorted(results) == ["0", "1"]
    passed("two concurrent conditional claims consume exactly once")

    f.sql("INSERT INTO ai_platform.ai_audit_logs(module,action,status) VALUES "
          "('gpt02_reader_custody','claim_canonical_worker_publication','success');", role=RUNTIME)
    assert f.sql("SELECT count(*) FROM ai_platform.ai_audit_logs WHERE action='claim_canonical_worker_publication';",
                 role=RUNTIME) == "0"
    f.sql("INSERT INTO ai_platform.ai_audit_logs(module,action,status) VALUES "
          "('gpt02_reader_custody','verify_canonical_worker_publication','success') RETURNING id;",
          role=RUNTIME, error="row-level security")
    passed("canonical audits stay insert-only; new SELECT policy reveals only issuance provenance")
    print(str(completed) + " isolated PostgreSQL fixture checks passed; not live E2E", flush=True)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--postgres-bin", help="Directory containing initdb, pg_ctl and psql; never a connection address")
    options = parser.parse_args()
    fixture = None
    try:
        binaries = postgres_binaries(options.postgres_bin)
        fixture = Fixture(binaries)
        fixture.start()
        checks(fixture)
        return 0
    except Exception as error:
        print("FAIL isolated PostgreSQL fixture: " + str(error), file=sys.stderr, flush=True)
        return 1
    finally:
        if fixture is not None:
            fixture.stop()


if __name__ == "__main__":
    raise SystemExit(main())
