#!/usr/bin/env python3
"""Pure signed-public-proof preflight for GPT02-1782 CST-DEV.

Consumes only public signer pins and signed envelopes. Deliberately DOES NOT
verify the canonical DB row, Owner session, credential lease or live host state.
Nothing returned by this module grants execution or signs/publishes anything.
"""
from __future__ import annotations

from dataclasses import dataclass
from hashlib import sha256
from pathlib import Path
from types import SimpleNamespace
import os
import stat

import gpt02_1782_attempt_context as context

AUDITED_VERIFIER_SHA = "c7dd31c804f6ba4cb0ec5fec3fd4c1b0d6e71cc8768e6d447294f442c2c92bd5"
MAX_PUBLIC_BYTES = 16384
VERIFIER_PATH = Path(__file__).parent / "gpt02_owner_ledger_fresh_readiness_readonly.py"


class PublicEvidenceRejected(ValueError):
    pass


@dataclass(frozen=True)
class SignedPublicEvidence:
    worker_digest: str
    credential_id: str
    credential_binding: str
    worker_nonce: str
    worker_not_before_ms: int
    worker_expires_ms: int
    issuer_receipt_id: str
    issuer_expires_ms: int
    signer_pins_verified: bool = True
    verified_public_signatures: bool = True
    canonical_intent_authenticated: bool = False
    owner_authenticated: bool = False
    execution_permitted: bool = False
    reader_e2e_verified: bool = False


def _pinned_verifier() -> SimpleNamespace:
    """Hash exact trusted source bytes BEFORE compiling any executable content.

    Source checkout is root0644; installed production diagnostics are root0700.
    There is no CLI or caller-selected source path.
    """
    descriptor = None
    try:
        descriptor = os.open(VERIFIER_PATH, os.O_RDONLY | os.O_NOFOLLOW |
                             os.O_NONBLOCK | os.O_CLOEXEC)
        first = os.fstat(descriptor)
        mode = stat.S_IMODE(first.st_mode)
        if (not stat.S_ISREG(first.st_mode) or first.st_nlink != 1 or
                mode not in (0o644, 0o700) or
                (mode == 0o700 and (first.st_uid != 0 or first.st_gid != 0)) or
                not 0 < first.st_size <= 65536):
            raise PublicEvidenceRejected("VERIFIER_SOURCE_UNSAFE")
        data = bytearray()
        while len(data) <= 65536:
            part = os.read(descriptor, min(65537-len(data), 65536))
            if not part:
                break
            data.extend(part)
        after = os.fstat(descriptor)
        current = os.stat(VERIFIER_PATH, follow_symlinks=False)
        identity = lambda s: (s.st_dev, s.st_ino, s.st_size, s.st_mtime_ns, s.st_ctime_ns)
        if (identity(first) != identity(after) or identity(first) != identity(current) or
                len(data) != first.st_size or
                sha256(data).hexdigest() != AUDITED_VERIFIER_SHA):
            raise PublicEvidenceRejected("VERIFIER_SOURCE_DRIFT")
    except PublicEvidenceRejected:
        raise
    except (OSError, ValueError):
        raise PublicEvidenceRejected("VERIFIER_SOURCE_UNAVAILABLE") from None
    finally:
        if descriptor is not None:
            os.close(descriptor)
    scope = {"__name__": "gpt02_1782_pinned_public_verifier", "__file__": str(VERIFIER_PATH)}
    # This is the exact original reviewed module, not user-controlled code.
    exec(compile(bytes(data), str(VERIFIER_PATH), "exec"), scope)
    needed = ("verify_public_custody", "verify_publisher_lineage",
              "_parse_pins", "_trust", "_signed",
              "WORKER_TARGET", "WORKER_FIELDS", "DBA_TARGET", "DBA_FIELDS")
    if any(name not in scope for name in needed):
        raise PublicEvidenceRejected("VERIFIER_CONTRACT_INVALID")
    return SimpleNamespace(**{key: scope[key] for key in needed})


@dataclass(frozen=True)
class SignedWorkerPublication:
    worker_digest: str
    credential_id: str
    credential_binding: str
    worker_nonce: str
    worker_not_before_ms: int
    worker_expires_ms: int
    attestor_signature_verified: bool = True
    publisher_ack_verified: bool = True
    issuer_private_custody_verified: bool = False
    canonical_owner_session_verified: bool = False
    execution_permitted: bool = False
    reader_e2e_verified: bool = False


