"""One passive DEV readback on a host-authenticated Unix stream. No listener.

Each provider needs its own independently bound release context, a dedicated
read-only psycopg connection and a custodian bound to that receipt and channel.
Only the nonce crosses the custodian interface. The custodian must check live
authority before attesting the fixed #2012 statement. No key or decision is
created here. A successful read is neither consumption nor a release claim.

The two projections below are a proposed contract, not a migration. Only a
trusted release ledger may project CURRENT_UNSPENT for a valid prior decision.
The host must bound database and custodian calls and authenticate the peer
before handoff. No runtime provider or trust configuration is installed.
"""
import json
import socket
import time

from issue1947_dev_release_authorization import ReleaseGrantDenied, SHA64
from issue1947_release_receipts import (
    OWNER, STAGE2, verified_expectations, verify_readback_signature, verify_receipt_payload,
)

# Only fixed view names. Never filter away duplicates, even a revoked copy.
_SELECT = """
    SELECT CASE WHEN pg_catalog.octet_length(payload) BETWEEN 1 AND 4096 THEN payload END,
           state = 'CURRENT_UNSPENT',
           pg_catalog.current_setting('transaction_read_only') = 'on'
           AND pg_catalog.current_setting('transaction_isolation') = 'read committed'
           AND NOT pg_catalog.pg_is_in_recovery()
    FROM cst_dev_release_1947.{}
    WHERE receipt_sha256 = %s
    LIMIT 2
"""
_QUERIES = {OWNER: _SELECT.format("owner_receipts"), STAGE2: _SELECT.format("stage2_receipts")}


def _require(condition):
    if not condition:
        raise ReleaseGrantDenied("ISSUE1947_PROVIDER_DENIED")


def _remaining(deadline):
    seconds = deadline - time.monotonic()
    _require(seconds > 0)
    return seconds


def _request(stream, spec, deadline):
    raw = bytearray()
    while True:
        stream.settimeout(_remaining(deadline))
        chunk = stream.recv(513 - len(raw))
        if not chunk:
            break
        raw.extend(chunk)
        _require(len(raw) <= 512)
    obj = json.loads(raw)
    _require(type(obj) is dict)
    nonce = obj.get("nonce")
    _require(type(nonce) is str and SHA64.fullmatch(nonce))
    # The requester cannot select a role, a different receipt or an operation.
    expected = dict(operation="CST_DEV_ISSUE1947_READ_CURRENT_V1", purpose=spec.kind,
                    receipt_sha256=spec.digest, nonce=nonce)
    _require(raw == json.dumps(expected, sort_keys=True, separators=(",", ":")).encode("ascii"))
    return nonce


def _current(connection, spec):
    # An idle autocommit connection gives each SELECT a fresh snapshot.
    _require(connection.autocommit is True and connection.info.transaction_status == 0)
    with connection.cursor() as cursor:
        cursor.execute(_QUERIES[spec.kind], (spec.digest,))
        rows = cursor.fetchmany(2)
    _require(len(rows) == 1)
    payload, current, readonly_primary = rows[0]
    _require(current is True and readonly_primary is True and type(payload) is bytes)
    return payload


def serve_readback_once(stream, *, purpose, connection, attest_current, context, trust,
                        grant_bytes, grant_signature, review_signature):
    """Own one stream, borrow the connection, and send no diagnostics on refusal."""
    _require(type(stream) is socket.socket)
    try:
        with stream:
            _require(type(purpose) is str and purpose in _QUERIES and callable(attest_current))
            _require(stream.getsockopt(socket.SOL_SOCKET, socket.SO_DOMAIN) == socket.AF_UNIX
                     and stream.getsockopt(socket.SOL_SOCKET, socket.SO_TYPE) == socket.SOCK_STREAM)
            stream.getpeername()
            deadline = time.monotonic() + 5.0
            grant, specs = verified_expectations(
                context=context, trust=trust, grant_bytes=grant_bytes,
                grant_signature=grant_signature, review_signature=review_signature)
            spec = specs[purpose]
            nonce = _request(stream, spec, deadline)
            _require(grant["issued_at"] <= time.time() < grant["expires_at"])
            raw = _current(connection, spec)
            verify_receipt_payload(raw, spec, grant)
            _remaining(deadline)
            _require(grant["issued_at"] <= time.time() < grant["expires_at"])
            signature = attest_current(nonce)
            verify_readback_signature(signature, spec, nonce)
            # Refuse if the decision was revoked or spent during attestation.
            _remaining(deadline)
            _require(_current(connection, spec) == raw)
            _require(grant["issued_at"] <= time.time() < grant["expires_at"])
            stream.settimeout(_remaining(deadline))
            stream.sendall(signature + raw)
    except Exception:
        # The peer observes EOF or a closed stream, never SQL or custody details.
        raise ReleaseGrantDenied("ISSUE1947_PROVIDER_DENIED") from None
