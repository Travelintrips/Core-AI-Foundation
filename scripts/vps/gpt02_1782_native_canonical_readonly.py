#!/usr/bin/env python3
"""Existing CST-DEV pooler, strict-TLS, single-purpose canonical SELECT.

A bridge for future reviewed GPT02-1782 reader reservation: reads exactly one
VERIFIED canonical intent using *existing* root-protected Core DEV connection
settings. No private key, token, DB URL, or password is ever returned or
logged. No database object, reader role, lease, Nginx, timer, or registry is
mutated. Does not confer Owner approval, permission to reserve, or E2E proof.

The complete operator remains DISABLED pending authenticated owner issuance,
native issuer role observation, per-generation closure, and independent E2E.
"""
from __future__ import annotations

from dataclasses import dataclass, field
from hashlib import sha256
from pathlib import Path
from urllib.parse import urlsplit, unquote
import os
import re
import time

import gpt02_1782_attempt_context as context

EXPECTED_PROJECT = "xssrfshdrtdfupgqwfdw"
EXPECTED_URL = f"https://{EXPECTED_PROJECT}.supabase.co"
ENV_PATH = Path("/opt/core-ai-dev/.env.dev")
CA_PATH = Path("/etc/gpt02-dev/supabase-root-ca-2021.crt")
EXPECTED_CA_SHA = "6d4d3c3a03d113daba89bb5266da6092b61056f519f919cac72490f96b411e34"
POOL_HOST = "aws-1-ap-southeast-2.pooler.supabase.com"
EXPECTED_USER_SHA = "b39f7efcd84321885d2d284b78b05a8ce16e46e70aba157b2b0e8e02f7aa5032"
PG_MAJOR = 17
MIN_REMAINING_MS = 5000
CLOCK_SKEW_MS = 2000

# The native column set is independently verified by the existing publication
# repository and fail-closed signed worker evidence adapter.
COLUMNS = (
    "id", "version", "scope", "environment", "project_id", "principal",
    "canonical_path", "owner_id", "credential_id", "credential_binding",
    "nonce", "digest", "envelope", "issuance_audit_id", "ack_verified_at",
    "authorized_at", "expires_at", "state", "claim_id", "claimed_at",
    "verified_at",
)
NATIVE_FIELDS = frozenset(COLUMNS)
QUERY = """
SELECT id::text,version,scope,environment,project_id,principal,
       canonical_path,owner_id,credential_id::text,credential_binding,
       nonce,digest,envelope,issuance_audit_id,ack_verified_at,
       authorized_at,expires_at,state,claim_id::text,claimed_at,
       verified_at,
       floor(extract(epoch from clock_timestamp())*1000)::bigint AS server_now_ms
FROM ai_platform.gpt02_canonical_publication_intents
WHERE id = %s::uuid AND project_id = %s AND state = 'VERIFIED'
LIMIT 1
"""
ROLE_GUARD = """
SELECT current_setting('transaction_read_only')='on',
       (SELECT setting::int FROM pg_settings WHERE name='statement_timeout'),
       (SELECT rolsuper FROM pg_roles WHERE rolname=current_user),
       (SELECT rolbypassrls FROM pg_roles WHERE rolname=current_user),
       (SELECT rolcreaterole FROM pg_roles WHERE rolname=current_user),
       (SELECT rolcreatedb FROM pg_roles WHERE rolname=current_user),
       (SELECT rolreplication FROM pg_roles WHERE rolname=current_user),
       has_table_privilege(current_user,
          'ai_platform.gpt02_canonical_publication_intents','SELECT'),
       current_setting('server_version_num')::int
"""


class CanonicalReadBlocked(ValueError):
    def __init__(self, code: str):
        self.code = code
        super().__init__(code)


@dataclass(frozen=True)
class NativeCanonicalObservation:
    intent_id: str
    expires_at_ms: int
    db_server_now_ms: int
    native_row: dict = field(repr=False)
    dev_pooler_tls_verified: bool = True
    db_transaction_read_only: bool = True
    db_role_non_elevated: bool = True
    source_row_exists_and_current: bool = True
    signed_worker_verified: bool = False
    signed_issuer_verified: bool = False
    owner_session_verified: bool = False
    reserve_permitted: bool = False
    reader_e2e_verified: bool = False
    job_checkpoint_changed: bool = False


