#!/usr/bin/env python3
"""Pure public-evidence binding for a verified GPT02 canonical source response.

Never performs network calls, receives or reads an agent token, writes the
live/disposable registry, arms systemd, leases PostgreSQL, signs, publishes,
runs the reader, or changes PROD. "VERIFIED" here means consistency of public
source+Ed25519 evidence, NOT authenticated origin or Owner Ledger E2E.
"""
from __future__ import annotations

from dataclasses import dataclass

from gpt02_1782_reservation_preflight import (
    ReservationRejected, normalize_native_canonical_intent,
    validate_intent_consistency,
)
from gpt02_1782_signed_evidence_preflight import (
    PublicEvidenceRejected, validate_signed_public_evidence,
    verify_document_against_signed_evidence,
)

RESPONSE_KEYS = frozenset({
    "state", "intent", "readerE2eVerified",
    "signingPermitted", "dispatchPermitted",
})
EXPECTED_STATE = "CANONICAL_VERIFIED_SOURCE_READBACK"


class SourceBindingRejected(ValueError):
    pass


@dataclass(frozen=True)
class BoundPublicSource:
    """Public facts only; a caller must separately prove origin and authority."""
    generation_id: str
    claim_id: str
    worker_digest: str
    expires_at_ms: int
    source_consistency_verified: bool = True
    public_ed25519_signatures_verified: bool = True
    authenticated_transport_proven: bool = False
    live_owner_authorization_verified: bool = False
    issuer_private_custody_verified: bool = False
    reserve_permitted: bool = False
    reader_e2e_verified: bool = False
    job_checkpoint_changed: bool = False


def bind_public_verified_source(
    response: dict, public_document: dict,
    public_config: bytes, signed_worker: bytes, signed_issuer: bytes,
    *, observed_ms: int, published_worker: bytes | None = None,
    native_mailbox: bytes | None = None,
) -> BoundPublicSource:
    """Require exact canonical row, public signatures, binding and freshness.

    This accepts an untrusted JSON-shaped response in unit tests, so it can
    NEVER make the real root-only reserve call without a separately proven
    existing-worker HTTPS transport and Owner/lease/closeout attestation.
    """
    if (type(response) is not dict or set(response) != RESPONSE_KEYS or
            response.get("state") != EXPECTED_STATE or
            any(response.get(k) is not False for k in (
                "readerE2eVerified", "signingPermitted", "dispatchPermitted")) or
            type(response["intent"]) is not dict):
        raise SourceBindingRejected("VERIFIED_SOURCE_SHAPE_INVALID")
    try:
        row = response["intent"]
        native = normalize_native_canonical_intent(row, signed_worker)
        proof = validate_signed_public_evidence(
            public_config, signed_worker, signed_issuer,
            observed_ms=observed_ms, published_worker=published_worker,
            native_mailbox=native_mailbox)
        verify_document_against_signed_evidence(public_document, proof)
        consistency = validate_intent_consistency(
            native, public_document, observed_ms=observed_ms)
        if row["id"] != consistency.generation_id or row["claim_id"] != consistency.claim_id:
            raise SourceBindingRejected("VERIFIED_SOURCE_IDENTITY_MISMATCH")
        return BoundPublicSource(
            generation_id=consistency.generation_id,
            claim_id=consistency.claim_id,
            worker_digest=proof.worker_digest,
            expires_at_ms=row["expires_at"],
        )
    except SourceBindingRejected:
        raise
    except (PublicEvidenceRejected, ReservationRejected, ValueError, TypeError, KeyError):
        # No raw message, signature, token, credential, or provider exception.
        raise SourceBindingRejected("VERIFIED_SOURCE_EVIDENCE_UNVERIFIED") from None


if __name__ == "__main__":
    raise SystemExit("NOT_A_STANDALONE_CLI")
