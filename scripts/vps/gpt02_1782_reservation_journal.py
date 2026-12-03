#!/usr/bin/env python3
"""Durable *offline* GPT02-1782 reservation journal.

The caller must have independently verified native signed proof and the
canonical database intent. This module DOES NOT perform that verification,
grant opening, or expose any live reservation entrypoint.

The only writer is explicitly test-scoped: no runtime path or protected
credential path can be supplied. Production activation requires separate
source-reviewed binding and native checks.
"""
from __future__ import annotations

import fcntl
import hashlib
import json
import os
import stat
from dataclasses import dataclass
from pathlib import Path

import gpt02_1782_attempt_context as context
from gpt02_1782_reservation_preflight import (
    ReservationConsistency, validate_intent_consistency,
    normalize_native_canonical_intent,
)
from gpt02_1782_signed_evidence_preflight import (
    validate_signed_public_evidence, verify_document_against_signed_evidence,
)

REGISTRY_SCHEMA = "gpt02-reader-attempt-registry-staged/v1"
MAX_RECORD = 32768


class JournalRejected(RuntimeError):
    pass


@dataclass(frozen=True)
class StagedJournalEvidence:
    generation_id: str
    context_sha256: str
    state: str = "STAGED_OFFLINE_ONLY"
    execution_permitted: bool = False
    reader_e2e_verified: bool = False


def _require(test_root: Path):
    # This explicit cap prevents unreviewed code from writing the live registry.
    if (not isinstance(test_root, Path) or not test_root.is_absolute() or
            test_root == context.ROOT or context.ROOT in test_root.parents or
            not test_root.name.startswith("gpt02-staged-") or
            test_root.is_symlink()):
        raise JournalRejected("RUNTIME_REGISTRY_FORBIDDEN")
    if not test_root.exists():
        raise JournalRejected("TEST_ROOT_MISSING")
    st = test_root.lstat()
    if (not stat.S_ISDIR(st.st_mode) or st.st_uid != os.getuid() or
            stat.S_IMODE(st.st_mode) != 0o700):
        raise JournalRejected("TEST_ROOT_UNSAFE")


