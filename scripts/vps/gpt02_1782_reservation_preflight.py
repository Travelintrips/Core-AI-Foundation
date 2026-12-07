#!/usr/bin/env python3
"""Pure, non-authorizing reservation consistency checks for GPT02 CST-DEV.

The returned metadata never grants an execution phase. Caller is responsible
for independently authenticating native intent, worker, and issuer evidence.
"""
from __future__ import annotations

import time
from collections.abc import Mapping
from dataclasses import dataclass

import gpt02_1782_attempt_context as context

INTENT_FIELDS = frozenset({
    "id", "state", "scope", "environment", "project_id", "principal",
    "canonical_path", "credential_id", "credential_binding", "nonce",
    "digest", "claim_id", "worker_not_before_ms", "worker_expires_at_ms",
    "authorized_at", "verified_at", "expires_at",
})
EXPECTED_SCOPE = "GPT02_CANONICAL_WORKER_PUBLICATION_CST_DEV"
EXPECTED_PRINCIPAL = "openclaw-vps-main"
EXPECTED_PATH = "/run/credentials/gpt02-reader-custody/worker-attestation.json"
MAX_INTENT_MS = 60_000
MIN_REMAINING_WORKER_MS = 120_000


class ReservationRejected(ValueError):
    pass


@dataclass(frozen=True)
class ReservationConsistency:
    generation_id: str
    worker_digest: str
    claim_id: str
    # Consistency only; never authorization or proof of signature verification.
    consistent: bool = True
    execution_permitted: bool = False
    opening_permitted: bool = False
    checkpoint_changed: bool = False


def _timestamp(value: object) -> int:
    if type(value) is not int or not 0 < value <= context.MAX_SAFE_INTEGER:
        raise ReservationRejected("INVALID_TIMESTAMP")
    return value


def _safe_string(value: object) -> str:
    if type(value) is not str or not value or len(value) > 1024:
        raise ReservationRejected("INVALID_STRING")
    return value


def validate_intent_consistency(
    intent: Mapping[str, object], document: dict, *, observed_ms: int | None = None
) -> ReservationConsistency:
    """Check public metadata; trust decisions are deliberately out of scope."""
    if type(intent) is not dict or set(intent) != INTENT_FIELDS:
        raise ReservationRejected("INTENT_SHAPE_INVALID")
    try:
        context.validate_context(document)
        generation = context.generation_id(_safe_string(intent["id"]))
        claim = context.generation_id(_safe_string(intent["claim_id"]))
        credential = context.generation_id(_safe_string(intent["credential_id"]))
        binding = context.context_digest(_safe_string(intent["credential_binding"]))
        digest = context.context_digest(_safe_string(intent["digest"]))
        context.generation_id(document["credentialId"])
        if not all((
            intent["state"] == "VERIFIED",
            intent["scope"] == EXPECTED_SCOPE,
            intent["environment"] == "development",
            intent["project_id"] == context.PROJECT,
            intent["principal"] == EXPECTED_PRINCIPAL,
            intent["canonical_path"] == EXPECTED_PATH,
            generation == document["canonicalIntentId"] == document["generationId"],
            claim == document["canonicalClaimId"],
            credential == document["credentialId"],
            binding == document["credentialBinding"],
            digest == document["workerAttestationSha256"],
            intent["nonce"] == document["canonicalNonce"],
        )):
            raise ReservationRejected("INTENT_BINDING_MISMATCH")
        worker_start = _timestamp(intent["worker_not_before_ms"])
        worker_end = _timestamp(intent["worker_expires_at_ms"])
        authorized = _timestamp(intent["authorized_at"])
        verified = _timestamp(intent["verified_at"])
        expires = _timestamp(intent["expires_at"])
        now = _timestamp(int(time.time() * 1000) if observed_ms is None else observed_ms)
        if (worker_start != document["workerNotBeforeMs"] or
            worker_end != document["workerExpiresAtMs"] or
            not worker_start <= authorized <= verified <= expires or
            not verified <= now < expires or
            not now + MIN_REMAINING_WORKER_MS < worker_end or
            not 0 < expires - authorized <= MAX_INTENT_MS or
            # A generation context is created AFTER canonical verification.
            # It cannot be backdated to the authorization/claim interval.
            not verified <= document["createdAtMs"] <= now or
            document["createdAtMs"] >= expires):
            raise ReservationRejected("INTENT_NOT_FRESH_OR_BOUND")
        return ReservationConsistency(generation, digest, claim)
    except context.ContextError:
        raise ReservationRejected("CONTEXT_INVALID") from None
    except (TypeError, KeyError, ValueError):
        raise ReservationRejected("INTENT_INVALID") from None

