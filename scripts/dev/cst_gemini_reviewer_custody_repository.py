"""CST-DEV authoritative reservation repository; intentionally no runtime route.

Only an independently provisioned service may supply authenticated database
connections and verified context/grant evidence. No DSN, signer, endpoint,
credential, authorization frame, or automatic activation is defined here.
"""
from dataclasses import dataclass

from cst_gemini_reviewer_custody_admission import GrantDenied
from cst_gemini_reviewer_custody_ledger_contract import (
    NAMESPACE, verify_reservation_context,
)

WRITER = "cst_dev_gemini_custody_writer"
READER = "cst_dev_gemini_custody_reader"


@dataclass(frozen=True)
class CommittedReservation:
    reservation_id: str
    run_id: str
    nonce: str
    digest: str
    committed_at: int
    expires_at: int

    # A SQL row is not a signed ledger receipt or credential authorization.


def _role_and_clock(conn, expected):
    if not conn.autocommit:
        raise GrantDenied("LEDGER_REQUIRES_TOP_LEVEL_TRANSACTION")
    role, now = conn.execute(
        "SELECT current_user, floor(extract(epoch FROM clock_timestamp()))::bigint"
    ).fetchone()
    if role != expected:
        raise GrantDenied("LEDGER_ROLE_MISMATCH")
    return now


def _reservation(row):
    if row is None or row[0] != NAMESPACE:
        raise GrantDenied("LEDGER_RESERVATION_MISSING")
    return CommittedReservation(str(row[1]), *row[2:])


def reserve_verified_context(writer, reader, *, context_raw, grant_raw,
        context_key, context_pin, grant_key, grant_pin, ledger_pin,
        source_bundle, workflow_artifact, actual_source_sha, actual_workflow_sha,
        connection):
    """Internal service primitive only, no generic caller-supplied grant inputs.

    Separate connections must be supplied by a trusted service, never a request.
    Returning the immutable row does not authorize delivery. Official signed,
    independently authenticated readback is still mandatory at the broker.
    """
    if writer is reader:
        raise GrantDenied("LEDGER_CONNECTIONS_NOT_DISTINCT")
    try:
        # Role, DB clock and insert share the same transaction/session.
        _role_and_clock(reader, READER)
        if not writer.autocommit:
            raise GrantDenied("LEDGER_REQUIRES_TOP_LEVEL_TRANSACTION")
        with writer.transaction():
            now = _role_and_clock(writer, WRITER)
            ctx, grant = verify_reservation_context(
                context_raw=context_raw, grant_raw=grant_raw, context_key=context_key,
                context_pin=context_pin, grant_key=grant_key, grant_pin=grant_pin,
                ledger_pin=ledger_pin, source_bundle=source_bundle,
                workflow_artifact=workflow_artifact, actual_source_sha=actual_source_sha,
                actual_workflow_sha=actual_workflow_sha, connection=connection, now=now)
            run_id = ctx["binding"]["runId"]
            row = writer.execute("""
                INSERT INTO ai_platform.gemini_reviewer_custody_reservations
                    (run_id,nonce,grant_digest,issued_at,expires_at)
                VALUES (%s,%s,%s,%s,%s)
                RETURNING namespace,reservation_id,run_id,nonce,grant_digest,committed_at,expires_at
            """, (run_id,grant.nonce,grant.digest,grant.issued_at,grant.expires_at)).fetchone()
            reserved = _reservation(row)
            if (reserved.run_id,reserved.nonce,reserved.digest,reserved.expires_at) != (
                    run_id,grant.nonce,grant.digest,grant.expires_at):
                raise GrantDenied("LEDGER_INSERT_BINDING_MISMATCH")
        # The writer transaction has committed; never return a rolled-back row.
        with reader.transaction():
            if _role_and_clock(reader, READER) >= reserved.expires_at:
                raise GrantDenied("LEDGER_READBACK_EXPIRED")
            actual = _reservation(reader.execute("""
                SELECT namespace,reservation_id,run_id,nonce,grant_digest,committed_at,expires_at
                FROM ai_platform.gemini_reviewer_custody_reservations WHERE reservation_id=%s
            """,(reserved.reservation_id,)).fetchone())
            if actual != reserved or _role_and_clock(reader, READER) >= reserved.expires_at:
                raise GrantDenied("LEDGER_READBACK_MISMATCH_OR_EXPIRED")
        return actual
    except GrantDenied:
        raise
    except Exception:
        # Conflict, failed audit, disconnect and ambiguous commit are all denial;
        # never retry a reservation or authorize on uncertainty.
        raise GrantDenied("LEDGER_TRANSACTION_DENIED") from None
