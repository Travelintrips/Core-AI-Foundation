"""Inert source-only verifier for proposed DEV reviewer custody admission.

This module cannot issue a grant, consume a nonce, read a credential, open a
socket, or authorize runtime. An independently approved broker must bind the
expected context to authoritative source, policy, peer and approval evidence,
then reserve the verified nonce in its existing durable ledger BEFORE input.
"""
from __future__ import annotations

import base64
import hashlib
import json
import re
from dataclasses import dataclass
from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey

MAX_ENVELOPE = 8192
MAX_TTL = 300
DOMAIN = b"CST-DEV-REVIEWER-CUSTODY-GRANT-V1\x00"
FIXED = {
    "version": 1,
    "audience": "cst-dev-reviewer-custody",
    "environment": "development",
    "reviewer": "cst-engineering-reviewer",
    "profile": "google:default",
    "attempt": 1,
}
BINDINGS = {
    "runId", "sourceSha", "workflowSha", "sourceBundleSha256", "workflowArtifactSha256", "policySha256", "approvalSha256",
    "isolationSha256", "receiverUid", "receiverGid", "brokerUid", "brokerGid",
}
FIELDS = set(FIXED) | BINDINGS | {"nonce", "issuedAt", "expiresAt"}

class GrantDenied(ValueError):
    """Constant non-secret reason only."""

@dataclass(frozen=True)
class VerifiedGrant:
    nonce: str
    digest: str
    issued_at: int
    expires_at: int
    # This object is NOT broker admission or a native receipt.

def deny(reason):
    raise GrantDenied(reason)

def canonical(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":"),
                      ensure_ascii=True, allow_nan=False).encode("ascii")

def strict_object(items):
    out = {}
    for k, v in items:
        if k in out:
            deny("DUPLICATE_FIELD")
        out[k] = v
    return out

def is_hex(v, size):
    return type(v) is str and re.fullmatch(r"[0-9a-f]{%d}" % size, v) is not None

def public_pin(key):
    if not isinstance(key, Ed25519PublicKey):
        deny("KEY_TYPE")
    return hashlib.sha256(key.public_bytes(serialization.Encoding.DER,
        serialization.PublicFormat.SubjectPublicKeyInfo)).hexdigest()

def verify_grant(raw, *, trusted_key, trusted_pin, expected, now):
    """Validate cryptographic structure only; no operational admission."""
    if type(raw) is not bytes or not 0 < len(raw) <= MAX_ENVELOPE:
        deny("ENVELOPE_SIZE")
    if not is_hex(trusted_pin, 64) or public_pin(trusted_key) != trusted_pin:
        deny("TRUST_PIN")
    if type(expected) is not dict or set(expected) != BINDINGS:
        deny("EXPECTED_CONTEXT")
    try:
        envelope = json.loads(raw.decode("ascii"), object_pairs_hook=strict_object,
                              parse_constant=lambda _: deny("NONFINITE"))
        if type(envelope) is not dict or set(envelope) != {"grant","signature"}:
            deny("ENVELOPE_SHAPE")
        if raw != canonical(envelope):
            deny("NONCANONICAL_ENVELOPE")
        grant = envelope["grant"]
        if type(grant) is not dict or set(grant) != FIELDS:
            deny("GRANT_SHAPE")
        for k, v in FIXED.items():
            if type(grant[k]) is not type(v) or grant[k] != v:
                deny("FIXED_SCOPE")
        for k in BINDINGS:
            if type(grant[k]) is not type(expected[k]) or grant[k] != expected[k]:
                deny("CONTEXT_MISMATCH")
        if type(grant["runId"]) is not str or not re.fullmatch(r"[1-9][0-9]{0,19}",grant["runId"]):
            deny("RUN_ID")
        for k in ("sourceSha","workflowSha"):
            if not is_hex(grant[k],40): deny("SHA")
        for k in ("sourceBundleSha256","workflowArtifactSha256","policySha256","approvalSha256","isolationSha256"):
            if not is_hex(grant[k],64): deny("EVIDENCE_DIGEST")
        for k in ("receiverUid","receiverGid","brokerUid","brokerGid"):
            if type(grant[k]) is not int or not 0 < grant[k] <= 60000:
                deny("LINUX_ID")
        if grant["receiverUid"] == grant["brokerUid"] or grant["receiverGid"] == grant["brokerGid"]:
            deny("IDENTITY_NOT_DISTINCT")
        if not is_hex(grant["nonce"],32):
            deny("NONCE")
        start, end = grant["issuedAt"], grant["expiresAt"]
        if any(type(n) is not int for n in (start,end,now)) or not 0 < start <= now < end or end-start > MAX_TTL:
            deny("TTL")
        sig = envelope["signature"]
        if type(sig) is not str or len(sig) != 88:
            deny("SIGNATURE_SHAPE")
        decoded = base64.b64decode(sig, validate=True)
        if len(decoded) != 64 or base64.b64encode(decoded).decode("ascii") != sig:
            deny("SIGNATURE_SHAPE")
        body = DOMAIN + canonical(grant)
        trusted_key.verify(decoded, body)
        return VerifiedGrant(grant["nonce"], hashlib.sha256(body).hexdigest(), start, end)
    except GrantDenied:
        raise
    except (ValueError, TypeError, UnicodeError, InvalidSignature, RecursionError):
        deny("INVALID_ENVELOPE_OR_SIGNATURE")
