#!/usr/bin/env python3
"""Read-only GPT02 DEV approval prerequisite: independent relock watchdog.

This does not authenticate users, grant roles, execute SQL, start systemd, sign
or dispatch. It refuses to authorize a one-use approval unless the *existing*
relock timer has a recent successful, non-skipped service execution and a
private encrypted auditor credential is mounted on the DEV host.
"""
from __future__ import annotations

import os
from pathlib import Path
import stat
import subprocess
import time

CREDENTIAL = Path("/etc/credstore.encrypted/gpt02-issue159-relock-catalog-dsn")
TIMER = "gpt02-issue159-relock-catalog-auditor.timer"
SERVICE = "gpt02-issue159-relock-catalog-auditor.service"
# Do NOT accept a maintenance-executor override as an independent watchdog.
# A recent systemd exit=0 is NOT sufficient proof of executable identity.
TIMER_FRAGMENT = "/etc/systemd/system/" + TIMER
SERVICE_FRAGMENT = "/etc/systemd/system/" + SERVICE
EXPECTED_EXEC_PREFIX = (
    "{ path=/usr/bin/node ; argv[]=/usr/bin/node --jitless "
    "--no-experimental-fetch "
    "/opt/ai-coding-standalone-dev/gpt02_issue159_relock_catalog_supervisor.mjs "
    "; ignore_errors=no ; "
)
ALLOWED_SUPERVISOR_DROPINS = frozenset({
    "/etc/systemd/system/" + SERVICE + ".d/10-node-jitless.conf",
    "/etc/systemd/system/" + SERVICE + ".d/20-task183-reuse.conf",
    "/etc/systemd/system/" + SERVICE + ".d/gpt02-1782-task183-only.conf",
})
MAX_CREDENTIAL_BYTES = 16384
MAX_SUCCESS_AGE_US = 20_000_000


def _show(unit, fields, runner):
    args = ["systemctl", "show", unit]
    for field in fields:
        args.extend(("-p", field))
    args.append("--no-pager")
    result = runner(args, capture_output=True, text=True, timeout=3)
    if result.returncode != 0 or type(result.stdout) is not str:
        return None
    properties = {}
    for line in result.stdout.splitlines():
        # ExecStart has additional '=' characters in its structured value.
        # Split exactly once, still rejecting unknown or duplicate properties.
        if "=" not in line or line.startswith("="):
            return None
        key, value = line.split("=", 1)
        if key not in fields or key in properties:
            return None
        properties[key] = value
    return properties if set(properties) == set(fields) else None


def _exact_supervisor_execution(timer: dict, service: dict) -> bool:
    """Pin effective systemd identity; never confuse maintenance with watchdog."""
    if (timer.get("FragmentPath") != TIMER_FRAGMENT or
            timer.get("DropInPaths") != "" or
            service.get("FragmentPath") != SERVICE_FRAGMENT):
        return False

    dropins = service.get("DropInPaths")
    if type(dropins) is not str:
        return False
    observed = dropins.split() if dropins else []
    if (len(observed) != len(set(observed)) or
            not set(observed).issubset(ALLOWED_SUPERVISOR_DROPINS) or
            "/etc/systemd/system/" + SERVICE + ".d/10-node-jitless.conf" not in observed):
        return False

    effective = service.get("ExecStart")
    if (type(effective) is not str or
            not effective.startswith(EXPECTED_EXEC_PREFIX) or
            not effective.endswith(" }") or
            effective.count("argv[]=") != 1):
        return False
    # Exactly the five standard systemd runtime metadata fields follow the
    # pinned argv. Another command, override or injected field is refused.
    tail = effective[len(EXPECTED_EXEC_PREFIX):-2]
    parts = tail.split(" ; ")
    if len(parts) != 5:
        return False
    prefixes = ("start_time=", "stop_time=", "pid=", "code=", "status=")
    if any(not part.startswith(prefix) or len(part) == len(prefix)
           for part, prefix in zip(parts, prefixes)):
        return False
    if not parts[2][len("pid="):].isdigit():
        return False
    return True


def independent_relock_supervisor_ready(
    *, credential=CREDENTIAL, runner=None, statter=None, clock_us=None
):
    """Fail closed on disabled/skipped/stale watchdog; never enable it here."""
    if runner is None:
        runner = subprocess.run
    if statter is None:
        statter = os.lstat
    if clock_us is None:
        clock_us = time.monotonic_ns() // 1000
    try:
        metadata = statter(credential)
        if (
            not stat.S_ISREG(metadata.st_mode)
            or metadata.st_uid != 0 or metadata.st_gid != 0
            or stat.S_IMODE(metadata.st_mode) != 0o600
            or metadata.st_nlink != 1
            or not 0 < metadata.st_size <= MAX_CREDENTIAL_BYTES
            or type(clock_us) is not int or clock_us <= 0
        ):
            return False

        timer = _show(
            TIMER, ("LoadState", "UnitFileState", "ActiveState",
                    "FragmentPath", "DropInPaths"), runner
        )
        if (timer is None or
                any(timer.get(key) != value for key, value in {
                    "LoadState": "loaded",
                    "UnitFileState": "enabled",
                    "ActiveState": "active",
                }.items())):
            return False

        service = _show(
            SERVICE, (
                "LoadState", "ConditionResult", "Result", "ExecMainStatus",
                "ActiveState", "ExecMainStartTimestampMonotonic",
                "ExecMainExitTimestampMonotonic", "ExecStart",
                "FragmentPath", "DropInPaths",
            ), runner
        )
        if not service or not _exact_supervisor_execution(timer, service):
            return False
        for key, value in {
            "LoadState": "loaded",
            "ConditionResult": "yes",
            "Result": "success",
            "ExecMainStatus": "0",
            "ActiveState": "inactive",
        }.items():
            if service.get(key) != value:
                return False
        start = int(service["ExecMainStartTimestampMonotonic"])
        end = int(service["ExecMainExitTimestampMonotonic"])
        return 0 < start <= end <= clock_us and (
            clock_us - end <= MAX_SUCCESS_AGE_US
        )
    except (OSError, ValueError, TypeError, subprocess.SubprocessError):
        return False
