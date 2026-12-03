#!/usr/bin/env python3
"""Exact-format, fail-closed GPT02-1782 generation layout rehearsal.

This writer is STRICTLY DISPOSABLE. It cannot write the real
/var/lib/gpt02-1782-reader-attempts-dev registry, start timers, open Nginx,
authenticate Owner, read secrets, or grant any runtime operation. Its inputs
are pre-verified TEST fixtures, not a substitute for authenticated DB ingress.

Crash injection leaves a consumed intent fence or unmatched pointer. The only
safe response is a separate evidence-based close/reconciliation: never retry
a consumed intent and never silently clear a partially written registry.
"""
from __future__ import annotations

from dataclasses import dataclass
import fcntl
import hashlib
import os
from pathlib import Path
import stat

import gpt02_1782_attempt_context as context

MAX_WRITE = 200_000
TEST_PREFIX = ".test-gpt02-reserve-"
TEST_PARENT = Path("/var/lib")
LIVE_ROOT = Path("/var/lib/gpt02-1782-reader-attempts-dev")
PHASES = frozenset({"", "after_fence", "after_generation", "after_context",
                    "after_snapshot", "after_pending", "after_active"})


class ReservationBlocked(RuntimeError):
    pass


@dataclass(frozen=True)
class DisposableReservation:
    generation_id: str
    context_sha256: str
    state: str = "DISPOSABLE_LAYOUT_COMPLETE_ONLY"
    execution_permitted: bool = False
    reader_e2e_verified: bool = False
    job_checkpoint_changed: bool = False


def _root_fd(root: Path) -> int:
    if (not isinstance(root, Path) or root.parent != TEST_PARENT or
            not root.name.startswith(TEST_PREFIX) or root == LIVE_ROOT or
            os.geteuid() != 0 or os.getegid() != 0):
        raise ReservationBlocked("LIVE_REGISTRY_NOT_ALLOWED")
    try:
        return context.open_directory(root, exact_mode=0o700)
    except (OSError, context.ContextError):
        raise ReservationBlocked("DISPOSABLE_ROOT_UNSAFE") from None


def _subdir(parent: int, name: str) -> int:
    try:
        fd = os.open(name, os.O_RDONLY | os.O_DIRECTORY |
                     os.O_NOFOLLOW | os.O_CLOEXEC, dir_fd=parent)
        st = os.fstat(fd)
        if (not stat.S_ISDIR(st.st_mode) or st.st_uid != 0 or st.st_gid != 0 or
                stat.S_IMODE(st.st_mode) != 0o700):
            raise ReservationBlocked("REGISTRY_SUBDIRECTORY_UNSAFE")
        return fd
    except Exception:
        if "fd" in locals():
            os.close(fd)
        raise


def _once(fd: int, filename: str, payload: bytes) -> None:
    if (not filename or "/" in filename or filename in (".", "..") or
            type(payload) is not bytes or not 0 < len(payload) <= MAX_WRITE):
        raise ReservationBlocked("INVALID_RECORD")
    try:
        child = os.open(filename, os.O_WRONLY | os.O_CREAT | os.O_EXCL |
                        os.O_NOFOLLOW | os.O_CLOEXEC, 0o600, dir_fd=fd)
    except FileExistsError:
        raise ReservationBlocked("ALREADY_WRITTEN") from None
    try:
        os.fchmod(child, 0o600)
        total = 0
        while total < len(payload):
            n = os.write(child, payload[total:])
            if n <= 0:
                raise ReservationBlocked("INCOMPLETE_RECORD")
            total += n
        os.fsync(child)
    finally:
        os.close(child)
    os.fsync(fd)


def _mkdir(fd: int, name: str) -> int:
    try:
        os.mkdir(name, 0o700, dir_fd=fd)
    except FileExistsError:
        raise ReservationBlocked("GENERATION_ALREADY_EXISTS") from None
    os.fsync(fd)
    return _subdir(fd, name)


def _interrupted(at: str, trigger: str) -> None:
    if at == trigger:
        raise ReservationBlocked("INJECTED_CRASH_REQUIRES_RECONCILIATION")


