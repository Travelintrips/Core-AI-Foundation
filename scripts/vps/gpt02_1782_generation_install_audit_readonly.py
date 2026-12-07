#!/usr/bin/env python3
"""GPT02-1782 CST-DEV generation-core runtime source bundle pre-install audit.

READ-ONLY. Checks a small fixed allowlist of already reviewed generation
sources and close-only unit templates against SHA-256 pins. Never copies,
installs, enables or starts units, writes a registry, reads credentials,
changes Nginx, touches a DB, signs a receipt or grants reader authorization.

This covers the core generation safety family only. Other required
custodian/loader/source/predecessor attestations and actual Owner/lease
remain a separate, still-blocking gate.
"""
from __future__ import annotations

from dataclasses import dataclass
from hashlib import sha256
from pathlib import Path
import os
import stat

@dataclass(frozen=True)
class Component:
    key: str
    location: Path
    digest: str
    mode: int

COMPONENTS = (
    Component('context', Path('/usr/local/sbin/gpt02_1782_attempt_context.py'), '66fb302b4b4b22fba5d9dc19f6cfecd1e702b3c950834afbe3edd6a984f76287', 0o700),
    Component('boot', Path('/usr/local/sbin/gpt02-1782-failclosed-boot-precheck.py'), '3acc06aada7f139280ba7d80296e00699b4c004ecf9edf698fe84ca9fac18d90', 0o700),
    Component('primary', Path('/usr/local/sbin/gpt02_owner_ledger_nginx_restore_guard.py'), '67813c266d7aab9dfff3395cee3b645f8d9d1c0c4591199a2be34e07cd8281fe', 0o700),
    Component('readiness', Path('/usr/local/sbin/gpt02_owner_ledger_fresh_readiness_readonly.py'), 'c7dd31c804f6ba4cb0ec5fec3fd4c1b0d6e71cc8768e6d447294f442c2c92bd5', 0o700),
    Component('fallback', Path('/usr/local/sbin/gpt02_1782_close_only_fallback.py'), '9e091afa110e8b6e543a0e6985ccc2ba62df08cc39c1b07c2973b2f302bc3d4a', 0o700),
    Component('negative', Path('/usr/local/sbin/gpt02_1782_negative_window_v10_readonly.py'), '38d495475f223c059fb1b22d6e6aaa0ad79c84375ac63b80c38c5901b7152d23', 0o700),
    Component('budget', Path('/usr/local/sbin/gpt02_1782_primary_timer_budget_readonly.py'), '4daed19973f9d1f4274b210f40ce873ac93ad25eda286e86b9341650b808cacc', 0o700),
    Component('nativeObservation', Path('/usr/local/sbin/gpt02_1782_native_custodian_observation_readonly.py'), '8b3bba88070d98d887020c16660173d0f8d091278d8f56ec6ae65d5c024e95ba', 0o700),
    Component('fallbackService', Path('/etc/systemd/system/gpt02-1782-close-only-fallback@.service'), '78e68a95670ce217784e13c7df313c091ea2ab4c9ab5a3aca76aed0847064e3c', 0o644),
    Component('fallbackTimer', Path('/etc/systemd/system/gpt02-1782-close-only-fallback@.timer'), '967566591e700d7c2751d4876955d61c8e26ffc656dfef37c9baf1c13e656e8c', 0o644),
)
MAX_FILE = 200000

# These authoritative context keys are mandatory for generation-bound closing.
# Only ten are covered by the current core audit; unknown dependency paths
# must NEVER be guessed or silently reported as verified.
from gpt02_1782_attempt_context import SOURCE_HASH_KEYS, PREDECESSOR_HASH_KEYS

def uncovered_dependency_keys() -> tuple[str, ...]:
    covered = {component.key for component in COMPONENTS}
    return tuple(sorted(SOURCE_HASH_KEYS - covered))

def unverified_predecessor_keys() -> tuple[str, ...]:
    # A hash declaration is not proof that the historical installed file
    # matches it. These immutable backup/snippet dependencies are separate.
    return tuple(sorted(PREDECESSOR_HASH_KEYS))

@dataclass(frozen=True)
class InstalledFamilyAudit:
    status: str
    matched: tuple[str, ...]
    missing: tuple[str, ...]
    mismatched: tuple[str, ...]
    uncovered_dependencies: tuple[str, ...] = ()
    unverified_predecessors: tuple[str, ...] = ()
    full_issuer_custody_verified: bool = False
    all_generation_dependencies_verified: bool = False
    real_owner_authorized: bool = False
    reserve_permitted: bool = False
    reader_opening_permitted: bool = False
    reader_e2e_verified: bool = False
    job_checkpoint_changed: bool = False

def _check_one(item: Component) -> str:
    # Recheck exact root file metadata before and after bounded reading,
    # and also re-stat pathname. Never follow symlinks or block on FIFOs.
    fd = None
    try:
        fd = os.open(item.location,
                     os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC)
        initial = os.fstat(fd)
        if (not stat.S_ISREG(initial.st_mode) or initial.st_uid != 0 or
                initial.st_gid != 0 or initial.st_nlink != 1 or
                stat.S_IMODE(initial.st_mode) != item.mode or
                not 0 < initial.st_size <= MAX_FILE):
            return "MISMATCHED"
        raw = bytearray()
        while len(raw) <= MAX_FILE:
            chunk = os.read(fd, min(MAX_FILE + 1 - len(raw), 8192))
            if not chunk: break
            raw.extend(chunk)
        after = os.fstat(fd)
        named = os.stat(item.location, follow_symlinks=False)
        identity = lambda st: (st.st_dev,st.st_ino,st.st_mode,st.st_uid,st.st_gid,
                               st.st_nlink,st.st_size,st.st_mtime_ns,st.st_ctime_ns)
        if (identity(initial) != identity(after) or
                identity(initial) != identity(named) or
                len(raw) != initial.st_size or
                sha256(raw).hexdigest() != item.digest):
            return "MISMATCHED"
        return "MATCHED"
    except FileNotFoundError:
        return "MISSING"
    except (OSError, ValueError, TypeError):
        return "MISMATCHED"
    finally:
        if fd is not None:
            os.close(fd)

def audit_installed_generation_family() -> InstalledFamilyAudit:
    if os.geteuid() != 0 or os.getegid() != 0:
        return InstalledFamilyAudit("ROOT_ONLY", (), (), ())
    matches, missing, mismatch = [], [], []
    for item in COMPONENTS:
        state = _check_one(item)
        if state == "MATCHED": matches.append(item.key)
        elif state == "MISSING": missing.append(item.key)
        else: mismatch.append(item.key)
    return InstalledFamilyAudit(
        "CORE_SOURCE_FAMILY_MATCHED_NOT_AUTHORITY" if not missing and not mismatch
        else "CORE_SOURCE_FAMILY_INCOMPLETE",
        tuple(matches), tuple(missing), tuple(mismatch),
        uncovered_dependency_keys(), unverified_predecessor_keys())

if __name__ == "__main__":
    # Use the separate reader CLI for inspect. This source has no
    # side-effecting operational entrypoint.
    raise SystemExit("READ_ONLY_SOURCE_NOT_A_CLI")
