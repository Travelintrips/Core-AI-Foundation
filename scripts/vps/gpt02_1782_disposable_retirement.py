#!/usr/bin/env python3
"""Offline-only irreversible GPT02-1782 generation retirement rehearsal.

NEVER writes the operational registry. Only a root-owned disposable fixture
under /var/lib/.test-gpt02-reserve-* can be passed. External closeout evidence
digest is a synthetic value, NOT real proof of HTTP503, zero DB sessions,
native issuer, or E2E. No operational CLI calls this module.

The durable terminal marker is written BEFORE either active/pending pointer
is removed. Crashes leave a retired generation or damaged coordination,
both requiring independent reconciliation. The intent fence is never deleted.
"""
from __future__ import annotations

from dataclasses import dataclass
import fcntl
import os
from pathlib import Path
import re

import gpt02_1782_attempt_context as context
from gpt02_1782_disposable_registry import (
    _root_fd, _subdir, _once, ReservationBlocked,
)

SHA = re.compile(r"^[a-f0-9]{64}$")
PHASES = frozenset({"", "after_terminal", "after_pending", "after_active"})


@dataclass(frozen=True)
class DisposableRetirement:
    generation_id: str
    context_sha256: str
    state: str = "TERMINAL_CLOSED_DISPOSABLE_ONLY"
    permanent_intent_preserved: bool = True
    actual_closeout_verified: bool = False
    reader_e2e_verified: bool = False
    reserve_permitted: bool = False
    job_checkpoint_changed: bool = False


def retire_disposable(root: Path, gid: str, sha: str, digest: str,
                      *, closed_at_ms: int, inject_at: str = "") -> DisposableRetirement:
    if (inject_at not in PHASES or type(gid) is not str or
            type(sha) is not str or type(digest) is not str or
            SHA.fullmatch(sha) is None or SHA.fullmatch(digest) is None or
            type(closed_at_ms) is not int or
            not 0 < closed_at_ms <= context.MAX_SAFE_INTEGER):
        raise ReservationBlocked("INVALID_CLOSEOUT_INPUT")
    try:
        context.generation_id(gid)
    except context.ContextError:
        raise ReservationBlocked("INVALID_GENERATION_ID") from None
    root_fd = _root_fd(root)
    generation_fd = used_fd = selected_fd = None
    try:
        fcntl.flock(root_fd, fcntl.LOCK_EX)
        if context.ROOT != root:
            raise ReservationBlocked("DISPOSABLE_CONTEXT_UNBOUND")
        try:
            active = context.resolve_active(purpose="inspect")
        except context.ContextError:
            raise ReservationBlocked("COORDINATION_UNRESOLVED") from None
        if (active is None or active.coordination != "MATCH" or
                active.generation_id != gid or active.context_sha256 != sha):
            raise ReservationBlocked("GENERATION_MISMATCH")
        generation_fd = _subdir(root_fd, "generations")
        used_fd = _subdir(root_fd, "used-intents")
        selected_fd = _subdir(generation_fd, gid)
        generations = set(os.listdir(generation_fd))
        fences = set(os.listdir(used_fd))
        if (gid not in generations or
                fences != {item + ".json" for item in generations} or
                len(generations) > context.MAX_GENERATIONS or
                set(os.listdir(selected_fd)) != {"context.json", "closed-vhost.conf"} or
                set(os.listdir(root_fd)) != {"generations", "used-intents",
                                            "pending.json", "active.json"}):
            raise ReservationBlocked("REGISTRY_STATE_MISMATCH")
        # The active pointer resolves one generation; explicitly check
        # *all* preceding generations are immutable, fenced, and terminal.
        for prior in generations - {gid}:
            try:
                context.generation_id(prior)
                record = context.read_root_file(
                    context.generation_path(prior) / "context.json",
                    limit=context.MAX_CONTEXT_BYTES)
                prior_sha = context.digest(record.data)
                context.load_context(prior, prior_sha, coordination="MATCH")
                context._intent_fence(prior, prior_sha)
                if not context._terminal_exists(prior, prior_sha):
                    raise ReservationBlocked("PREVIOUS_GENERATION_NOT_CLOSED")
            except (context.ContextError, OSError, ValueError):
                raise ReservationBlocked("PREVIOUS_GENERATION_UNVERIFIED") from None
        record = context.canonical_bytes({
            "schema": context.TERMINAL_SCHEMA, "scope": context.SCOPE,
            "generationId": gid, "contextSha256": sha,
            "state": "TERMINAL_CLOSED", "closedAtMs": closed_at_ms,
            "evidenceSha256": digest, "readerE2eVerified": False,
            "jobCheckpointChanged": False,
        })
        _once(selected_fd, "terminal.json", record)
        if inject_at == "after_terminal":
            raise ReservationBlocked("INJECTED_CLOSE_INTERRUPTION")
        os.unlink("pending.json", dir_fd=root_fd)
        os.fsync(root_fd)
        if inject_at == "after_pending":
            raise ReservationBlocked("INJECTED_CLOSE_INTERRUPTION")
        os.unlink("active.json", dir_fd=root_fd)
        os.fsync(root_fd)
        if inject_at == "after_active":
            raise ReservationBlocked("INJECTED_CLOSE_INTERRUPTION")
        if context.resolve_active(purpose="inspect") is not None:
            raise ReservationBlocked("POST_CLOSE_COORDINATION_UNRESOLVED")
        terminal = context.json_object(context.read_root_file(
            context.generation_path(gid) / "terminal.json").data)
        if terminal.get("evidenceSha256") != digest:
            raise ReservationBlocked("TERMINAL_READBACK_MISMATCH")
        if not (root / "used-intents" / (gid + ".json")).is_file():
            raise ReservationBlocked("CONSUMED_FENCE_MISSING")
        return DisposableRetirement(gid, sha)
    except ReservationBlocked:
        raise
    except (OSError, ValueError, context.ContextError):
        raise ReservationBlocked("RETIREMENT_UNVERIFIED") from None
    finally:
        if selected_fd is not None:
            os.close(selected_fd)
        if used_fd is not None:
            os.close(used_fd)
        if generation_fd is not None:
            os.close(generation_fd)
        os.close(root_fd)


if __name__ == "__main__":
    raise SystemExit("DISPOSABLE_ONLY_NO_CLI")
