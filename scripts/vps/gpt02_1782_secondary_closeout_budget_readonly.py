#!/usr/bin/env python3
"""Offline secondary close-only timer *source* budget (GPT02 CST-DEV).

The service/template is NOT installed or armed. A passing result is a
mathematical upper-bound from literal unit properties, not a host real-time
guarantee: PID1 scheduling, kernel pauses, Nginx or worker behaviour can
exceed it. Only independently verified live close and zero DB sessions may
close an E2E gate. Never call this as an authorizing runtime preflight.
"""
from __future__ import annotations

import configparser
from dataclasses import dataclass
from pathlib import Path

MAX_LEASE_S = 90
MAX_SOURCE_MODEL_S = 86
MIN_MODELED_MARGIN_S = 4
FIXED_SCRIPT = ("/usr/bin/python3 "
                "/usr/local/sbin/gpt02_1782_close_only_fallback.py "
                "--close-only --generation %i")
FIXED_TARGET = "gpt02-1782-close-only-fallback@%i.service"

ROOT = Path(__file__).resolve().parents[2]
TIMER = ROOT / "deploy/ai-coding-standalone-dev/gpt02-1782-close-only-fallback@.timer"
SERVICE = ROOT / "deploy/ai-coding-standalone-dev/gpt02-1782-close-only-fallback@.service"


@dataclass(frozen=True)
class SecondaryBudget:
    status: str
    theoretical_upper_seconds: int | None
    remaining_margin_seconds: int | None
    timer_installed_or_armed: bool = False
    host_scheduler_deadline_guaranteed: bool = False
    actual_nginx_503_and_zero_sessions_verified: bool = False
    reader_opening_permitted: bool = False
    e2e_verified: bool = False


def _parse(source: str, required: set[str]) -> configparser.ConfigParser:
    if type(source) is not str or not 0 < len(source) <= 8192:
        raise ValueError("UNIT_TEXT_INVALID")
    parser = configparser.ConfigParser(interpolation=None, strict=True)
    parser.optionxform = str
    parser.read_string(source)
    if set(parser.sections()) != required:
        raise ValueError("UNIT_SECTIONS_INVALID")
    return parser


def review_secondary_source(timer_source: str, service_source: str) -> SecondaryBudget:
    """Fail closed on drift; exact close-only instance and four timing fields."""
    blocked = SecondaryBudget("SOURCE_REJECTED", None, None)
    try:
        timer = _parse(timer_source, {"Unit", "Timer"})
        service = _parse(service_source, {"Unit", "Service"})
        t, s = timer["Timer"], service["Service"]
        if (set(t.keys()) != {
                "OnActiveSec", "AccuracySec", "RandomizedDelaySec", "Unit", "Persistent"} or
                t.get("Unit") != FIXED_TARGET or
                t.get("Persistent") != "false" or
                t.get("RandomizedDelaySec") != "0" or
                s.get("ExecStart") != FIXED_SCRIPT or
                s.get("Environment") != "GPT02_CLOSE_ONLY_RECOVERY_ENABLED=true" or
                s.get("Type") != "oneshot" or
                s.get("User") != "root" or
                s.get("Group") != "root" or
                s.get("ProtectSystem") != "strict" or
                s.get("ReadWritePaths") != "/etc/nginx" or
                s.get("NoNewPrivileges") != "yes" or
                s.get("RestrictNamespaces") != "yes" or
                s.get("TimeoutStopSec") is None or
                s.get("TimeoutStartSec") is None or
                any(key.startswith("Exec") and key != "ExecStart" for key in s.keys()) or
                "Wants" in service["Unit"] or "Requires" in service["Unit"]):
            return blocked
        def seconds(value: str, *, allow_zero: bool = False) -> int:
            if (type(value) is not str or
                    not value.endswith("s") or
                    not value[:-1].isascii() or
                    not value[:-1].isdecimal()):
                raise ValueError("DURATION_INVALID")
            v = int(value[:-1])
            if not 0 <= v <= MAX_LEASE_S or (not allow_zero and v == 0):
                raise ValueError("DURATION_OUT_OF_BOUNDS")
            return v
        start = seconds(t["OnActiveSec"])
        accuracy = seconds(t["AccuracySec"])
        duration = seconds(s["TimeoutStartSec"])
        stop = seconds(s["TimeoutStopSec"])
        if (start != 25 or accuracy != 1 or duration != 55 or stop != 5):
            return blocked
        total = start + accuracy + duration + stop
        if total > MAX_SOURCE_MODEL_S or MAX_LEASE_S - total < MIN_MODELED_MARGIN_S:
            return blocked
        return SecondaryBudget(
            status="SOURCE_MODEL_WITHIN_90S_NOT_A_LIVE_GUARANTEE",
            theoretical_upper_seconds=total,
            remaining_margin_seconds=MAX_LEASE_S - total,
        )
    except (ValueError, configparser.Error, KeyError, TypeError):
        return blocked


def current_source_review() -> SecondaryBudget:
    try:
        return review_secondary_source(
            TIMER.read_text(encoding="utf-8"),
            SERVICE.read_text(encoding="utf-8"),
        )
    except OSError:
        return SecondaryBudget("SOURCE_UNAVAILABLE", None, None)


if __name__ == "__main__":
    # Never start, install, or arm systemd, never open Nginx.
    raise SystemExit("SOURCE_ONLY_NO_RUNTIME_ENTRYPOINT")
