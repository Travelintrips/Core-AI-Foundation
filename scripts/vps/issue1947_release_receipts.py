"""Proposed CST-DEV release receipt comparison for Issue #1947. No gate wiring.

An independent host supplies all pins, the authenticated baseline and the
reviewed Stage 2 report digest. None may come from a claim. The two channel
keys attest fresh ledger readbacks after checking their respective decisions.
There is no live adapter, key provisioning, OTP handling or consumption here.
A match cannot replace an atomic release claim or prove build provenance.
"""
import hashlib
import json
import re
import secrets
import time
from dataclasses import asdict, dataclass
from typing import Callable

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey

from issue1947_dev_release_authorization import REPOSITORY, SHA64, ReleaseGrantDenied
from issue1947_postmerge_evidence import MergeContext, Reviewer, compare_postmerge_evidence
from issue1947_release_snapshot import SnapshotDenied, read_release_snapshot

OWNER = "CST_DEV_ISSUE1947_OWNER_RELEASE_INTENT_V1"
STAGE2 = "CST_DEV_ISSUE1947_STAGE2_RELEASE_REVIEW_V1"
READBACK = "CST_DEV_ISSUE1947_RELEASE_READBACK_V1"


@dataclass(frozen=True)
class ReceiptTrust:
    issuer: Reviewer
    reviewer: Reviewer
    owner_channel: Reviewer
    stage2_channel: Reviewer
    owner_id: int
    stage2_report_sha256: str


@dataclass(frozen=True)
class SignedReadback:
    payload: bytes
    signature: bytes


@dataclass(frozen=True)
class ReceiptExpectation:
    pin: Reviewer
    kind: str
    digest: str
    fields: dict


def _require(ok):
    if not ok:
        raise ReleaseGrantDenied("ISSUE1947_RELEASE_RECEIPTS_DENIED")


def _encode(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":")).encode("ascii")


def _check_trust(trust):
    _require(type(trust) is ReceiptTrust)
    pins = (trust.issuer, trust.reviewer, trust.owner_channel, trust.stage2_channel)
    for pin in pins:
        _require(type(pin) is Reviewer and pin.revoked is False
                 and type(pin.principal) is str and re.fullmatch("[A-Za-z0-9_-]{3,64}", pin.principal)
                 and type(pin.public_key) is bytes and len(pin.public_key) == 32 and any(pin.public_key))
    _require(len({p.principal.casefold() for p in pins}) == len(pins))
    _require(len({p.public_key for p in pins}) == len(pins))
    _require(type(trust.owner_id) is int and 0 < trust.owner_id < 2**53)
    report = trust.stage2_report_sha256
    _require(type(report) is str and SHA64.fullmatch(report) and report.strip("0"))


def verify_receipt_payload(raw, spec, grant):
    """Check the exact receipt against the independently reviewed scope."""
    _require(type(raw) is bytes and 0 < len(raw) <= 4096)
    _require(hashlib.sha256(raw).hexdigest() == spec.digest)
    try:
        obj = json.loads(raw)
    except (ValueError, RecursionError):
        raise ReleaseGrantDenied("ISSUE1947_RELEASE_RECEIPTS_DENIED") from None
    _require(type(obj) is dict)
    issued, expires, rid = obj.get("issued_at"), obj.get("expires_at"), obj.get("receipt_id")
    _require(type(issued) is int and type(expires) is int and
             0 < issued <= grant["issued_at"] < grant["expires_at"] <= expires <= issued + 900)
    _require(type(rid) is str and re.fullmatch("[a-f0-9]{32}", rid) and rid.strip("0"))
    # Reconstruct exactly the permitted fields. Unknown, duplicate and
    # noncanonical fields, including numeric aliases, cannot compare equal.
    _require(raw == _encode(dict(spec.fields, kind=spec.kind, issuer=spec.pin.principal,
                                 issued_at=issued, expires_at=expires, receipt_id=rid)))
    return issued, rid


def verify_readback_signature(signature, spec, nonce):
    # UNSPENT refers to the release receipt, never to a reusable OTP.
    _require(type(signature) is bytes and len(signature) == 64)
    message = _encode([READBACK, spec.kind, spec.digest, nonce, "CURRENT_UNSPENT"])
    try:
        Ed25519PublicKey.from_public_bytes(spec.pin.public_key).verify(signature, message)
    except (InvalidSignature, ValueError):
        raise ReleaseGrantDenied("ISSUE1947_RELEASE_RECEIPTS_DENIED") from None