# The authoritative Supabase table uses these exact 21 columns. Its worker
# validity timestamps live inside the signed envelope, NOT in separate columns.
NATIVE_INTENT_FIELDS = frozenset({
    "id", "version", "scope", "environment", "project_id", "principal",
    "canonical_path", "owner_id", "credential_id", "credential_binding",
    "nonce", "digest", "envelope", "issuance_audit_id", "ack_verified_at",
    "authorized_at", "expires_at", "state", "claim_id", "claimed_at",
    "verified_at",
})
NATIVE_WORKER_RECEIPT_FIELDS = frozenset({
    "audience", "project", "scope", "principal", "service",
    "credentialId", "credentialBinding", "issuer", "nonce",
    "notBefore", "expiresAt",
})


def normalize_native_canonical_intent(row: dict, signed_worker: bytes) -> dict:
    """Map genuine Supabase row SHAPE to the original consistency contract.

    The row is untrusted until fetched through the scoped authenticated DB
    connector and cross-checked using validate_signed_public_evidence().
    This pure adapter grants no database authority or execution permission.
    """
    if type(row) is not dict or set(row) != NATIVE_INTENT_FIELDS:
        raise ReservationRejected("NATIVE_INTENT_SHAPE_INVALID")
    try:
        if (type(row["version"]) is not int or row["version"] != 1 or
                type(row["owner_id"]) is not int or row["owner_id"] <= 0 or
                type(row["issuance_audit_id"]) is not int or
                row["issuance_audit_id"] <= 0):
            raise ReservationRejected("NATIVE_INTENT_AUDIT_INVALID")
        envelope = context.json_object(signed_worker)
        if row["envelope"] != envelope or set(envelope) != {"receipt", "signature"}:
            raise ReservationRejected("NATIVE_ENVELOPE_MISMATCH")
        receipt = envelope["receipt"]
        if type(receipt) is not dict or set(receipt) != NATIVE_WORKER_RECEIPT_FIELDS:
            raise ReservationRejected("NATIVE_RECEIPT_INVALID")
        ack = _timestamp(row["ack_verified_at"])
        authorized = _timestamp(row["authorized_at"])
        claimed = _timestamp(row["claimed_at"])
        verified = _timestamp(row["verified_at"])
        expires = _timestamp(row["expires_at"])
        start = _timestamp(receipt["notBefore"])
        end = _timestamp(receipt["expiresAt"])
        if not start <= ack <= authorized <= claimed <= verified < expires <= end:
            # The canonical reservation's expiry must fit within the signed
            # worker window; publisher acknowledgements cannot be future.
            raise ReservationRejected("NATIVE_INTENT_CHRONOLOGY_INVALID")
        if any((
            row["credential_id"] != receipt["credentialId"],
            row["credential_binding"] != receipt["credentialBinding"],
            row["nonce"] != receipt["nonce"],
        )):
            raise ReservationRejected("NATIVE_WORKER_BINDING_MISMATCH")
        return {
            "id": row["id"], "state": row["state"], "scope": row["scope"],
            "environment": row["environment"], "project_id": row["project_id"],
            "principal": row["principal"], "canonical_path": row["canonical_path"],
            "credential_id": row["credential_id"],
            "credential_binding": row["credential_binding"],
            "nonce": row["nonce"], "digest": row["digest"],
            "claim_id": row["claim_id"],
            "worker_not_before_ms": start, "worker_expires_at_ms": end,
            "authorized_at": authorized, "verified_at": verified,
            "expires_at": expires,
        }
    except ReservationRejected:
        raise
    except (TypeError, KeyError, ValueError, context.ContextError):
        raise ReservationRejected("NATIVE_INTENT_INVALID") from None
