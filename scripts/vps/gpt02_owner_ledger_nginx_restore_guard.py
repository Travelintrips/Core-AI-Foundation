#!/usr/bin/env python3
"""Restore the GPT02-1782 DEV Nginx GET gate after a bounded owner-ledger test.

This tool NEVER opens the gate, accesses credentials, or changes PostgreSQL.
Use --arm to register an independent systemd transient rollback timer BEFORE any test.
Only an exact gate-to-comment change and the four previously verified
unrelated upstream cutovers are accepted; unknown changes fail closed.
"""
from __future__ import annotations

import argparse
import fcntl
import hashlib
import json
import os
from pathlib import Path
import stat
import subprocess
import sys
import tempfile
import time

# The installed systemd ExecStartPre filename uses hyphens, not the module
# underscores used by the GitHub source tree. Load the PINNED bytes from that
# exact existing root-owned file in production; do NOT deploy a second copy.
LIVE_RESTORE = Path("/usr/local/sbin/gpt02_owner_ledger_nginx_restore_guard.py")
LIVE_BOOT = Path("/usr/local/sbin/gpt02-1782-failclosed-boot-precheck.py")
BOOT_SOURCE_SHA256 = "e448d371230bfebb6c8b713f7d09ab0e83c1682ff18806068666951742ddd76b"
MAX_BOOT_SOURCE = 24576  # Bounded read; exact source SHA remains mandatory.


def boot_source_path(restore_script: Path) -> tuple[Path, bool]:
    """Resolve exact installed hyphen filename vs source-tree sibling."""
    if restore_script.is_symlink():
        raise RuntimeError("RESTORE_SCRIPT_SYMLINK")
    resolved = restore_script.absolute()
    if resolved.name != "gpt02_owner_ledger_nginx_restore_guard.py":
        raise RuntimeError("RESTORE_SCRIPT_UNEXPECTED_PATH")
    if resolved == LIVE_RESTORE:
        return LIVE_BOOT, True
    return resolved.with_name("gpt02_1782_failclosed_boot_precheck.py"), False


def load_pinned_boot_canonical(source_path: Path, live: bool, *, exports: bool = False):
    """Verify file metadata and SHA BEFORE compiling the read bytes.

    Compiling the same byte buffer avoids hash-then-import filesystem races.
    The module's main block never runs; no service or Nginx is invoked.
    """
    fd = None
    try:
        fd = os.open(source_path, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK)
        before = os.fstat(fd)
        if (not stat.S_ISREG(before.st_mode) or before.st_nlink != 1 or
            not 0 < before.st_size <= MAX_BOOT_SOURCE):
            raise RuntimeError("BOOT_MODULE_FILE_INVALID")
        if live and (before.st_uid != 0 or before.st_gid != 0 or
                     stat.S_IMODE(before.st_mode) != 0o700):
            raise RuntimeError("BOOT_MODULE_ROOT0700_REQUIRED")
        source_bytes = os.read(fd, MAX_BOOT_SOURCE + 1)
        after = os.fstat(fd)
        fields = ("st_dev", "st_ino", "st_mode", "st_uid", "st_gid", "st_nlink", "st_size", "st_mtime_ns", "st_ctime_ns")
        if len(source_bytes) != before.st_size or any(
            getattr(before, field) != getattr(after, field) for field in fields
        ):
            raise RuntimeError("BOOT_MODULE_CHANGED_DURING_READ")
        if hashlib.sha256(source_bytes).hexdigest() != BOOT_SOURCE_SHA256:
            raise RuntimeError("BOOT_MODULE_SHA_NOT_APPROVED")
        scope = {"__name__": "gpt02_verified_boot_from_pinned_bytes",
                 "__file__": str(source_path)}
        exec(compile(source_bytes, str(source_path), "exec"), scope)
        value = scope.get("canonical_closed")
        if not callable(value):
            raise RuntimeError("BOOT_MODULE_CONTRACT_UNAVAILABLE")
        if exports:
            if not all(callable(scope.get(name)) for name in ("load_attempt_context", "verify_context_sources")):
                raise RuntimeError("BOOT_GENERATION_CONTRACT_UNAVAILABLE")
            return scope
        return value
    except (OSError, ValueError) as exc:
        raise RuntimeError("BOOT_MODULE_UNAVAILABLE") from None
    finally:
        if fd is not None:
            os.close(fd)