def _write_once(parent: Path, name: str, data: bytes) -> None:
    if not 0 < len(data) <= MAX_RECORD:
        raise JournalRejected("RECORD_SIZE_INVALID")
    fd = os.open(parent / name, os.O_WRONLY | os.O_CREAT | os.O_EXCL |
                 os.O_NOFOLLOW | os.O_CLOEXEC, 0o600)
    try:
        os.fchmod(fd, 0o600)
        with os.fdopen(fd, "wb", closefd=False) as stream:
            stream.write(data)
            stream.flush()
            os.fsync(fd)
    finally:
        os.close(fd)
    directory = os.open(parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        os.fsync(directory)
    finally:
        os.close(directory)


def _mkdir_once(path: Path):
    path.mkdir(mode=0o700, exist_ok=False)
    descriptor = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        os.fsync(descriptor)
    finally:
        os.close(descriptor)


def stage_offline_reservation(
    test_root: Path, public_document: dict, matched: ReservationConsistency,
    *, simulate_failure_at: str = "",
) -> StagedJournalEvidence:
    """Append-only staged evidence; never activates a reader or runtime action.

    An interrupted stage never resumes by overwriting a fence. All caller
    inputs, including matched, are untrusted: the output is non-authorizing.
    """
    _require(test_root)
    if simulate_failure_at not in ("", "after_fence", "after_context", "after_snapshot"):
        raise JournalRejected("FAILURE_INJECTION_INVALID")
    if not isinstance(matched, ReservationConsistency):
        raise JournalRejected("MATCH_REQUIRED")
    if matched.execution_permitted or matched.opening_permitted or matched.checkpoint_changed:
        raise JournalRejected("AUTHORITY_INJECTION_REFUSED")
    context.validate_context(public_document)
    gid = context.generation_id(public_document["generationId"])
    if (matched.generation_id != gid or
            matched.worker_digest != public_document["workerAttestationSha256"] or
            matched.claim_id != public_document["canonicalClaimId"]):
        raise JournalRejected("MATCH_MISMATCH")
    raw = context.canonical_bytes(public_document)
    sha = hashlib.sha256(raw).hexdigest()
    if public_document["snapshotSha256"] != context.CLOSED_SHA256:
        raise JournalRejected("SNAPSHOT_PIN_INVALID")

    lock = os.open(test_root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        # The lock belongs to this test-only root and protects even concurrent
        # processes. This is a prototype, not an operational release lock.
        fcntl.flock(lock, fcntl.LOCK_EX)
        root_file = test_root / (gid + ".fence.json")
        if root_file.exists() or root_file.is_symlink():
            raise JournalRejected("INTENT_ALREADY_CONSUMED")
        entry = test_root / gid
        if entry.exists() or entry.is_symlink():
            raise JournalRejected("GENERATION_ALREADY_EXISTS")
        _mkdir_once(entry)
        _write_once(test_root, gid + ".fence.json", context.canonical_bytes({
            "schema": REGISTRY_SCHEMA, "generationId": gid, "contextSha256": sha,
            "readerE2eVerified": False, "executionPermitted": False,
        }))
        if simulate_failure_at == "after_fence":
            raise JournalRejected("INJECTED_INTERRUPTION")
        _write_once(entry, "context.json", raw)
        if simulate_failure_at == "after_context":
            raise JournalRejected("INJECTED_INTERRUPTION")
        _write_once(entry, "snapshot-digest.json", context.canonical_bytes({
            "sha256": context.CLOSED_SHA256, "bytes": context.CLOSED_BYTES,
            "vhostCopied": False, "executionPermitted": False,
        }))
        if simulate_failure_at == "after_snapshot":
            raise JournalRejected("INJECTED_INTERRUPTION")
        _write_once(entry, "ready.json", context.canonical_bytes({
            "schema": REGISTRY_SCHEMA, "contextSha256": sha,
            "executionPermitted": False, "readerE2eVerified": False,
        }))
        return StagedJournalEvidence(gid, sha)
    finally:
        os.close(lock)


def stage_verified_offline_reservation(
    test_root: Path, intent: dict, public_document: dict,
    public_config: bytes, signed_worker: bytes, signed_issuer: bytes,
    *, observed_ms: int, published_worker: bytes | None = None,
    native_mailbox: bytes | None = None,
) -> StagedJournalEvidence:
    """All evidence checks must pass BEFORE test-only O_EXCL reservation.

    The supplied intent dict is still NOT authenticated by this pure function:
    real activation must obtain it from an independently authenticated DB
    read. This function cannot write the runtime registry or open Nginx.
    """
    signed_evidence = validate_signed_public_evidence(
        public_config, signed_worker, signed_issuer,
        observed_ms=observed_ms, published_worker=published_worker,
        native_mailbox=native_mailbox,
    )
    verify_document_against_signed_evidence(public_document, signed_evidence)
    consistency = validate_intent_consistency(
        intent, public_document, observed_ms=observed_ms,
    )
    return stage_offline_reservation(test_root, public_document, consistency)


def stage_verified_native_offline_reservation(
    test_root: Path, native_row: dict, public_document: dict,
    public_config: bytes, signed_worker: bytes, signed_issuer: bytes,
    *, observed_ms: int, published_worker: bytes | None = None,
    native_mailbox: bytes | None = None,
) -> StagedJournalEvidence:
    """Real DB row SHAPE + genuine signatures, but strictly TEST-ONLY mutation.

    Only the DB connector can attest where native_row came from. This function
    cannot authenticate its caller or write /var/lib/gpt02-1782-reader-attempts-dev.
    """
    normalized = normalize_native_canonical_intent(native_row, signed_worker)
    return stage_verified_offline_reservation(
        test_root, normalized, public_document,
        public_config, signed_worker, signed_issuer,
        observed_ms=observed_ms, published_worker=published_worker,
        native_mailbox=native_mailbox,
    )