def validate_signed_worker_publication(
    public_config: bytes, signed_worker: bytes, published_worker: bytes,
    native_mailbox: bytes, *, observed_ms: int,
) -> SignedWorkerPublication:
    """Reservation-stage proof: worker+Publisher ACK, NEVER require DBA receipt.

    The genuine signed issuer receipt is generated only AFTER a protected
    generation is reserved and its native custodian begins. Requiring it at
    reservation would create an impossible circular dependency.
    """
    if (type(observed_ms) is not int or
            not 0 < observed_ms <= context.MAX_SAFE_INTEGER or
            any(type(b) is not bytes or not 0 < len(b) <= MAX_PUBLIC_BYTES
                for b in (public_config, signed_worker, published_worker,
                          native_mailbox))):
        raise PublicEvidenceRejected("INPUT_INVALID")
    try:
        from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat
        verifier = _pinned_verifier()
        values, preparation_off = verifier._parse_pins(public_config)
        # Without exact opt-in the existing verifier intentionally treats
        # Publisher ACK as optional. This new reserve-stage path never does.
        if (not preparation_off or
                public_config.splitlines().count(
                    b"GPT02_DEV_CUSTODY_DBA_REQUIRE_HANDOFF_ACK=true") != 1):
            raise PublicEvidenceRejected("PUBLISHER_ACK_REQUIRED")
        attestor = verifier._trust(values, "ATTESTOR")
        issuer_pin = verifier._trust(values, "ISSUER")
        if (attestor.public_bytes(Encoding.Raw,PublicFormat.Raw) ==
                issuer_pin.public_bytes(Encoding.Raw,PublicFormat.Raw)):
            raise PublicEvidenceRejected("SIGNER_SEPARATION_FAILED")
        worker, digest, current = verifier._signed(
            signed_worker, verifier.WORKER_TARGET,
            verifier.WORKER_FIELDS, attestor, observed_ms,
        )
        if (current is not True or not verifier.verify_publisher_lineage(
                signed_worker, published_worker, native_mailbox, attestor,
                observed_ms)):
            raise PublicEvidenceRejected("PUBLISHER_LINEAGE_UNVERIFIED")
        return SignedWorkerPublication(
            digest, worker["credentialId"],worker["credentialBinding"],
            worker["nonce"],worker["notBefore"],worker["expiresAt"],
        )
    except PublicEvidenceRejected:
        raise
    except Exception:
        raise PublicEvidenceRejected("WORKER_PUBLICATION_UNVERIFIED") from None


def validate_signed_public_evidence(
    public_config: bytes, signed_worker: bytes, signed_issuer: bytes,
    *, observed_ms: int, published_worker: bytes | None = None,
    native_mailbox: bytes | None = None,
) -> SignedPublicEvidence:
    """Use the already-reviewed Ed25519 verifier and exact native v2 schema."""
    fields = (public_config, signed_worker, signed_issuer)
    if (type(observed_ms) is not int or not 0 < observed_ms <= context.MAX_SAFE_INTEGER or
            any(type(b) is not bytes or not 0 < len(b) <= MAX_PUBLIC_BYTES for b in fields) or
            (published_worker is not None and (type(published_worker) is not bytes or
             not 0 < len(published_worker) <= MAX_PUBLIC_BYTES)) or
            (native_mailbox is not None and (type(native_mailbox) is not bytes or
             not 0 < len(native_mailbox) <= MAX_PUBLIC_BYTES))):
        raise PublicEvidenceRejected("INPUT_INVALID")
    try:
        audited = _pinned_verifier()
        report = audited.verify_public_custody(
            public_config, signed_worker, signed_issuer, observed_ms,
            publisher=published_worker, mailbox=native_mailbox)
        if (report.get("public_custody_current") is not True or
                report.get("dba_preparation_off") is not True):
            raise PublicEvidenceRejected("PUBLIC_CUSTODY_UNVERIFIED")
        pins, preparation_off = audited._parse_pins(public_config)
        worker_key = audited._trust(pins, "ATTESTOR")
        issuer_key = audited._trust(pins, "ISSUER")
        worker, digest, current = audited._signed(
            signed_worker, audited.WORKER_TARGET, audited.WORKER_FIELDS,
            worker_key, observed_ms)
        issuer, _, issuer_current = audited._signed(
            signed_issuer, audited.DBA_TARGET, audited.DBA_FIELDS,
            issuer_key, observed_ms)
        if not all((preparation_off, current, issuer_current,
                    issuer["workerAttestationSha256"] == digest,
                    issuer["credentialId"] == worker["credentialId"],
                    issuer["credentialBinding"] == worker["credentialBinding"])):
            raise PublicEvidenceRejected("CROSS_RECEIPT_BINDING_FAILED")
        return SignedPublicEvidence(
            digest, worker["credentialId"], worker["credentialBinding"],
            worker["nonce"], worker["notBefore"], worker["expiresAt"],
            issuer["receiptId"], issuer["expiresAt"])
    except PublicEvidenceRejected:
        raise
    except Exception:
        # No private key, raw proof, signature, credential or diagnostic leakage.
        raise PublicEvidenceRejected("PUBLIC_CUSTODY_UNVERIFIED") from None


def verify_document_against_signed_evidence(public_document: dict,
                                            evidence: SignedPublicEvidence) -> None:
    """Match context to genuine public proof; still does not authorize reserve."""
    if type(evidence) is not SignedPublicEvidence or evidence.execution_permitted:
        raise PublicEvidenceRejected("EVIDENCE_INVALID")
    try:
        context.validate_context(public_document)
    except context.ContextError:
        raise PublicEvidenceRejected("CONTEXT_INVALID") from None
    if (public_document["workerAttestationSha256"] != evidence.worker_digest or
            public_document["credentialId"] != evidence.credential_id or
            public_document["credentialBinding"] != evidence.credential_binding or
            public_document["canonicalNonce"] != evidence.worker_nonce or
            public_document["workerNotBeforeMs"] != evidence.worker_not_before_ms or
            public_document["workerExpiresAtMs"] != evidence.worker_expires_ms):
        raise PublicEvidenceRejected("SIGNED_WORKER_BINDING_MISMATCH")
