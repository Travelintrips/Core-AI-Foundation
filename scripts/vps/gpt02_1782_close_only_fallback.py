#!/usr/bin/env python3
"""GPT02-1782 CST-DEV: independently invocable CLOSE-ONLY fallback.

SOURCE CANDIDATE ONLY; not installed or armed. This tool can only reconcile the
already reviewed GPT02 Nginx 503 guard. It CANNOT open the gate, create a reader
lease, mint proof, stop or resume the shared DEV watcher, or claim Owner E2E PASS.
A separately Owner-authorized operator must install/review/arm its systemd unit.
"""
from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path
import stat
import subprocess
import sys

GUARD = Path("/usr/local/sbin/gpt02_owner_ledger_nginx_restore_guard.py")
GUARD_SHA = "67813c266d7aab9dfff3395cee3b645f8d9d1c0c4591199a2be34e07cd8281fe"
ACTIVE = Path("/etc/nginx/sites-enabled/dev-ai-task.cstlogistic.co.id")
# IMPORTANT: sites-available and sites-enabled are DIFFERENT regular files in
# the actual DEV host. Always pass the explicit sites-enabled target.
BACKUP = Path("/etc/nginx/dev-ai-task.gpt02-1782-window-backup.conf")
CLOSED_URL = (
    "https://dev-ai-task.cstlogistic.co.id/api/gpt02-owner-ledger/decision/"
    "00000000-0000-4000-8000-000000000000"
)
MAX_SITE = 200_000
MAX_GUARD = 49_152  # Exact GUARD_SHA is still mandatory.


class RecoveryBlocked(RuntimeError):
    """Public bounded code; protected subprocess stderr is never returned."""


def read_root_file(path: Path, mode: int | tuple[int, ...], limit: int) -> bytes:
    allowed_modes = (mode,) if isinstance(mode, int) else mode
    fd = None
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK)
        before = os.fstat(fd)
        if (not stat.S_ISREG(before.st_mode) or before.st_uid != 0 or
            before.st_gid != 0 or before.st_nlink != 1 or
            stat.S_IMODE(before.st_mode) not in allowed_modes or
            not 0 < before.st_size <= limit):
            raise RecoveryBlocked("UNTRUSTED_ROOT_FILE")
        data = os.read(fd, limit + 1)
        after = os.fstat(fd)
        keys = ("st_dev", "st_ino", "st_mode", "st_uid", "st_gid",
                "st_nlink", "st_size", "st_mtime_ns", "st_ctime_ns")
        if len(data) != before.st_size or any(
            getattr(before, k) != getattr(after, k) for k in keys
        ):
            raise RecoveryBlocked("FILE_CHANGED_DURING_READ")
        return data
    except OSError:
        raise RecoveryBlocked("FILE_UNAVAILABLE") from None
    finally:
        if fd is not None:
            os.close(fd)


def pinned_guard() -> dict:
    src = read_root_file(GUARD, 0o700, MAX_GUARD)
    if hashlib.sha256(src).hexdigest() != GUARD_SHA:
        raise RecoveryBlocked("PINNED_GUARD_MISMATCH")
    scope = {"__name__": "gpt02_inert_closeonly_verified_guard",
             "__file__": str(GUARD)}
    # The guard itself verifies/compiles the existing SHA-pinned boot checker.
    # __name__ is NOT __main__: its CLI is never invoked by loading the source.
    exec(compile(src, str(GUARD), "exec"), scope)
    if not all(callable(scope.get(name)) for name in
               ("checked", "permitted_open_to_closed")):
        raise RecoveryBlocked("GUARD_PURE_API_MISSING")
    return scope


def recovery_plan(guard: dict, active: bytes, backup: bytes | None) -> str:
    """Pure function using exact installed canonical guard, never weaker rules."""
    if guard["checked"](active):
        if backup is None:
            return "CLOSED_NO_BACKUP_VERIFY_EFFECTIVE_503"
        if not guard["checked"](backup) or backup != active:
            raise RecoveryBlocked("BACKUP_AND_CLOSED_SITE_MISMATCH")
        # Even if disk looks closed, running Nginx may still use opened config.
        return "CLOSED_WITH_BACKUP_RELOAD_AND_VERIFY"
    if backup is None:
        raise RecoveryBlocked("OPEN_SITE_WITHOUT_APPROVED_BACKUP")
    if not guard["checked"](backup):
        raise RecoveryBlocked("BACKUP_NOT_CANONICAL")
    try:
        exact_closed = guard["permitted_open_to_closed"](active)
    except Exception:
        raise RecoveryBlocked("OPEN_SITE_NOT_EXACTLY_RESTORABLE") from None
    if exact_closed != backup:
        raise RecoveryBlocked("BACKUP_DOES_NOT_MATCH_OPEN_SITE")
    return "OPEN_SITE_RESTORE_APPROVED_GUARD"