def _parse_env() -> dict:
    # Read through the existing audited root-only, O_NOFOLLOW descriptor path.
    try:
        data = context.read_root_file(ENV_PATH, limit=65536, mode=0o600).data
        values = {}
        for line in data.decode("utf-8", "strict").splitlines():
            if not line or line.lstrip().startswith("#"):
                continue
            if "=" not in line:
                raise CanonicalReadBlocked("DEV_ENV_INVALID")
            key, value = line.split("=", 1)
            key = key.strip()
            if key in values:
                raise CanonicalReadBlocked("DEV_ENV_DUPLICATE")
            values[key] = value.strip().strip('"').strip("'")
        if (values.get("SUPABASE_URL_DEV") != EXPECTED_URL or
                values.get("APP_ENV") != "development" or
                values.get("NODE_ENV") != "development" or
                values.get("SUPABASE_URL") or
                values.get("SUPABASE_SERVICE_ROLE_KEY")):
            raise CanonicalReadBlocked("DEV_PROJECT_MISMATCH")
        return values
    except CanonicalReadBlocked:
        raise
    except Exception:
        raise CanonicalReadBlocked("DEV_ENV_NOT_VERIFIED") from None


def _pg_config(values: dict) -> dict:
    """Construct explicit libpq options; never pass untrusted DSN parameters."""
    try:
        if type(values) is not dict:
            raise ValueError()
        url = urlsplit(values["SUPABASE_DATABASE_URL_DEV"])
        user = unquote(url.username or "")
        password = unquote(url.password or "")
        if (url.scheme != "postgresql" or url.hostname != POOL_HOST or
                url.port != 6543 or url.path != "/postgres" or
                url.query or url.fragment or not password or
                not user.endswith("." + EXPECTED_PROJECT) or
                sha256(user.encode()).hexdigest() != EXPECTED_USER_SHA or
                len(password) > 4096):
            raise ValueError()
        ca = context.read_root_file(CA_PATH, limit=16384, mode=0o644).data
        if sha256(ca).hexdigest() != EXPECTED_CA_SHA:
            raise ValueError()
        return {
            "host": POOL_HOST, "port": 6543, "dbname": "postgres",
            "user": user, "password": password,
            "sslmode": "verify-full", "sslrootcert": str(CA_PATH),
            "connect_timeout": 7,
            "application_name": "gpt02-1782-native-readonly-source",
            "autocommit": True,
        }
    except Exception:
        raise CanonicalReadBlocked("DB_TLS_PIN_OR_IDENTITY_INVALID") from None


