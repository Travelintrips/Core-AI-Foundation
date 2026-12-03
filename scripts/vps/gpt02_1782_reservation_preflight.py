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
            not authorized <= document["createdAtMs"] <= verified):
            raise ReservationRejected("INTENT_NOT_FRESH_OR_BOUND")
        return ReservationConsistency(generation, digest, claim)
    except context.ContextError:
        raise ReservationRejected("CONTEXT_INVALID") from None
    except (TypeError, KeyError, ValueError):
        raise ReservationRejected("INTENT_INVALID") from None
