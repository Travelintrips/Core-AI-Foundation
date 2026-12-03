#!/usr/bin/env python3
"""GPT02-1782 CST-DEV attempt coordinator: read-only admission only.

Inspect and the fixed root-only preflight UUID are strictly read-only.
Reserve/run-once/close/retire-closed remain explicitly UNIMPLEMENTED.
Old consumed native candidate is never retried.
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
from gpt02_1782_public_source_preflight import (
    inspect_one_current_public_intent, PublicPreflightBlocked,
)
from gpt02_1782_generation_install_audit_readonly import (
    audit_installed_generation_family,
)

class _SilentArguments(ValueError):
    pass


class _SilentArgumentParser(argparse.ArgumentParser):
    # No caller-controlled arguments, URL, raw token, private path or
    # argparse usage text can be emitted to stderr or operation journals.
    def error(self, message):
        raise _SilentArguments("INVALID_ARGUMENT")

    def exit(self, status=0, message=None):
        raise _SilentArguments("INVALID_ARGUMENT")


ALLOWED = {"inspect", "preflight", "pre-reserve", "audit-bundle"}
UNIMPLEMENTED = {"reserve", "run-once", "close", "retire-closed"}
SCOPE = "GPT02-1782-CST-DEV"


def command(argv: list[str]) -> tuple[int, dict]:
    parser = _SilentArgumentParser(prog="gpt02_1782_reader_attempt", allow_abbrev=False)
    parser.add_argument("action", choices=sorted(ALLOWED | UNIMPLEMENTED))
    parser.add_argument("--intent", default=None)
    parser.add_argument("--claim", default=None)
    try:
        args = parser.parse_args(argv)
    except _SilentArguments:
        return 2, {"scope": SCOPE, "state": "INVALID_ARGUMENT", "executionPermitted": False}
    if ((args.action in ("preflight", "pre-reserve")) !=
            (args.intent is not None and args.claim is not None) or
            (args.action not in ("preflight", "pre-reserve") and
             (args.intent is not None or args.claim is not None)) or
            (args.intent is not None and
             (type(args.intent) is not str or
              context.UUID.fullmatch(args.intent) is None)) or
            (args.claim is not None and
             (type(args.claim) is not str or
              context.UUID.fullmatch(args.claim) is None))):
        return 2, {"scope": SCOPE, "state": "INVALID_ARGUMENT", "executionPermitted": False}
    if args.action in UNIMPLEMENTED:
        return 3, {"scope": SCOPE, "state": "PHASE_NOT_IMPLEMENTED",
                   "action": args.action, "executionPermitted": False,
                   "readerE2eVerified": False, "jobCheckpointChanged": False}
    if args.action == "audit-bundle":
        try:
            result = audit_installed_generation_family()
            return (0 if result.status == "CORE_SOURCE_FAMILY_MATCHED_NOT_AUTHORITY"
                    else 2), {
                "scope": SCOPE, "state": result.status,
                "matched": list(result.matched),
                "missing": list(result.missing),
                "mismatched": list(result.mismatched),
                "uncoveredDependencies": list(result.uncovered_dependencies),
                "unverifiedPredecessors": list(result.unverified_predecessors),
                "allGenerationDependenciesVerified": False,
                "realOwnerAuthorized": False,
                "executionPermitted": False, "reservePermitted": False,
                "readerE2eVerified": False, "jobCheckpointChanged": False,
            }
        except Exception:
            return 2, {
                "scope": SCOPE, "state": "SOURCE_FAMILY_AUDIT_UNAVAILABLE",
                "executionPermitted": False, "reservePermitted": False,
                "readerE2eVerified": False, "jobCheckpointChanged": False,
            }
    if args.action in ("preflight", "pre-reserve"):
        try:
            evidence = inspect_one_current_public_intent(
                args.intent, args.claim,
                phase="reservation" if args.action == "pre-reserve" else "opening",
            )
            return 0, {
                "scope": SCOPE, "state": evidence.state,
                "authenticatedNativeRow": evidence.authenticated_cst_dev_native_row,
                "currentSignedWorker": evidence.current_signed_worker,
                "currentSignedWorkerIssuer": evidence.current_signed_worker_and_issuer,
                "publisherLineageCurrent": evidence.publisher_lineage_current,
                "closedNginxVerified": evidence.closed_nginx_source_verified,
                "ownerFreshSessionVerified": False,
                "nativePrivateIssuerCustodyVerified": False,
                "readerRoleLeaseVerified": False,
                "independentCloseoutVerified": False,
                "executionPermitted": False, "reservePermitted": False,
                "readerE2eVerified": False, "jobCheckpointChanged": False,
            }
        except PublicPreflightBlocked:
            return 2, {
                "scope": SCOPE, "state": "READONLY_PREFLIGHT_BLOCKED",
                "executionPermitted": False, "reservePermitted": False,
                "readerE2eVerified": False, "jobCheckpointChanged": False,
            }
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