def reserve_disposable(
    root: Path, document: dict, closed_snapshot: bytes, *,
    inject_at: str = "",
) -> DisposableReservation:
    """Write the exact resolver disk layout only under a root-owned temp dir.

    Inputs MUST NOT be treated as authenticated. This is not callable by the
    operational reader-attempt CLI. No source path can redirect to the live
    registry, and no result can authorize opening or E2E completion.
    """
    if inject_at not in PHASES:
        raise ReservationBlocked("UNKNOWN_CRASH_PHASE")
    try:
        context.validate_context(document)
    except context.ContextError:
        raise ReservationBlocked("CONTEXT_INVALID") from None
    if (type(closed_snapshot) is not bytes or
            len(closed_snapshot) != context.CLOSED_BYTES or
            hashlib.sha256(closed_snapshot).hexdigest() != context.CLOSED_SHA256 or
            closed_snapshot.count(context.GATE) != 1):
        raise ReservationBlocked("SNAPSHOT_PIN_MISMATCH")
    gid = context.generation_id(document["generationId"])
    raw = context.canonical_bytes(document)
    if len(raw) > context.MAX_CONTEXT_BYTES:
        raise ReservationBlocked("CONTEXT_TOO_LARGE")
    sha = context.digest(raw)
    pointer = context.canonical_bytes(context.pointer_document(gid, sha))
    fence = context.canonical_bytes({
        "schema": context.FENCE_SCHEMA, "scope": context.SCOPE,
        "generationId": gid, "contextSha256": sha,
    })
    root_fd = _root_fd(root)
    gen_fd = used_fd = child_fd = None
    try:
        fcntl.flock(root_fd, fcntl.LOCK_EX)
        gen_fd = _subdir(root_fd, "generations")
        used_fd = _subdir(root_fd, "used-intents")
        # A new generation is allowed only after every prior generation has
        # its immutable TERMINAL_CLOSED marker and both root pointers are
        # absent. The resolver checks exact context+fence+terminal for all
        # previous generations, including after crash/partial retirement.
        # Never clear or reuse any prior UUID/nonce/intent fence.
        if set(os.listdir(root_fd)) != {"generations", "used-intents"}:
            raise ReservationBlocked("ACTIVE_OR_UNRESOLVED_REGISTRY")
        if context.ROOT != root:
            raise ReservationBlocked("DISPOSABLE_CONTEXT_UNBOUND")
        try:
            previous = context.resolve_active(purpose="inspect")
        except context.ContextError:
            raise ReservationBlocked("UNRECONCILED_PRIOR_GENERATION") from None
        if previous is not None:
            raise ReservationBlocked("ACTIVE_PRIOR_GENERATION")
        prior = os.listdir(gen_fd)
        if len(prior) >= context.MAX_GENERATIONS:
            raise ReservationBlocked("REGISTRY_LIMIT")
        if gid in prior or gid + ".json" in os.listdir(used_fd):
            raise ReservationBlocked("CONSUMED_INTENT_ALREADY_USED")
        # Fence is durable BEFORE any generation file or active/pending pointer.
        _once(used_fd, gid + ".json", fence)
        _interrupted(inject_at, "after_fence")
        child_fd = _mkdir(gen_fd, gid)
        _interrupted(inject_at, "after_generation")
        _once(child_fd, "context.json", raw)
        _interrupted(inject_at, "after_context")
        _once(child_fd, "closed-vhost.conf", closed_snapshot)
        _interrupted(inject_at, "after_snapshot")
        _once(root_fd, "pending.json", pointer)
        _interrupted(inject_at, "after_pending")
        _once(root_fd, "active.json", pointer)
        _interrupted(inject_at, "after_active")
        return DisposableReservation(gid, sha)
    finally:
        if child_fd is not None:
            os.close(child_fd)
        if used_fd is not None:
            os.close(used_fd)
        if gen_fd is not None:
            os.close(gen_fd)
        os.close(root_fd)