def capture_evidence() -> tuple[str, bytes]:
    guard = pinned_guard()
    # Current reviewed vhost is root0600; retained legacy root0644 is also safe.
    # No group/other write, symlink or extra hard link is admitted.
    active = read_root_file(ACTIVE, (0o600, 0o644), MAX_SITE)
    backup: bytes | None
    try:
        BACKUP.lstat()
    except FileNotFoundError:
        backup = None
    else:
        backup = read_root_file(BACKUP, 0o600, MAX_SITE)
    return recovery_plan(guard, active, backup), active


def verify_live_503() -> bool:
    """Authoritative local Nginx HTTPS response; no cookies/bearers/sessions."""
    result = subprocess.run([
        "curl", "--noproxy", "*", "-sS", "--http1.1",
        "--connect-timeout", "3", "--max-time", "5",
        "--resolve", "dev-ai-task.cstlogistic.co.id:443:127.0.0.1",
        "-i", CLOSED_URL,
    ], capture_output=True, timeout=8, check=False)
    if result.returncode or len(result.stdout) > 8192:
        return False
    wire = result.stdout.replace(b"\r\n", b"\n")
    if b"\n\n" not in wire:
        return False
    header, body = wire.split(b"\n\n", 1)
    lines = header.split(b"\n")
    return (
        bool(lines) and lines[0].startswith(b"HTTP/1.1 503 ")
        and any(line.lower().strip() == b"cache-control: no-store"
                for line in lines[1:])
        and any(line.lower().startswith(b"content-type: application/json")
                for line in lines[1:])
        and body.strip() == b'{"error":"GPT02_LEDGER_READER_NOT_PROVISIONED"}'
    )


def run_existing_restore() -> bool:
    """Delegate to the pinned guard CLI, which serializes on the sealed backup."""
    result = subprocess.run([
        "/usr/bin/python3", str(GUARD), "--restore",
        "--active", str(ACTIVE), "--backup", str(BACKUP),
    ], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        timeout=60, check=False)
    return result.returncode == 0


def close_only() -> dict:
    plan, before = capture_evidence()
    should_restore = plan != "CLOSED_NO_BACKUP_VERIFY_EFFECTIVE_503"
    # The primary close-only guard leaves its sealed backup for audit. If it
    # already restored the exact closed file AND live HTTPS is 503/no-store,
    # the later independent fallback must NOT reload shared Nginx a second time.
    if plan == "CLOSED_WITH_BACKUP_RELOAD_AND_VERIFY" and verify_live_503():
        should_restore = False
    if should_restore and not run_existing_restore():
        raise RecoveryBlocked("EXISTING_RESTORE_GUARD_FAILED")
    after_plan, after = capture_evidence()
    if after_plan not in (
        "CLOSED_NO_BACKUP_VERIFY_EFFECTIVE_503",
        "CLOSED_WITH_BACKUP_RELOAD_AND_VERIFY",
    ):
        raise RecoveryBlocked("SITE_NOT_CLOSED_AFTER_RESTORE")
    if (plan == "CLOSED_NO_BACKUP_VERIFY_EFFECTIVE_503" and after != before):
        raise RecoveryBlocked("CLOSED_SITE_CHANGED_DURING_AUDIT")
    if not verify_live_503():
        raise RecoveryBlocked("EFFECTIVE_HTTPS_503_NOT_VERIFIED")
    return {
        "scope": "GPT02-1782-CST-DEV",
        "recovery": "EXACT_CLOSED_503_VERIFIED",
        "existing_guard_invoked": should_restore,
        "active_target": "sites-enabled",
        "nginx_http503_json_no_store": True,
        "source_approved_closed_sha256": hashlib.sha256(after).hexdigest(),
        "watcher_timer_resumed": False,
        "reader_sessions_verified": False,
        "owner_http404_e2e_verified": False,
        "owner_authorization_granted": False,
        "action": "KEEP_GATE_CLOSED",
    }



def generation_evidence(gid):
    guard = pinned_guard()
    module = guard["attempt_context"]()
    context = module.resolve_fenced_bound(gid)
    guard["verify_generation_sources"](context)
    origin = Path(__file__).absolute()
    live = origin == Path("/usr/local/sbin/gpt02_1782_close_only_fallback.py")
    own = guard["_boot_exports"]["_source_bytes"](origin, 24576, live=live)
    if hashlib.sha256(own).hexdigest() != context.document["sourceHashes"]["fallback"]:
        raise RecoveryBlocked("GENERATION_FALLBACK_SOURCE_DRIFT")
    current = module.read_root_file(ACTIVE, limit=MAX_SITE).data
    if current not in (context.snapshot_bytes, module.expected_opened(context)):
        raise RecoveryBlocked("GENERATION_ACTIVE_BYTES_MISMATCH")
    return guard, module, context, current