def _read(read_current, spec, grant):
    nonce = secrets.token_hex(32)
    try:
        response = read_current(spec.kind, spec.digest, nonce)
    except Exception:
        raise ReleaseGrantDenied("ISSUE1947_READBACK_UNAVAILABLE") from None
    _require(type(response) is SignedReadback)
    verify_readback_signature(response.signature, spec, nonce)
    return verify_receipt_payload(response.payload, spec, grant)


def verified_expectations(*, context, trust, grant_bytes, grant_signature, review_signature):
    """Shared by client and provider. Only the host supplies these inputs."""
    _check_trust(trust)
    _require(type(grant_bytes) is bytes)
    comparison = compare_postmerge_evidence(
        expected=context, grant_bytes=grant_bytes, grant_signature=grant_signature,
        issuer_key=trust.issuer.public_key, issuer_principal=trust.issuer.principal,
        reviewer=trust.reviewer, review_signature=review_signature)
    _require(comparison["signatures_match"] is True and comparison["release_authorized"] is False)
    release = asdict(context)
    owner_digest = release.pop("owner_intent_receipt_sha256")
    stage_digest = release.pop("stage2_receipt_sha256")
    _require(trust.stage2_report_sha256 not in (
        context.bundle_sha256, context.inventory_sha256, owner_digest, stage_digest))
    common = dict(repository=REPOSITORY, project="xssrfshdrtdfupgqwfdw", environment="development",
                  release=release)
    stage = ReceiptExpectation(
        trust.stage2_channel, STAGE2, stage_digest,
        dict(common, decision="APPROVED_DEV_RELEASE_REVIEW_ONLY",
             reviewer_report_sha256=trust.stage2_report_sha256))
    owner = ReceiptExpectation(
        trust.owner_channel, OWNER, owner_digest,
        dict(common, decision="APPROVE_DEV_SOURCE_RELEASE_ONLY", owner_id=trust.owner_id,
             method="CST_HUB_GOOGLE_SUPERADMIN_EMAIL_OTP", stage2_receipt_sha256=stage_digest))
    return json.loads(grant_bytes), {STAGE2: stage, OWNER: owner}


def verify_release_receipts(*, cwd, baseline_sha, source_sha, merge_base_parent, pr_head_sha,
                            bundle_path, owner_receipt_sha256, stage2_receipt_sha256,
                            trust: ReceiptTrust, grant_bytes, grant_signature, review_signature,
                            read_current: Callable[[str, str, str], SignedReadback]):
    """Read-only comparison. The callback takes purpose, receipt digest and fresh nonce."""
    _check_trust(trust)
    _require(callable(read_current) and type(grant_bytes) is bytes)

    def current_snapshot():
        try:
            return read_release_snapshot(cwd=cwd, baseline_sha=baseline_sha, source_sha=source_sha,
                                         merge_base_parent=merge_base_parent, pr_head_sha=pr_head_sha,
                                         bundle_path=bundle_path)
        except SnapshotDenied:
            raise ReleaseGrantDenied("ISSUE1947_RELEASE_SNAPSHOT_DENIED") from None

    snapshot = current_snapshot()
    context = MergeContext(**asdict(snapshot), owner_intent_receipt_sha256=owner_receipt_sha256,
                           stage2_receipt_sha256=stage2_receipt_sha256)
    grant, specs = verified_expectations(
        context=context, trust=trust, grant_bytes=grant_bytes, grant_signature=grant_signature,
        review_signature=review_signature)
    stage_time, stage_receipt_id = _read(read_current, specs[STAGE2], grant)
    owner_time, owner_receipt_id = _read(read_current, specs[OWNER], grant)
    _require(stage_time <= owner_time and stage_receipt_id != owner_receipt_id)
    # Channel reads can take time. Fail if the package has since changed.
    _require(current_snapshot() == snapshot)
    _require(grant["issued_at"] <= time.time() < grant["expires_at"])
    return dict(scope="DEV_RELEASE_RECEIPT_COMPARISON_ONLY", source_sha=source_sha,
                owner_readback_matches=True, stage2_readback_matches=True,
                release_authorized=False, receipt_consumed=False, worker_authorized=False,
                prod_authorized=False, deployment_authorized=False)
