#!/usr/bin/env python3
"""GPT02-1782 CST-DEV attempt coordinator: read-only admission only.

Inspect and the fixed root-only preflight UUID are strictly read-only.
Close is strictly delegated to the independently pinned CLOSE-ONLY generation
fallback, only from the installed root/systemd context. It never grants
Owner proof or E2E. Reserve/run-once/retire-closed remain UNIMPLEMENTED.
Old consumed native candidate is never retried.
"""
from __future__ import annotations
import argparse
import json
import os
import subprocess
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


ALLOWED = {"inspect", "preflight", "pre-reserve", "audit-bundle", "close"}
UNIMPLEMENTED = {"reserve", "run-once", "retire-closed"}
LIVE_CONTROLLER = Path("/usr/local/sbin/gpt02_1782_reader_attempt.py")
LIVE_FALLBACK = Path("/usr/local/sbin/gpt02_1782_close_only_fallback.py")
FALLBACK_PIN = "9e091afa110e8b6e543a0e6985ccc2ba62df08cc39c1b07c2973b2f302bc3d4a"

SCOPE = "GPT02-1782-CST-DEV"


def _closed_report(state: str, *, generation: str | None = None,
                   may_have_run: bool = False) -> tuple[int, dict]:
    report = {
        "scope": SCOPE, "state": state, "executionPermitted": False,
        "reservePermitted": False, "openPermitted": False,
        "ownerAuthorizationGranted": False,
        "readerE2eVerified": False, "jobCheckpointChanged": False,
        "watcherTimerResumed": False, "closeMayHaveRun": may_have_run,
    }
    if generation is not None:
        report["generationId"] = generation
    return (0 if state == "GENERATION_CLOSED_503_VERIFIED" else 2), report


def _close_generation_only(generation: str) -> tuple[int, dict]:
    """Close a fenced generation via the existing independently guarded closer.

    Never mint a generation, open Nginx, issue credentials, or infer Owner E2E.
    The installed fallback independently rechecks all source/context pins and
    HTTPS 503. A status from an arbitrary subprocess is not accepted as proof.
    """
    if (os.geteuid() != 0 or os.getegid() != 0 or
            Path(__file__).resolve() != LIVE_CONTROLLER or
            not os.environ.get("INVOCATION_ID") or
            os.environ.get("GPT02_CLOSE_ONLY_RECOVERY_ENABLED") != "true"):
        return _closed_report("CLOSE_SYSTEMD_INSTALLED_CONTEXT_REQUIRED")
    invoked = False
    try:
        fallback = context.read_root_file(LIVE_FALLBACK, limit=24576, mode=0o700).data
        if context.digest(fallback) != FALLBACK_PIN:
            return _closed_report("CLOSE_FALLBACK_SOURCE_DRIFT")
        # From this point forward an exception or timeout must not imply
        # the child was never started. It may have already closed Nginx.
        invoked = True
        result = subprocess.run(
            ["/usr/bin/python3", str(LIVE_FALLBACK), "--close-only",
             "--generation", generation],
            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL, check=False, timeout=75,
        )
        if len(result.stdout) > 8192:
            return _closed_report("CLOSE_RESULT_UNVERIFIED",
                                  generation=generation, may_have_run=True)
        child = context.json_object(result.stdout)
        legitimate = (
            result.returncode == 0 and
            child.get("scope") == SCOPE and
            child.get("generationId") == generation and
            type(child.get("contextSha256")) is str and
            context.SHA.fullmatch(child["contextSha256"]) is not None and
            child.get("recovery") == "GENERATION_CLOSED_503_VERIFIED" and
            child.get("coordination") == "MATCH" and
            child.get("nginx_http503_json_no_store") is True and
            type(child.get("existing_guard_invoked")) is bool and
            child.get("owner_authorization_granted") is False and
            child.get("watcher_timer_resumed") is False and
            child.get("readerE2eVerified") is False and
            child.get("jobCheckpointChanged") is False and
            child.get("action") == "KEEP_GATE_CLOSED"
        )
        if not legitimate:
            return _closed_report("CLOSE_RESULT_UNVERIFIED",
                                  generation=generation, may_have_run=True)
        return _closed_report("GENERATION_CLOSED_503_VERIFIED",
                              generation=generation, may_have_run=True)
    except Exception:
        # A timeout or readback exception may occur AFTER the closer ran.
        # Never imply either successful E2E or that nothing changed.
        return _closed_report("CLOSE_RESULT_UNVERIFIED",
                              generation=generation, may_have_run=invoked)


def command(argv: list[str]) -> tuple[int, dict]:
    parser = _SilentArgumentParser(prog="gpt02_1782_reader_attempt", allow_abbrev=False)
    parser.add_argument("action", choices=sorted(ALLOWED | UNIMPLEMENTED))
    parser.add_argument("--intent", default=None)
    parser.add_argument("--claim", default=None)
    parser.add_argument("--generation", default=None)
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
              context.UUID.fullmatch(args.claim) is None)) or
            (args.action == "close") != (args.generation is not None) or
            (args.generation is not None and
             (type(args.generation) is not str or
              context.UUID.fullmatch(args.generation) is None))):
        return 2, {"scope": SCOPE, "state": "INVALID_ARGUMENT", "executionPermitted": False}
    if args.action == "close":
        return _close_generation_only(args.generation)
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