def close_generation(gid):
    """Bound instance never selects the current pointer's other generation."""
    guard, module, context, current = generation_evidence(gid)
    unresolved = context.coordination != "MATCH"
    should_restore = True
    if current == context.snapshot_bytes:
        try:
            guard["verify_public_gate_closed"]()
            should_restore = False
        except Exception:
            pass
    # Recheck permanent fence/terminal/pointers before any maintenance branch.
    _, _, fresh, same = generation_evidence(gid)
    if fresh.context_sha256 != context.context_sha256 or same != current:
        raise RecoveryBlocked("GENERATION_CHANGED_BEFORE_FALLBACK")
    unresolved |= fresh.coordination != "MATCH"
    if should_restore:
        result = subprocess.run([
            "/usr/bin/python3", str(GUARD), "--restore", "--generation", gid,
            "--context-sha", context.context_sha256,
        ], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=60, check=False)
        if result.returncode not in (0, 3):
            raise RecoveryBlocked("GENERATION_PRIMARY_CLOSE_FAILED")
        unresolved |= result.returncode == 3
    guard, _, after_context, after = generation_evidence(gid)
    if (after_context.context_sha256 != context.context_sha256 or
            after != context.snapshot_bytes):
        raise RecoveryBlocked("GENERATION_CLOSE_READBACK_MISMATCH")
    guard["verify_public_gate_closed"]()
    _, _, last, _ = generation_evidence(gid)
    unresolved |= after_context.coordination != "MATCH" or last.coordination != "MATCH"
    return {
        "scope": "GPT02-1782-CST-DEV", "generationId": gid,
        "contextSha256": context.context_sha256,
        "recovery": "CLOSED_POINTER_UNRESOLVED" if unresolved else "GENERATION_CLOSED_503_VERIFIED",
        "coordination": "UNRESOLVED" if unresolved else "MATCH",
        "existing_guard_invoked": should_restore,
        "nginx_http503_json_no_store": True,
        "readerE2eVerified": False, "jobCheckpointChanged": False,
        "owner_authorization_granted": False, "watcher_timer_resumed": False,
        "action": "KEEP_GATE_CLOSED",
    }


def _require_legacy_idle():
    # A legacy instance must never maintain a current generation's gate.
    if pinned_guard()["attempt_context"]().resolve_active(purpose="inspect") is not None:
        raise RecoveryBlocked("GENERATION_BOUND_CLOSE_REQUIRED")


def main() -> int:
    if os.geteuid() != 0 or os.getegid() != 0:
        print('{"recovery":"BLOCKED","reason":"ROOT_REQUIRED"}')
        return 2
    args = sys.argv[1:]
    generation = None
    if len(args) == 3 and args[1] == "--generation":
        generation = args[2]
        args = args[:1]
    if args not in (["--check"], ["--close-only"]):
        print('{"recovery":"BLOCKED","reason":"MODE_NOT_APPROVED"}')
        return 2
    if args == ["--close-only"] and (
        os.environ.get("INVOCATION_ID", "") == "" or
        os.environ.get("GPT02_CLOSE_ONLY_RECOVERY_ENABLED") != "true"
    ):
        print('{"recovery":"BLOCKED","reason":"SYSTEMD_APPROVAL_REQUIRED"}')
        return 2
    try:
        if generation is not None:
            if args == ["--check"]:
                _, _, context, current = generation_evidence(generation)
                print(json.dumps({"recovery": "GENERATION_SOURCE_CHECK_ONLY",
                    "generationId": context.generation_id,
                    "contextSha256": context.context_sha256,
                    "coordination": context.coordination,
                    "closed_bytes_match": current == context.snapshot_bytes,
                    "restoration_executed": False, "ready_to_open": False}, sort_keys=True))
                return 2
            result = close_generation(generation)
            print(json.dumps(result, sort_keys=True, separators=(",", ":")))
            return 3 if result["coordination"] != "MATCH" else 0
        _require_legacy_idle()
        if args == ["--check"]:
            plan, _ = capture_evidence()
            print(json.dumps({
                "recovery": "SOURCE_CHECK_ONLY", "plan": plan,
                "live_503_verified_by_this_check": False,
                "restoration_executed": False,
                "watcher_timer_resumed": False,
                "ready_to_open": False,
            }, sort_keys=True, separators=(",", ":")))
            return 2
        print(json.dumps(close_only(), sort_keys=True, separators=(",", ":")))
        return 0
    except Exception as exc:
        reason = str(exc) if isinstance(exc, RecoveryBlocked) else "UNEXPECTED_ERROR"
        print(json.dumps({
            "recovery": "BLOCKED", "reason": reason[:90],
            "watcher_timer_resumed": False, "ready_to_open": False,
        }, sort_keys=True, separators=(",", ":")))
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