def _validated_native_row(row: tuple, intent_id: str, observed_ms: int) -> NativeCanonicalObservation:
    if type(row) not in (tuple, list) or len(row) != len(COLUMNS) + 1:
        raise CanonicalReadBlocked("DB_ROW_INVALID")
    fields = dict(zip(COLUMNS, row[:len(COLUMNS)]))
    server_now = row[-1]
    if (type(server_now) is not int or
            type(observed_ms) is not int or
            abs(server_now - observed_ms) > CLOCK_SKEW_MS or
            set(fields) != NATIVE_FIELDS or fields["id"] != intent_id or
            fields["state"] != "VERIFIED" or
            type(fields["version"]) is not int or fields["version"] != 1 or
            fields["scope"] != "GPT02_CANONICAL_WORKER_PUBLICATION_CST_DEV" or
            fields["environment"] != "development" or
            fields["project_id"] != EXPECTED_PROJECT or
            fields["principal"] != "openclaw-vps-main" or
            fields["canonical_path"] != "/run/credentials/gpt02-reader-custody/worker-attestation.json" or
            type(fields["owner_id"]) is not int or fields["owner_id"] <= 0 or
            type(fields["issuance_audit_id"]) is not int or fields["issuance_audit_id"] <= 0):
        raise CanonicalReadBlocked("DB_ROW_NOT_AUTHENTICATED")
    if (any(type(fields[k]) is not str or context.UUID.fullmatch(fields[k]) is None
            for k in ("credential_id", "claim_id")) or
            any(type(fields[k]) is not str or context.SHA.fullmatch(fields[k]) is None
            for k in ("credential_binding", "digest")) or
            type(fields["nonce"]) is not str or
            context.NONCE.fullmatch(fields["nonce"]) is None):
        raise CanonicalReadBlocked("DB_ROW_BINDING_INVALID")
    times = ["ack_verified_at", "authorized_at", "claimed_at", "verified_at", "expires_at"]
    if (any(type(fields[k]) is not int or fields[k] <= 0 for k in times) or
            not fields["ack_verified_at"] <= fields["authorized_at"] <= fields["claimed_at"] <= fields["verified_at"] <= server_now < fields["expires_at"] or
            not 0 < fields["expires_at"] - fields["authorized_at"] <= 60_000 or
            fields["expires_at"] <= server_now + MIN_REMAINING_MS or
            type(fields["envelope"]) is not dict or
            set(fields["envelope"]) != {"receipt", "signature"} or
            type(fields["envelope"]["receipt"]) is not dict or
            type(fields["envelope"]["signature"]) is not str):
        raise CanonicalReadBlocked("CANONICAL_INTENT_NOT_FRESH")
    # The independent existing Ed25519 and issuer validators check the
    # envelope, digest, credential binding and role lease separately.
    return NativeCanonicalObservation(intent_id, fields["expires_at"], server_now, fields)


def _read_transaction(cursor, intent_id: str, observed_ms: int) -> NativeCanonicalObservation:
    # Every operation stays in the caller's explicit READ ONLY transaction.
    cursor.execute("BEGIN READ ONLY")
    cursor.execute("SET LOCAL statement_timeout='5000ms'")
    cursor.execute("SET LOCAL lock_timeout='2000ms'")
    cursor.execute(ROLE_GUARD)
    mode, timeout, superuser, bypassrls, createrole, createdb, replication, can_select, version = cursor.fetchone()
    if (mode is not True or type(timeout) is not int or not 0 < timeout <= 5000 or
            superuser is not False or bypassrls is not False or
            createrole is not False or createdb is not False or
            replication is not False or can_select is not True or
            type(version) is not int or version // 10000 != PG_MAJOR):
        raise CanonicalReadBlocked("DB_READONLY_ROLE_GUARD_FAILED")
    cursor.execute(QUERY, (intent_id, EXPECTED_PROJECT))
    row = cursor.fetchone()
    if row is None:
        raise CanonicalReadBlocked("CANONICAL_INTENT_NOT_FOUND_OR_VERIFIED")
    return _validated_native_row(row, intent_id, observed_ms)


def read_current_verified_native_intent(intent_id: str) -> NativeCanonicalObservation:
    """Use existing DEV settings; no CLI overrides, passwords, writes or lease."""
    if (os.geteuid() != 0 or os.getegid() != 0 or
            type(intent_id) is not str or
            context.UUID.fullmatch(intent_id) is None):
        raise CanonicalReadBlocked("ROOT_AND_CANONICAL_IDENTITY_REQUIRED")
    values = _parse_env()
    config = _pg_config(values)
    try:
        import psycopg
        # Param map created in memory; never put connection URL in argv,
        # environment, standard output, exceptions, or generated files.
        with psycopg.connect(**config) as con:
            try:
                with con.cursor() as cur:
                    return _read_transaction(cur, intent_id, int(time.time()*1000))
            finally:
                con.rollback()  # even a valid SELECT cannot commit anything
    except CanonicalReadBlocked:
        raise
    except Exception:
        raise CanonicalReadBlocked("AUTHENTICATED_DEV_SOURCE_UNAVAILABLE") from None


if __name__ == "__main__":
    # Import-only component; no argv to select a database or authorize action.
    raise SystemExit("READ_ONLY_SOURCE_NOT_A_STANDALONE_CLI")
