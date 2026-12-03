#!/usr/bin/env python3
"""GPT02-1782 CST-DEV attempt coordinator: inspected stage only.

No mutation phase is enabled yet: official publication, issuer, immutable
generation coordination, independent timers and role cleanup are prerequisites.
The existing one-shot candidate must not be reused.
"""
from __future__ import annotations
import argparse
import json
import os
import sys
from pathlib import Path

# Import from the same pinned source tree, not from arbitrary sys.path.
sys.path.insert(0, str(Path(__file__).resolve().parent))
import gpt02_1782_attempt_context as context

ALLOWED = {"inspect"}
UNIMPLEMENTED = {"reserve", "run-once", "close", "retire-closed"}
SCOPE = "GPT02-1782-CST-DEV"


def command(argv: list[str]) -> tuple[int, dict]:
    parser = argparse.ArgumentParser(prog="gpt02_1782_reader_attempt", allow_abbrev=False)
    parser.add_argument("action", choices=sorted(ALLOWED | UNIMPLEMENTED))
    try:
        args = parser.parse_args(argv)
    except SystemExit:
        return 2, {"scope": SCOPE, "state": "INVALID_ARGUMENT", "executionPermitted": False}
    if args.action != "inspect":
        return 3, {"scope": SCOPE, "state": "PHASE_NOT_IMPLEMENTED",
                   "action": args.action, "executionPermitted": False,
                   "readerE2eVerified": False, "jobCheckpointChanged": False}
    try:
        status = context.inspect_registry()
        return 0 if status["state"] == "IDLE_CLOSED_UNVERIFIED" else 2, {
            **status, "executionPermitted": False,
            "nativeIssuerPermitted": False, "openPermitted": False}
    except (OSError, ValueError, context.ContextError):
        return 2, {"scope": SCOPE, "state": "INSPECTION_UNAVAILABLE",
                   "executionPermitted": False, "readerE2eVerified": False,
                   "jobCheckpointChanged": False}


def main() -> int:
    code, report = command(sys.argv[1:])
    print(json.dumps(report, sort_keys=True, separators=(",", ":")))
    return code


if __name__ == "__main__":
    raise SystemExit(main())
