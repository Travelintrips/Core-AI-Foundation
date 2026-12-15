"""Offline DEV review candidate. No gate integration or activation.

The caller must obtain the expected merge, build, inventory and receipt digests
independently. Neither input hashes nor this comparison authenticate a person.
A second signature binds a V1 grant to a reviewed post-merge context. It is
NOT a Stage 2 design signature, an OTP verifier or a substitute for either.
No trust store, signing, receipt consumption, or deployment is implemented.
"""
import base64
import hashlib
import json
import re
from dataclasses import dataclass

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey

from issue1947_dev_release_authorization import (
    B64, REPOSITORY, SHA40, SHA64, ReleaseGrantDenied, verify_release_grant,
)


@dataclass(frozen=True)
class MergeContext:
    baseline_sha: str
    source_sha: str
    merge_base_parent: str
    pr_head_sha: str
    tree_sha: str
    bundle_sha256: str
    inventory_sha256: str
    owner_intent_receipt_sha256: str
    stage2_receipt_sha256: str


@dataclass(frozen=True)
class Reviewer:
    principal: str
    public_key: bytes
    revoked: bool = True


def _require(ok):
    if not ok:
        raise ReleaseGrantDenied("ISSUE1947_POSTMERGE_EVIDENCE_DENIED")


def _validate(context):
    _require(type(context) is MergeContext)
    ids = (context.baseline_sha, context.source_sha, context.merge_base_parent,
           context.pr_head_sha, context.tree_sha)
    digests = (context.bundle_sha256, context.inventory_sha256,
               context.owner_intent_receipt_sha256, context.stage2_receipt_sha256)
    for values, pattern in ((ids, SHA40), (digests, SHA64)):
        _require(all(type(x) is str and pattern.fullmatch(x) and x.strip("0")
                     for x in values))
    # A deployed baseline can also be the first parent.
    _require(len(set(ids[1:])) == 4 and ids[0] not in (ids[1], ids[3], ids[4]))
    _require(len(set(digests)) == len(digests))


def _signed_bytes(context, grant_bytes):
    # Domain separation from the existing grant, OTP and design signatures.
    packet = dict(kind="CST_DEV_ISSUE1947_POSTMERGE_REVIEW_V1",
                  repository=REPOSITORY, environment="development",
                  grant_sha256=hashlib.sha256(grant_bytes).hexdigest(),
                  **vars(context))
    return json.dumps(packet, sort_keys=True, separators=(",", ":")).encode("ascii")


def compare_postmerge_evidence(*, expected, grant_bytes, grant_signature,
                               issuer_key, issuer_principal, reviewer, review_signature):
    """Compare offline evidence only. No permission is returned even on a match."""
    _validate(expected)
    _require(type(reviewer) is Reviewer and reviewer.revoked is False)
    for principal in (issuer_principal, reviewer.principal):
        _require(type(principal) is str and
                 re.fullmatch(r"[A-Za-z0-9_-]{3,64}", principal))
    _require(issuer_principal.casefold() != reviewer.principal.casefold())
    for key in (issuer_key, reviewer.public_key):
        _require(type(key) is bytes and len(key) == 32 and any(key))
    _require(issuer_key != reviewer.public_key)
    for sig in (grant_signature, review_signature):
        _require(type(sig) is str and B64.fullmatch(sig))
        _require(base64.urlsafe_b64encode(base64.urlsafe_b64decode(sig + "=="))
                 .decode("ascii").rstrip("=") == sig)
    try:
        grant = verify_release_grant(
            payload_bytes=grant_bytes, signature_b64url=grant_signature,
            pinned_public_key=issuer_key, target_source_sha=expected.source_sha,
            current_baseline_sha=expected.baseline_sha,
            owner_intent_receipt_sha256=expected.owner_intent_receipt_sha256)
        doc = json.loads(grant_bytes)
        _require(grant["verified"] is True and doc["issuer"] == issuer_principal
                 and doc["reviewer"] == reviewer.principal)
        Ed25519PublicKey.from_public_bytes(reviewer.public_key).verify(
            base64.urlsafe_b64decode(review_signature + "=="),
            _signed_bytes(expected, grant_bytes))
    except (InvalidSignature, ValueError, TypeError, RecursionError) as exc:
        raise ReleaseGrantDenied("ISSUE1947_POSTMERGE_EVIDENCE_DENIED") from exc
    return dict(scope="OFFLINE_POSTMERGE_COMPARISON_ONLY", signatures_match=True,
                source_sha=expected.source_sha, release_authorized=False,
                owner_otp_verified=False, stage2_approval_verified=False,
                receipt_consumed=False, worker_authorized=False, prod_authorized=False)
