"""Isolated verification of a separately signed Issue1947 DEV release grant.

Source-only preparatory code: NOT wired to the existing release gate.
The public key must be independently pinned by infrastructure custodians;
a verified Owner OTP intent alone cannot issue this grant.
"""
import base64
import json
import re
import time

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey

SHA40 = re.compile(r"^[a-f0-9]{40}$")
SHA64 = re.compile(r"^[a-f0-9]{64}$")
B64 = re.compile(r"^[A-Za-z0-9_-]{86}$")
REQUIRED = frozenset({
    "kind", "environment", "repository", "source_sha", "baseline_sha",
    "owner_intent_receipt_sha256", "authorization", "issuer", "reviewer",
    "issued_at", "expires_at"
})
KIND = "CST_DEV_ISSUE1947_RELEASE_GRANT_V1"
REPOSITORY = "Travelintrips/Core-AI-Foundation"


class ReleaseGrantDenied(ValueError):
    pass


def _deny():
    raise ReleaseGrantDenied("ISSUE1947_RELEASE_AUTHORIZATION_NOT_VERIFIED")


def verify_release_grant(*, payload_bytes, signature_b64url, pinned_public_key,
                         target_source_sha, current_baseline_sha,
                         owner_intent_receipt_sha256, now=None):
    """Verify exact signed grant; never generate keys, authorize workers or deploy."""
    if (not isinstance(payload_bytes, bytes) or len(payload_bytes) > 4096
            or len(payload_bytes) < 10 or not isinstance(signature_b64url, str)
            or B64.fullmatch(signature_b64url) is None
            or not isinstance(pinned_public_key, bytes)
            or len(pinned_public_key) != 32):
        _deny()
    if (not isinstance(target_source_sha, str)
            or SHA40.fullmatch(target_source_sha) is None
            or not isinstance(current_baseline_sha, str)
            or SHA40.fullmatch(current_baseline_sha) is None
            or not isinstance(owner_intent_receipt_sha256, str)
            or SHA64.fullmatch(owner_intent_receipt_sha256) is None):
        _deny()
    try:
        obj = json.loads(payload_bytes)
        if type(obj) is not dict or set(obj) != REQUIRED:
            _deny()
        # Only one exact byte representation is accepted; prevents JSON ambiguity.
        if json.dumps(obj, separators=(",", ":"), sort_keys=True,
                      ensure_ascii=True).encode("utf-8") != payload_bytes:
            _deny()
        if (obj["kind"] != KIND or obj["environment"] != "development"
                or obj["repository"] != REPOSITORY
                or obj["source_sha"] != target_source_sha
                or obj["baseline_sha"] != current_baseline_sha
                or obj["owner_intent_receipt_sha256"] != owner_intent_receipt_sha256
                or obj["authorization"] != "DEV_SOURCE_RELEASE_ONLY"
                or not isinstance(obj["issuer"], str)
                or not isinstance(obj["reviewer"], str)
                or obj["issuer"] == obj["reviewer"]
                or not re.fullmatch(r"[A-Za-z0-9_-]{3,64}", obj["issuer"])
                or not re.fullmatch(r"[A-Za-z0-9_-]{3,64}", obj["reviewer"])):
            _deny()
        if type(obj["issued_at"]) is not int or type(obj["expires_at"]) is not int:
            _deny()
        current = int(time.time() if now is None else now)
        if (obj["issued_at"] > current or current >= obj["expires_at"]
                or obj["expires_at"] - obj["issued_at"] > 900
                or obj["expires_at"] <= obj["issued_at"]):
            _deny()
        signature = base64.urlsafe_b64decode(signature_b64url + "==")
        if len(signature) != 64:
            _deny()
        Ed25519PublicKey.from_public_bytes(pinned_public_key).verify(
            signature, payload_bytes)
        return {"verified": True, "scope": "DEV_SOURCE_RELEASE_ONLY",
                "source_sha": target_source_sha, "expires_at": obj["expires_at"],
                "worker_authorized": False, "prod_authorized": False}
    except (ValueError, TypeError, KeyError, InvalidSignature, OverflowError) as exc:
        raise ReleaseGrantDenied("ISSUE1947_RELEASE_AUTHORIZATION_NOT_VERIFIED") from exc