_BOOT_SOURCE, _LIVE_RUNTIME = boot_source_path(Path(__file__))
_boot_exports = load_pinned_boot_canonical(_BOOT_SOURCE, _LIVE_RUNTIME, exports=True)
canonical_closed = _boot_exports["canonical_closed"]
attempt_context = _boot_exports["load_attempt_context"]

# The VPS has DIFFERENT regular files in sites-available and sites-enabled.
# The active boot-guarded route is sites-enabled; default to that EXACT path.
NGINX = Path("/etc/nginx/sites-enabled/dev-ai-task.cstlogistic.co.id")
HISTORICAL_BACKUP = Path("/etc/nginx/dev-ai-task.gpt02-1782-guard-backup.conf")
BACKUP = Path("/etc/nginx/dev-ai-task.gpt02-1782-window-backup.conf")
B00104_INCLUDE = b"    include /etc/nginx/snippets/ai-task-dev-batch001-recovery.conf;\n"
GATE = b"""return 503 '{"error":"GPT02_LEDGER_READER_NOT_PROVISIONED"}';"""
LOCATION = b"location ^~ /api/gpt02-owner-ledger/ {"
PROXY = b"proxy_pass http://127.0.0.1:18082;"
# Only this exact replacement is allowed when restoring.
COMMENT = b"# GPT02-1782 bounded Owner GET test: automatic rollback armed"
PUBLIC_GATE_URL = "https://dev-ai-task.cstlogistic.co.id/api/gpt02-owner-ledger/decision/00000000-0000-4000-8000-000000000000"

# The observed systemd 255 default AccuracySec=1min makes a timer due at 90s
# unsuitable as a <=90-second closeout bound. Start MUCH earlier. Model only:
# 30s due + 1s Accuracy + 20s nginx -t + 3s PID1 job probe + 20s reload
# + 7s total HTTPS verify + 6s operational margin = 87s.
# Scheduling latency remains unbounded under host failure; this source change
# is NOT itself an E2E or hard real-time proof.
PRIMARY_RESTORE_DELAY_SECONDS = 30
PRIMARY_TIMER_ACCURACY = "1s"
PRIMARY_TIMER_RANDOMIZED_DELAY = "0"



class GuardError(RuntimeError):
    pass


def digest(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def checked(data: bytes) -> bool:
    # Reuse the full-vhost allowlist verifier from the sibling boot guard.
    return canonical_closed(data)

def permitted_open_to_closed(data: bytes) -> bytes:
    """Return closed bytes only for the exact allowed gate-to-comment opening."""
    if data.count(GATE) != 0 or data.count(COMMENT) != 1:
        raise GuardError("UNEXPECTED_NGINX_CHANGE_REFUSED")
    closed = data.replace(COMMENT, GATE, 1)
    if not checked(closed):
        raise GuardError("UNEXPECTED_NGINX_CHANGE_REFUSED")
    return closed


def permitted_closed_to_open(data: bytes, window_backup: bytes) -> bytes:
    """Pure bytes helper for an already authorized, timer-bounded operator.

    This function performs NO opening or timer/API operation and supplies no
    authorization. Opening must use the exact fresh window snapshot, preserving
    every unrelated route/include. The same bytes are restorable by boot, primary
    and fallback. Live operator must independently verify timers before use.
    """
    if not checked(data) or data != window_backup:
        raise GuardError("WINDOW_BASELINE_MISMATCH")
    opened = data.replace(GATE, COMMENT, 1)
    if permitted_open_to_closed(opened) != window_backup:
        raise GuardError("WINDOW_OPEN_NOT_EXACTLY_REVERSIBLE")
    return opened


def atomic_root_write(path: Path, data: bytes, mode: int) -> None:
    fd, temp = tempfile.mkstemp(prefix=".gpt02-gate-", dir=str(path.parent))
    try:
        os.fchmod(fd, mode)
        os.write(fd, data)
        os.fsync(fd)
        os.close(fd)
        fd = -1
        os.replace(temp, path)
        parent = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(parent)
        finally:
            os.close(parent)
    finally:
        if fd >= 0:
            os.close(fd)
        if os.path.exists(temp):
            os.unlink(temp)


def prepare(active: Path, backup: Path) -> str:
    if backup.absolute() == HISTORICAL_BACKUP:
        raise GuardError("HISTORICAL_BACKUP_IMMUTABLE")
    if backup.exists() or backup.is_symlink():
        raise GuardError("BACKUP_EXISTS")
    if active.is_symlink() or not active.is_file():
        raise GuardError("ACTIVE_NOT_REGULAR")
    data = active.read_bytes()
    if not checked(data):
        raise GuardError("BASELINE_GATE_INVALID")
    if len(data) > 200_000:
        raise GuardError("ACTIVE_TOO_LARGE")
    # O_EXCL prevents silently replacing an operator's older guard backup.
    fd = os.open(backup, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    try:
        os.fchmod(fd, 0o600)
        os.write(fd, data)
        os.fsync(fd)
    finally:
        os.close(fd)
    parent = os.open(backup.parent, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(parent)
    finally:
        os.close(parent)
    return digest(data)


RECOVERY_JOB_PROBE_TIMEOUT_S = 3


def verify_nginx_job_idle() -> None:
    """Observe PID1's current Nginx job; never cancel or start one."""
    probe = subprocess.run(
        ["systemctl", "show", "nginx.service", "--property=Job"],
        stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
        timeout=RECOVERY_JOB_PROBE_TIMEOUT_S, check=False,
    )
    if probe.returncode != 0 or probe.stdout.strip() != b"Job=":
        raise GuardError("NGINX_JOB_PENDING_OR_UNVERIFIED")


def run_maintenance(test_cmd: list[str], reload_cmd: list[str],
                    *, lock_fd: int | None = None) -> None:
    # Retain the existing backup lock in immediate maintenance children.
    # PID1 jobs do NOT inherit this fd; a separate readback detects a
    # visible pending job, but cannot guarantee atomicity against outsiders.
    inherited = {"pass_fds": (lock_fd,)} if lock_fd is not None else {}
    for index, argv in enumerate((test_cmd, reload_cmd)):
        if index == 1 and lock_fd is not None:
            verify_nginx_job_idle()
        proc = subprocess.run(argv, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                              timeout=20, check=False, **inherited)
        if proc.returncode != 0:
            raise GuardError("NGINX_TEST_OR_RELOAD_FAILED")


PUBLIC_VERIFY_BUDGET_S = 7.0
PUBLIC_VERIFY_ATTEMPT_S = 2.0
PUBLIC_VERIFY_MAX_ATTEMPTS = 3
PUBLIC_VERIFY_BACKOFF_S = (0.5, 1.0)


def _public_gate_response_closed(response: subprocess.CompletedProcess) -> bool:
    """Keep the existing exact public response predicate for every attempt."""
    if response.returncode != 0 or len(response.stdout) > 8192:
        return False
    raw = response.stdout.replace(b"\r\n", b"\n")
    if b"\n\n" not in raw:
        return False
    headers, body = raw.split(b"\n\n", 1)
    lines = headers.split(b"\n")
    return bool(
        lines and lines[0].startswith(b"HTTP/1.1 503 ") and
        any(x.lower().strip() == b"cache-control: no-store" for x in lines[1:]) and
        b"content-type: application/json" in headers.lower() and
        body.strip() == b'{"error":"GPT02_LEDGER_READER_NOT_PROVISIONED"}'
    )


def verify_public_gate_closed() -> None:
    """Read-only local HTTPS confirmation within one seven-second phase.

    Reload completion can precede Nginx worker convergence. At most three fresh
    curl processes share ONE monotonic deadline, including increasing backoff.
    No reload, write or rearm is retried. A late valid response is not success.
    Every attempt retains the exact 503/JSON/no-store/body predicate and sends
    no credentials. Disable curl config so it cannot add hidden request options.
    """
    deadline = time.monotonic() + PUBLIC_VERIFY_BUDGET_S
    for attempt in range(PUBLIC_VERIFY_MAX_ATTEMPTS):
        remaining = deadline - time.monotonic()
        # Floor to milliseconds: curl never receives a zero/unlimited timeout
        # or a value rounded above this attempt's remaining phase budget.
        timeout_ms = int(min(PUBLIC_VERIFY_ATTEMPT_S, remaining) * 1000)
        if timeout_ms < 1:
            break
        timeout_s = timeout_ms / 1000
        curl_timeout = f"{timeout_s:.3f}"
        args = [
            "curl", "--disable", "--noproxy", "*", "-sS", "--http1.1",
            "--connect-timeout", curl_timeout, "--max-time", curl_timeout,
            "--resolve", "dev-ai-task.cstlogistic.co.id:443:127.0.0.1",
            "-i", PUBLIC_GATE_URL,
        ]
        response = None
        try:
            response = subprocess.run(
                args, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                timeout=timeout_s, check=False,
            )
        except (OSError, subprocess.TimeoutExpired):
            # Timeout partial stdout and previous-attempt output are untrusted.
            pass
        if time.monotonic() >= deadline:
            break
        if response is not None and _public_gate_response_closed(response):
            if time.monotonic() < deadline:
                return
            break
        if attempt + 1 == PUBLIC_VERIFY_MAX_ATTEMPTS:
            break
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            break
        time.sleep(min(PUBLIC_VERIFY_BACKOFF_S[attempt], remaining))
    raise GuardError("PUBLIC_GATE_NOT_VERIFIED_503")

def restore(active: Path, backup: Path, test_cmd: list[str],
            reload_cmd: list[str], *, lock_fd: int | None = None) -> str:
    if backup.absolute() == HISTORICAL_BACKUP:
        raise GuardError("HISTORICAL_BACKUP_NOT_WINDOW_BASELINE")
    if active.is_symlink() or backup.is_symlink():
        raise GuardError("SYMLINK_REFUSED")
    if not active.is_file() or not backup.is_file():
        raise GuardError("MISSING_GUARD_FILES")
    old = backup.stat()
    if (not stat.S_ISREG(old.st_mode) or old.st_uid != 0 or
        old.st_gid != 0 or stat.S_IMODE(old.st_mode) != 0o600 or
        old.st_nlink != 1 or not 0 < old.st_size <= 200_000):
        raise GuardError("INVALID_BACKUP")
    original = backup.read_bytes()
    current = active.read_bytes()
    if not checked(original):
        raise GuardError("UNTRUSTED_BACKUP_GATE")
    if checked(current):
        if (B00104_INCLUDE in current or B00104_INCLUDE in original) and current != original:
            raise GuardError("WINDOW_BASELINE_MISMATCH")
        # File may already be closed while the running Nginx worker still serves
        # the old open configuration (e.g. earlier reload failed). Reconcile.
        run_maintenance(test_cmd, reload_cmd, lock_fd=lock_fd)
        if active.read_bytes() != current:
            raise GuardError("RESTORE_READBACK_MISMATCH")
        verify_public_gate_closed()
        return "ALREADY_CLOSED_RELOADED_VERIFIED"
    closed = permitted_open_to_closed(current)
    if (B00104_INCLUDE in closed or B00104_INCLUDE in original) and closed != original:
        raise GuardError("WINDOW_BASELINE_MISMATCH")
    # Conservative re-read before replace. A separately coordinated short
    # Nginx deployment freeze is still required; not an atomic filesystem CAS.
    if active.read_bytes() != current:
        raise GuardError("ACTIVE_CHANGED_BEFORE_RESTORE")
    mode = stat.S_IMODE(active.stat().st_mode)
    atomic_root_write(active, closed, mode)
    run_maintenance(test_cmd, reload_cmd, lock_fd=lock_fd)
    if active.read_bytes() != closed:
        raise GuardError("RESTORE_READBACK_MISMATCH")
    verify_public_gate_closed()
    return "RESTORED_GATE_CLOSED_VERIFIED"

def _backup_lock_identity(fd: int, backup: Path, *, expected_uid: int = 0,
                          expected_gid: int = 0) -> tuple[int, int]:
    """Validate the existing sealed backup inode without writing to it."""
    current = os.fstat(fd)
    named = backup.lstat()
    for meta in (current, named):
        if (not stat.S_ISREG(meta.st_mode) or meta.st_uid != expected_uid or
                meta.st_gid != expected_gid or meta.st_nlink != 1 or
                stat.S_IMODE(meta.st_mode) != 0o600 or
                not 0 < meta.st_size <= 200_000):
            raise GuardError("UNTRUSTED_RECOVERY_LOCK_BACKUP")
    if (current.st_dev, current.st_ino) != (named.st_dev, named.st_ino):
        raise GuardError("RECOVERY_LOCK_INODE_CHANGED")
    return current.st_dev, current.st_ino


def _acquire_backup_lock(backup: Path, *, expected_uid: int = 0,
                         expected_gid: int = 0) -> int:
    """Use the existing backup as a nonblocking, close-only recovery mutex.

    No new file, no shared deployment lock, no lock acquisition from --arm.
    Production callers use the root-only defaults; synthetic tests can use
    their disposable fixture UID/GID. Contention is an explicit failure,
    not an assertion that either process already closed the gate.
    """
    fd = None
    try:
        fd = os.open(backup, os.O_RDONLY | os.O_NOFOLLOW |
                     os.O_CLOEXEC | os.O_NONBLOCK)
        before = _backup_lock_identity(fd, backup, expected_uid=expected_uid,
                                       expected_gid=expected_gid)
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise GuardError("RECOVERY_ALREADY_IN_PROGRESS") from None
        if _backup_lock_identity(fd, backup, expected_uid=expected_uid,
                                 expected_gid=expected_gid) != before:
            raise GuardError("RECOVERY_LOCK_INODE_CHANGED")
        result, fd = fd, None
        return result
    except OSError:
        raise GuardError("RECOVERY_LOCK_UNAVAILABLE") from None
    finally:
        if fd is not None:
            os.close(fd)


def restore_serialized(active: Path, backup: Path, test_cmd: list[str],
                       reload_cmd: list[str]) -> str:
    """Hold the same backup lock across the existing close-only restore.

    Both primary and fallback CLI recovery use this entry point. Do not
    change backup inode while a recovery is in progress. This serializes
    cooperative calls only; immediate children inherit the lock. PID1 jobs,
    external editors and boot are not fully covered. Busy is not success.
    """
    fd = _acquire_backup_lock(backup)
    try:
        before = _backup_lock_identity(fd, backup)
        outcome = restore(active, backup, test_cmd, reload_cmd, lock_fd=fd)
        if _backup_lock_identity(fd, backup) != before:
            raise GuardError("RECOVERY_LOCK_INODE_CHANGED")
        return outcome
    finally:
        os.close(fd)


def trusted_script(executable: Path) -> bool:
    if not executable.is_absolute() or executable.is_symlink() or not executable.is_file():
        return False
    identity = executable.stat()
    return identity.st_uid == 0 and not (stat.S_IMODE(identity.st_mode) & 0o022)


def verify_armed_timer_properties(unit: str) -> None:
    """Read actual PID1 timer properties, not just an `is-active` boolean.

    In systemd 255, an unpinned timer inherits AccuracySec=1min. Reject that
    (and randomized delay) before the operator may change the Nginx gate.
    """
    timer = unit + ".timer"
    command = [
        "systemctl", "show", timer,
        "--property=ActiveState", "--property=AccuracyUSec",
        "--property=RandomizedDelayUSec", "--property=Unit", "--no-pager",
    ]
    state = subprocess.run(command, stdout=subprocess.PIPE,
                           stderr=subprocess.DEVNULL, timeout=10,
                           check=False)
    if state.returncode != 0 or len(state.stdout) > 4096:
        raise GuardError("WATCHDOG_PROPERTIES_UNVERIFIED")
    try:
        fields = {}
        for item in state.stdout.decode("ascii", errors="strict").splitlines():
            if "=" not in item:
                raise ValueError()
            key, value = item.split("=", 1)
            if key in fields:
                raise ValueError()
            fields[key] = value
    except (UnicodeError, ValueError):
        raise GuardError("WATCHDOG_PROPERTIES_UNVERIFIED") from None
    expected = {
        "ActiveState": "active",
        "AccuracyUSec": PRIMARY_TIMER_ACCURACY,
        "RandomizedDelayUSec": PRIMARY_TIMER_RANDOMIZED_DELAY,
        "Unit": unit + ".service",
    }
    if fields != expected:
        raise GuardError("WATCHDOG_PROPERTIES_UNVERIFIED")


def arm(active: Path, backup: Path, delay_seconds: int, executable: Path) -> str:
    """Arm an EARLY precisely scheduled independent close-only timer.

    Not a real-time guarantee: even with a 30s due time, a failed host or
    delayed Nginx reload can violate 90s. No GET opening is performed here.
    """
    if delay_seconds != PRIMARY_RESTORE_DELAY_SECONDS:
        raise GuardError("WATCHDOG_DURATION_INVALID")
    if not trusted_script(executable):
        raise GuardError("UNTRUSTED_GUARD_PATH")
    fingerprint = prepare(active, backup)
    unit = "gpt02-1782-owner-ledger-restore"
    args = [
        "systemd-run", "--unit=" + unit, "--on-active=" +
        str(delay_seconds) + "s",
        "--timer-property=AccuracySec=" + PRIMARY_TIMER_ACCURACY,
        "--timer-property=RandomizedDelaySec=" + PRIMARY_TIMER_RANDOMIZED_DELAY,
        "--collect", "/usr/bin/python3", str(executable), "--restore",
        "--active", str(active), "--backup", str(backup),
    ]
    scheduled = subprocess.run(args, stdout=subprocess.DEVNULL,
                               stderr=subprocess.DEVNULL, timeout=15,
                               check=False)
    if scheduled.returncode != 0:
        raise GuardError("WATCHDOG_SCHEDULE_FAILED")
    verify_armed_timer_properties(unit)
    return "WATCHDOG_ARMED_EARLY_WITH_VERIFIED_ACCURACY sha256=" + fingerprint



# Generation modes use only the immutable context's snapshot. The old backup
# remains a historical once fence; it is never removed, rotated or overridden.
MAX_PRIMARY_SOURCE = 49152


def generation_unit(gid: str) -> str:
    return "gpt02-1782-owner-ledger-restore-" + attempt_context().generation_id(gid)


def verify_generation_sources(context) -> None:
    _boot_exports["verify_context_sources"](context)
    source = _boot_exports["_source_bytes"](Path(__file__).absolute(), MAX_PRIMARY_SOURCE,
                                           live=_LIVE_RUNTIME)
    if context.document["sourceHashes"]["primary"] != digest(source):
        raise GuardError("GENERATION_PRIMARY_SOURCE_DRIFT")


def _generation_bound(module, gid, sha):
    context = module.resolve_bound(gid, sha, purpose="close")
    verify_generation_sources(context)
    if not checked(context.snapshot_bytes):
        raise GuardError("GENERATION_BASELINE_NOT_CANONICAL")
    return context


def _generation_active(module, gid, sha):
    context = module.resolve_active(purpose="open")
    if (context is None or context.generation_id != gid or
            context.context_sha256 != sha or context.coordination != "MATCH"):
        raise GuardError("GENERATION_NOT_CURRENT")
    verify_generation_sources(context)
    if not checked(context.snapshot_bytes):
        raise GuardError("GENERATION_BASELINE_NOT_CANONICAL")
    return context


def _generation_arm_fence(module, context, unit):
    parent = module.open_directory(module.generation_path(context.generation_id), exact_mode=0o700)
    fd = None
    try:
        try:
            fd = os.open("primary-arm.json", os.O_WRONLY | os.O_CREAT | os.O_EXCL |
                         os.O_NOFOLLOW | os.O_CLOEXEC, 0o600, dir_fd=parent)
        except FileExistsError:
            raise GuardError("GENERATION_PRIMARY_ALREADY_ATTEMPTED") from None
        data = module.canonical_bytes({
            "schema": "gpt02-reader-attempt-primary-arm/v1", "scope": module.SCOPE,
            "generationId": context.generation_id, "contextSha256": context.context_sha256,
            "unit": unit, "delaySeconds": PRIMARY_RESTORE_DELAY_SECONDS,
            "readerE2eVerified": False,
        })
        os.fchmod(fd, 0o600)
        if os.write(fd, data) != len(data):
            raise GuardError("GENERATION_ARM_FENCE_INCOMPLETE")
        os.fsync(fd)
        os.fsync(parent)
    finally:
        if fd is not None:
            os.close(fd)
        os.close(parent)


def arm_generation(gid: str, context_sha: str) -> str:
    """At most one exact native timer request; uncertain arm stays consumed."""
    module = attempt_context()
    module.generation_id(gid)
    module.context_digest(context_sha)
    context = _generation_active(module, gid, context_sha)
    if Path(__file__).absolute() != LIVE_RESTORE or not trusted_script(LIVE_RESTORE):
        raise GuardError("GENERATION_NATIVE_GUARD_REQUIRED")
    if module.read_root_file(NGINX, limit=200000).data != context.snapshot_bytes:
        raise GuardError("GENERATION_CLOSED_BASELINE_MISMATCH")
    unit = generation_unit(gid)
    for suffix in (".service", ".timer"):
        status = subprocess.run(["systemctl", "show", unit + suffix,
                                 "--property=LoadState", "--value"],
                                stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                                timeout=3, check=False)
        if status.returncode != 0 or status.stdout.strip() != b"not-found":
            raise GuardError("GENERATION_UNIT_ALREADY_PRESENT")
    _generation_arm_fence(module, context, unit)
    _generation_active(module, gid, context_sha)
    if module.read_root_file(NGINX, limit=200000).data != context.snapshot_bytes:
        raise GuardError("GENERATION_BASELINE_CHANGED_BEFORE_ARM")
    args = ["systemd-run", "--unit=" + unit,
            "--on-active=" + str(PRIMARY_RESTORE_DELAY_SECONDS) + "s",
            "--timer-property=AccuracySec=" + PRIMARY_TIMER_ACCURACY,
            "--timer-property=RandomizedDelaySec=" + PRIMARY_TIMER_RANDOMIZED_DELAY,
            "--property=Type=oneshot", "--property=TimeoutStartSec=60s",
            "--property=TimeoutStopSec=5s", "--property=UMask=0077",
            "--property=NoNewPrivileges=yes", "--property=PrivateTmp=yes",
            "--property=PrivateDevices=yes", "--property=ProtectSystem=strict",
            "--property=ReadWritePaths=/etc/nginx", "--property=ProtectHome=yes",
            "--property=ProtectKernelTunables=yes", "--property=ProtectKernelModules=yes",
            "--property=ProtectKernelLogs=yes", "--property=ProtectControlGroups=yes",
            "--property=ProtectClock=yes", "--property=ProtectHostname=yes",
            "--property=RestrictSUIDSGID=yes", "--property=RestrictNamespaces=yes",
            "--property=LockPersonality=yes", "--property=SystemCallArchitectures=native",
            "--property=RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6",
            "--property=MemoryMax=64M", "--property=TasksMax=12",
            "--property=LimitNOFILE=128", "--collect",
            "/usr/bin/python3", str(LIVE_RESTORE), "--restore",
            "--generation", gid, "--context-sha", context_sha]
    scheduled = subprocess.run(args, stdout=subprocess.DEVNULL,
                               stderr=subprocess.DEVNULL, timeout=15, check=False)
    if scheduled.returncode != 0:
        raise GuardError("GENERATION_WATCHDOG_SCHEDULE_FAILED")
    verify_armed_timer_properties(unit)
    return "GENERATION_WATCHDOG_ARMED_SOURCE_VERIFIED"


def restore_generation(gid: str, context_sha: str) -> str:
    """Close only this generation, even after proof/lease expiry.

    A valid newer pointer or a retired bound context rejects before maintenance.
    Damaged coordination can only yield CLOSED_POINTER_UNRESOLVED, never PASS.
    """
    module = attempt_context()
    context = _generation_bound(module, gid, context_sha)
    fd = _acquire_backup_lock(context.snapshot_path)
    try:
        before = _backup_lock_identity(fd, context.snapshot_path)
        context = _generation_bound(module, gid, context_sha)
        current = module.read_root_file(NGINX, limit=200000)
        closed, opened = context.snapshot_bytes, module.expected_opened(context)
        if current.data not in (closed, opened):
            raise GuardError("GENERATION_ACTIVE_BYTES_MISMATCH")
        unresolved = context.coordination != "MATCH"
        context = _generation_bound(module, gid, context_sha)
        unresolved |= context.coordination != "MATCH"
        if module.read_root_file(NGINX, limit=200000) != current:
            raise GuardError("GENERATION_ACTIVE_CHANGED_BEFORE_CLOSE")
        if current.data == opened:
            atomic_root_write(NGINX, closed, 0o600)
        # Recheck retirement/newer-pointer even for already closed bytes.
        context = _generation_bound(module, gid, context_sha)
        unresolved |= context.coordination != "MATCH"
        if module.read_root_file(NGINX, limit=200000).data != closed:
            raise GuardError("GENERATION_CLOSE_READBACK_MISMATCH")
        run_maintenance(["nginx", "-t"], ["systemctl", "reload", "nginx"], lock_fd=fd)
        if (module.read_root_file(NGINX, limit=200000).data != closed or
                _backup_lock_identity(fd, context.snapshot_path) != before):
            raise GuardError("GENERATION_CLOSE_READBACK_MISMATCH")
        verify_public_gate_closed()
        context = _generation_bound(module, gid, context_sha)
        unresolved |= context.coordination != "MATCH"
        return "CLOSED_POINTER_UNRESOLVED" if unresolved else "GENERATION_CLOSED_503_VERIFIED"
    finally:
        os.close(fd)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--prepare", action="store_true")
    parser.add_argument("--restore", action="store_true")
    parser.add_argument("--arm", action="store_true")
    parser.add_argument("--delay-seconds", type=int, default=PRIMARY_RESTORE_DELAY_SECONDS)
    parser.add_argument("--active", type=Path, default=NGINX)
    parser.add_argument("--backup", type=Path, default=BACKUP)
    parser.add_argument("--generation")
    parser.add_argument("--context-sha")
    args = parser.parse_args()
    if sum((args.prepare, args.restore, args.arm)) != 1:
        parser.error("Choose exactly one of --prepare, --restore or --arm")
    if os.geteuid() != 0:
        print("GPT02_GUARD=BLOCKED_ROOT_REQUIRED", file=sys.stderr)
        return 2
    try:
        bound = args.generation is not None or args.context_sha is not None
        if bound:
            if (not args.generation or not args.context_sha or args.prepare or
                    args.active != NGINX or args.backup != BACKUP or
                    args.delay_seconds != PRIMARY_RESTORE_DELAY_SECONDS):
                raise GuardError("GENERATION_ARGUMENTS_INVALID")
            outcome = (arm_generation(args.generation, args.context_sha) if args.arm
                       else restore_generation(args.generation, args.context_sha))
            print("GPT02_GUARD=" + outcome)
            return 3 if outcome == "CLOSED_POINTER_UNRESOLVED" else 0
        if _LIVE_RUNTIME:
            if args.prepare or args.arm:
                raise GuardError("GENERATION_REQUIRED_FOR_NEW_WINDOW")
            if attempt_context().resolve_active(purpose="inspect") is not None:
                raise GuardError("GENERATION_BOUND_CLOSE_REQUIRED")
        if args.arm:
            print("GPT02_GUARD=" + arm(args.active, args.backup, args.delay_seconds,
                                      Path(__file__).resolve()))
        elif args.prepare:
            print("GPT02_GUARD=BACKUP_READY sha256=" + prepare(args.active, args.backup))
        else:
            outcome = restore_serialized(args.active, args.backup, ["nginx", "-t"],
                                         ["systemctl", "reload", "nginx"])
            print("GPT02_GUARD=" + outcome)
        return 0
    except (GuardError, OSError, subprocess.SubprocessError, RuntimeError) as exc:
        code = str(exc) if isinstance(exc, GuardError) else "SYSTEM_OPERATION_FAILED"
        print("GPT02_GUARD=BLOCKED " + code, file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
