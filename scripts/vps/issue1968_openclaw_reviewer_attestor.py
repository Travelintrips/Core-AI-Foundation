#!/usr/bin/env python3
"""Default-off CST-DEV OpenClaw reviewer receipt attestor.

This process is separate from the read-only OpenClaw reviewer agent. It reads
the local OpenClaw audit ledger, verifies the exact reviewer/session/run and
read-only tool activity, validates a complete PR snapshot review report, and
can create a signed advisory receipt candidate. It never invokes OpenClaw,
never writes to PostgreSQL, and never grants Owner/OTP/merge/deployment power.

The signer remains disabled unless both an explicit environment flag and a
short-lived root-owned activation permit are present. Tests use synthetic
SQLite evidence and ephemeral Ed25519 keys only.
"""
from __future__ import annotations

import argparse
import base64
import hashlib
import json
import os
from pathlib import Path
import re
import sqlite3
import stat
import sys
import time
import uuid
from typing import Any

from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey, Ed25519PublicKey
from cryptography.exceptions import InvalidSignature

ISSUE = 1968
ENVIRONMENT = "CST-DEV"
REVIEWER_AGENT = "cst-engineering-reviewer"
EXECUTOR_AGENT = "gpt02-dev"
REVIEWER_REPO = "Travelintrips/AI-Task-Hub"
RELEASE_REPO = "Travelintrips/Core-AI-Foundation"
BASELINE_SHA = "bd179706aa2ee578f01d630145249db7e4c28549"
CANDIDATE_SHA = "823a17fcaa0edd047991dc327bfd39713ca8a649"
ARCHIVE_SHA256 = "9251891a6da0c297d76f4a1400ca3549d959546b0270826e4e775c0940eccbb5"
ROLLBACK_SHA256 = "c29f8c4cc2c500b21bc8b2954477e03b3ef76720e635ec1d7259f718c02e38b2"

REVIEW_DOMAIN = b"CST_DEV_ISSUE1968_OPENCLAW_REVIEW_RECEIPT_V1\0"
AUDIT_DOMAIN = b"CST_DEV_ISSUE1968_OPENCLAW_AUDIT_PROOF_V1\0"
RECEIPT_KIND = "ISSUE1968_OPENCLAW_REVIEW_RECEIPT_V1"
CLAIMS_KIND = "ISSUE1968_OPENCLAW_REVIEW_CLAIMS_V1"
AUDIT_PROOF_KIND = "CST_DEV_ISSUE1968_OPENCLAW_AUDIT_PROOF_V1"

HEX64 = re.compile(r"^[a-f0-9]{64}$")
GIT40 = re.compile(r"^[a-f0-9]{40}$")
UUID = re.compile(r"^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$")
TOOL_ALLOWLIST = frozenset({"ls", "read"})
MAX_AUDIT_EVENTS = 1000
MAX_REPORT_BYTES = 256 * 1024
MAX_MANIFEST_BYTES = 128 * 1024

CLAIMS_KEYS = frozenset({
    "kind", "issue", "environment", "reviewerAgent", "executorAgent",
    "reviewedSignerSourceRepo", "reviewedSignerSourceSha",
    "reviewedReleaseRepo", "reviewedBaselineSha", "reviewedCandidateSha",
    "reviewedArchiveSha256", "reviewedRollbackPlanSha256",
    "verdict", "reviewRunId", "issuedAtMs",
})
RECEIPT_KEYS = frozenset({"kind", "claims", "reviewerSpkiSha256", "signatureBase64url"})
REPORT_KEYS = frozenset({
    "repository", "pullRequest", "baseSha", "headSha", "patchSha256",
    "reviewerAgent", "executorAgent", "sessionId", "verdict",
    "reviewedPaths", "unreviewedPaths", "findings",
})


class Refuse(ValueError):
    """Fixed fail-closed refusal code."""


def deny(code: str) -> None:
    raise Refuse(code)


def canonical(value: Any) -> bytes:
    """Canonical JSON compatible with the CST-DEV evidence reader."""
    return json.dumps(
        value, sort_keys=True, separators=(",", ":"), ensure_ascii=False,
    ).encode("utf-8")


def sha256(value: bytes | str) -> str:
    if isinstance(value, str):
        value = value.encode("utf-8")
    return hashlib.sha256(value).hexdigest()


def read_json(path: str | Path, maximum: int) -> dict[str, Any]:
    p = Path(path)
    st = p.stat()
    if not stat.S_ISREG(st.st_mode) or st.st_size <= 0 or st.st_size > maximum:
        deny("INPUT_FILE_SIZE_OR_TYPE_INVALID")
    try:
        value = json.loads(p.read_text(encoding="utf-8"))
    except Exception:
        deny("INPUT_JSON_INVALID")
    if type(value) is not dict:
        deny("INPUT_JSON_OBJECT_REQUIRED")
    return value


def read_manifest(snapshot_dir: str | Path) -> dict[str, Any]:
    root = Path(snapshot_dir)
    manifest = read_json(root / "MANIFEST.json", MAX_MANIFEST_BYTES)
    if (
        manifest.get("kind") != "CST_DEV_ISSUE1968_OPENCLAW_REVIEW_SNAPSHOT_V1"
        or manifest.get("repository") != REVIEWER_REPO
        or manifest.get("pullRequest") != 360
        or manifest.get("baseRef") != "develop"
        or not GIT40.fullmatch(str(manifest.get("baseSha", "")))
        or not GIT40.fullmatch(str(manifest.get("headSha", "")))
        or not HEX64.fullmatch(str(manifest.get("patchSha256", "")))
    ):
        deny("REVIEW_SNAPSHOT_SCOPE_INVALID")
    files = manifest.get("changedFiles")
    if (
        not isinstance(files, list) or len(files) != 30
        or any(type(x) is not dict or not isinstance(x.get("path"), str) for x in files)
    ):
        deny("REVIEW_SNAPSHOT_FILE_LIST_INVALID")
    paths = [x["path"] for x in files]
    if len(paths) != len(set(paths)) or any(not p or p.startswith("/") or ".." in Path(p).parts for p in paths):
        deny("REVIEW_SNAPSHOT_PATHS_INVALID")
    diff = (root / "PR360.diff").read_bytes()
    if sha256(diff) != manifest["patchSha256"]:
        deny("REVIEW_SNAPSHOT_PATCH_DIGEST_MISMATCH")
    if diff.count(b"diff --git a/") != len(paths):
        deny("REVIEW_SNAPSHOT_PATCH_COVERAGE_MISMATCH")
    return manifest


def validate_openclaw_config(config_path: str | Path) -> None:
    config = read_json(config_path, 2 * 1024 * 1024)
    audit = config.get("logging", {}).get("audit", {})
    if (
        audit.get("enabled") is not True
        or audit.get("executionIdentity") is not True
        or audit.get("messages") != "off"
    ):
        deny("OPENCLAW_AUDIT_IDENTITY_POLICY_NOT_ENABLED")
    entry = config.get("agents", {}).get("entries", {}).get(REVIEWER_AGENT)
    if type(entry) is not dict:
        deny("OPENCLAW_REVIEWER_AGENT_NOT_REGISTERED")
    tools = entry.get("tools", {})
    if tools.get("allow") != ["ls", "read"]:
        deny("OPENCLAW_REVIEWER_TOOL_ALLOWLIST_MISMATCH")
    denied = set(tools.get("deny", []))
    if not {"exec", "process", "write", "edit", "apply_patch"}.issubset(denied):
        deny("OPENCLAW_REVIEWER_MUTATION_TOOLS_NOT_DENIED")
    if entry.get("skills") != [] or entry.get("subagents", {}).get("allowAgents") != []:
        deny("OPENCLAW_REVIEWER_SKILLS_OR_SUBAGENTS_NOT_EMPTY")
    if any(x.get("agentId") == REVIEWER_AGENT for x in config.get("bindings", [])):
        deny("OPENCLAW_REVIEWER_HAS_AUTOMATIC_ROUTE")


def read_audit_events(
    database_path: str | Path, *, run_id: str, session_key: str, session_id: str,
) -> list[dict[str, Any]]:
    p = Path(database_path).resolve()
    uri = p.as_uri() + "?mode=ro&immutable=1"
    try:
        conn = sqlite3.connect(uri, uri=True, timeout=3)
        conn.row_factory = sqlite3.Row
        rows = conn.execute(
            """SELECT sequence, kind, action, status, error_code, agent_id,
                      session_key, session_id, run_id, tool_name, tool_call_id
                 FROM audit_events
                WHERE run_id=? AND session_key=? AND session_id=? AND agent_id=?
                ORDER BY sequence""",
            (run_id, session_key, session_id, REVIEWER_AGENT),
        ).fetchall()
        conn.close()
    except Exception:
        deny("OPENCLAW_AUDIT_READ_FAILED")
    if not rows or len(rows) > MAX_AUDIT_EVENTS:
        deny("OPENCLAW_AUDIT_EVENT_COUNT_INVALID")
    return [dict(x) for x in rows]


def validate_audit_events(
    events: list[dict[str, Any]], *, run_id: str, session_key: str, session_id: str,
    head_sha: str,
) -> dict[str, Any]:
    if not UUID.fullmatch(session_id) or not isinstance(run_id, str) or not run_id or len(run_id) > 128:
        deny("OPENCLAW_RUN_OR_SESSION_ID_INVALID")
    if not GIT40.fullmatch(head_sha):
        deny("OPENCLAW_REVIEW_HEAD_SHA_INVALID")
    expected_session_key = f"agent:{REVIEWER_AGENT}:issue1968-pr360-{head_sha}"
    if session_key != expected_session_key:
        deny("OPENCLAW_REVIEW_SESSION_KEY_MISMATCH")
    if not events or len(events) > MAX_AUDIT_EVENTS:
        deny("OPENCLAW_AUDIT_EVENT_COUNT_INVALID")
    for row in events:
        if (
            row.get("agent_id") != REVIEWER_AGENT
            or row.get("session_key") != session_key
            or row.get("session_id") != session_id
            or row.get("run_id") != run_id
            or row.get("error_code") not in (None, "")
        ):
            deny("OPENCLAW_AUDIT_IDENTITY_OR_ERROR_MISMATCH")
    run_events = [x for x in events if x.get("kind") == "agent_run"]
    tool_events = [x for x in events if x.get("kind") == "tool_action"]
    if len(run_events) not in (1, 2):
        deny("OPENCLAW_AGENT_RUN_EVENT_COUNT_INVALID")
    if sum(x.get("status") == "succeeded" for x in run_events) != 1:
        deny("OPENCLAW_AGENT_RUN_NOT_SUCCESSFUL")
    if any(x.get("status") not in {"started", "succeeded"} for x in run_events):
        deny("OPENCLAW_AGENT_RUN_STATUS_INVALID")
    if not tool_events:
        deny("OPENCLAW_REVIEW_HAS_NO_READ_ACTIVITY")
    grouped: dict[str, list[dict[str, Any]]] = {}
    for event in tool_events:
        tool = event.get("tool_name")
        call_id = event.get("tool_call_id")
        if tool not in TOOL_ALLOWLIST:
            deny("OPENCLAW_REVIEW_USED_NON_READONLY_TOOL")
        if not isinstance(call_id, str) or not call_id:
            deny("OPENCLAW_TOOL_CALL_ID_MISSING")
        if event.get("status") not in {"started", "succeeded"}:
            deny("OPENCLAW_TOOL_ACTION_NOT_SUCCESSFUL")
        grouped.setdefault(call_id, []).append(event)
    for call_id, group in grouped.items():
        statuses = [x["status"] for x in group]
        if statuses.count("succeeded") != 1 or statuses.count("started") > 1 or len(statuses) > 2:
            deny("OPENCLAW_TOOL_CALL_NOT_UNIQUE_AND_COMPLETE")
        if len({x.get("tool_name") for x in group}) != 1:
            deny("OPENCLAW_TOOL_CALL_NAME_CHANGED")
    if len(run_events) + len(tool_events) != len(events):
        deny("OPENCLAW_AUDIT_CONTAINS_UNEXPECTED_EVENT_KIND")
    sequences = [x.get("sequence") for x in events]
    if any(type(x) is not int for x in sequences) or sequences != sorted(set(sequences)):
        deny("OPENCLAW_AUDIT_SEQUENCE_INVALID")
    return {
        "runId": run_id,
        "sessionId": session_id,
        "sessionKey": session_key,
        "toolNames": sorted({x["tool_name"] for x in tool_events}),
        "toolCallCount": len(grouped),
        "auditEvidenceSha256": sha256(canonical(events)),
    }


def validate_report(report: dict[str, Any], manifest: dict[str, Any], session_id: str) -> None:
    if set(report) != REPORT_KEYS:
        deny("REVIEW_REPORT_SCHEMA_INVALID")
    paths = [x["path"] for x in manifest["changedFiles"]]
    reviewed = report.get("reviewedPaths")
    if (
        report.get("repository") != REVIEWER_REPO
        or report.get("pullRequest") != 360
        or report.get("baseSha") != manifest["baseSha"]
        or report.get("headSha") != manifest["headSha"]
        or report.get("patchSha256") != manifest["patchSha256"]
        or report.get("reviewerAgent") != REVIEWER_AGENT
        or report.get("executorAgent") != EXECUTOR_AGENT
        or report.get("sessionId") != session_id
        or report.get("verdict") != "PASS_SOURCE_ONLY"
        or not isinstance(reviewed, list)
        or len(reviewed) != len(paths)
        or set(reviewed) != set(paths)
        or len(set(reviewed)) != len(reviewed)
        or report.get("unreviewedPaths") != []
        or report.get("findings") != []
    ):
        deny("REVIEW_REPORT_SCOPE_OR_VERDICT_INVALID")


def build_claims(manifest: dict[str, Any], session_id: str, issued_at_ms: int) -> dict[str, Any]:
    return {
        "kind": CLAIMS_KIND,
        "issue": ISSUE,
        "environment": ENVIRONMENT,
        "reviewerAgent": REVIEWER_AGENT,
        "executorAgent": EXECUTOR_AGENT,
        "reviewedSignerSourceRepo": REVIEWER_REPO,
        "reviewedSignerSourceSha": manifest["headSha"],
        "reviewedReleaseRepo": RELEASE_REPO,
        "reviewedBaselineSha": BASELINE_SHA,
        "reviewedCandidateSha": CANDIDATE_SHA,
        "reviewedArchiveSha256": ARCHIVE_SHA256,
        "reviewedRollbackPlanSha256": ROLLBACK_SHA256,
        "verdict": "PASS_SCOPED_SOURCE_ONLY",
        "reviewRunId": session_id,
        "issuedAtMs": issued_at_ms,
    }


def public_spki_sha256(public_key: Ed25519PublicKey) -> str:
    der = public_key.public_bytes(
        serialization.Encoding.DER,
        serialization.PublicFormat.SubjectPublicKeyInfo,
    )
    return sha256(der)


def sign_envelope(
    claims: dict[str, Any], private_key: Ed25519PrivateKey, reviewer_pin: str,
) -> tuple[dict[str, Any], str]:
    if set(claims) != CLAIMS_KEYS:
        deny("REVIEW_CLAIMS_SCHEMA_INVALID")
    signature = private_key.sign(REVIEW_DOMAIN + canonical(claims))
    encoded = base64.urlsafe_b64encode(signature).decode("ascii").rstrip("=")
    envelope = {
        "kind": RECEIPT_KIND,
        "claims": claims,
        "reviewerSpkiSha256": reviewer_pin,
        "signatureBase64url": encoded,
    }
    return envelope, sha256(canonical(envelope))


def verify_envelope(
    envelope: dict[str, Any], public_key: Ed25519PublicKey, expected_pin: str,
) -> str:
    if type(envelope) is not dict or set(envelope) != RECEIPT_KEYS:
        deny("REVIEW_RECEIPT_ENVELOPE_SCHEMA_INVALID")
    if envelope.get("kind") != RECEIPT_KIND or envelope.get("reviewerSpkiSha256") != expected_pin:
        deny("REVIEW_RECEIPT_IDENTITY_OR_PIN_INVALID")
    claims = envelope.get("claims")
    if type(claims) is not dict or set(claims) != CLAIMS_KEYS:
        deny("REVIEW_CLAIMS_SCHEMA_INVALID")
    text = envelope.get("signatureBase64url")
    if not isinstance(text, str) or not re.fullmatch(r"[A-Za-z0-9_-]{86}", text):
        deny("REVIEW_SIGNATURE_FORMAT_INVALID")
    try:
        sig = base64.urlsafe_b64decode(text + "==")
        if len(sig) != 64 or base64.urlsafe_b64encode(sig).decode().rstrip("=") != text:
            deny("REVIEW_SIGNATURE_NONCANONICAL")
        public_key.verify(sig, REVIEW_DOMAIN + canonical(claims))
    except InvalidSignature:
        deny("REVIEW_SIGNATURE_INVALID")
    except Exception:
        deny("REVIEW_SIGNATURE_FORMAT_INVALID")
    return sha256(canonical(envelope))


def build_audit_proof(
    *, manifest: dict[str, Any], report: dict[str, Any], events: list[dict[str, Any]],
    audit: dict[str, Any], receipt_sha256: str, issued_at_ms: int,
) -> dict[str, Any]:
    proof = {
        "kind": AUDIT_PROOF_KIND,
        "receiptSha256": receipt_sha256,
        "repository": manifest["repository"],
        "pullRequest": manifest["pullRequest"],
        "baseSha": manifest["baseSha"],
        "headSha": manifest["headSha"],
        "patchSha256": manifest["patchSha256"],
        "reportSha256": sha256(canonical(report)),
        "auditEvidenceSha256": audit["auditEvidenceSha256"],
        "reviewerAgent": REVIEWER_AGENT,
        "executorAgent": EXECUTOR_AGENT,
        "sessionId": audit["sessionId"],
        "sessionKey": audit["sessionKey"],
        "openclawRunId": audit["runId"],
        "toolNames": audit["toolNames"],
        "toolCallCount": audit["toolCallCount"],
        "reviewedPaths": sorted(report["reviewedPaths"]),
        "issuedAtMs": issued_at_ms,
    }
    return proof


def verify_activation_permit(path: str | Path, pin: str, now_ms: int) -> None:
    p = Path(path)
    st = p.stat()
    if not stat.S_ISREG(st.st_mode) or st.st_uid != 0 or stat.S_IMODE(st.st_mode) != 0o600 or st.st_size > 4096:
        deny("REVIEWER_ACTIVATION_PERMIT_ACL_INVALID")
    permit = read_json(p, 4096)
    issued = permit.get("issuedAtMs")
    expires = permit.get("expiresAtMs")
    if (
        permit.get("kind") != "CST_DEV_ISSUE1968_OPENCLAW_REVIEWER_SIGNING_PERMIT_V1"
        or permit.get("issue") != ISSUE
        or permit.get("environment") != ENVIRONMENT
        or permit.get("reviewerSpkiSha256") != pin
        or not HEX64.fullmatch(str(permit.get("ownerApprovalReceiptSha256", "")))
        or type(issued) is not int or type(expires) is not int
        or issued > now_ms + 30_000 or expires <= now_ms
        or expires - issued > 5 * 60_000
        or permit.get("maxReceipts") != 1
    ):
        deny("REVIEWER_ACTIVATION_PERMIT_INVALID")


def load_signing_key(
    credentials_directory: str, public_key_path: str, pin_path: str,
) -> tuple[Ed25519PrivateKey, Ed25519PublicKey, str]:
    pinned = read_json(pin_path, 4096)
    pin = pinned.get("spkiSha256")
    owner_pin = pinned.get("ownerSignerSpkiSha256")
    if not HEX64.fullmatch(str(pin or "")) or pin == owner_pin:
        deny("REVIEWER_KEY_NOT_DISTINCT_OR_PIN_INVALID")
    cred = Path(credentials_directory) / "reviewer-private-key"
    if not cred.is_file():
        deny("REVIEWER_PRIVATE_CREDENTIAL_MISSING")
    try:
        private = serialization.load_pem_private_key(cred.read_bytes(), password=None)
        public = serialization.load_pem_public_key(Path(public_key_path).read_bytes())
    except Exception:
        deny("REVIEWER_KEY_LOAD_FAILED")
    if not isinstance(private, Ed25519PrivateKey) or not isinstance(public, Ed25519PublicKey):
        deny("REVIEWER_ED25519_ONLY")
    if public_spki_sha256(public) != pin or public_spki_sha256(private.public_key()) != pin:
        deny("REVIEWER_PRIVATE_PUBLIC_KEY_MISMATCH")
    return private, public, pin


def write_exclusive(path: str | Path, payload: dict[str, Any]) -> None:
    p = Path(path)
    data = (json.dumps(payload, sort_keys=True, separators=(",", ":"), ensure_ascii=False) + "\n").encode()
    fd = os.open(p, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(data)
            f.flush()
            os.fsync(f.fileno())
    except Exception:
        try: os.unlink(p)
        except OSError: pass
        raise


def attest(
    *, audit_db: str, config_path: str, snapshot_dir: str, report_path: str,
    session_key: str, session_id: str, run_id: str,
) -> tuple[dict[str, Any], dict[str, Any], str]:
    validate_openclaw_config(config_path)
    manifest = read_manifest(snapshot_dir)
    report = read_json(report_path, MAX_REPORT_BYTES)
    validate_report(report, manifest, session_id)
    events = read_audit_events(
        audit_db, run_id=run_id, session_key=session_key, session_id=session_id,
    )
    audit = validate_audit_events(
        events, run_id=run_id, session_key=session_key, session_id=session_id,
        head_sha=manifest["headSha"],
    )
    issued = int(time.time() * 1000)
    claims = build_claims(manifest, session_id, issued)
    proof = build_audit_proof(
        manifest=manifest, report=report, events=events, audit=audit,
        receipt_sha256="0" * 64, issued_at_ms=issued,
    )
    return claims, proof, sha256(canonical(report))


def main() -> int:
    ap = argparse.ArgumentParser(description="CST-DEV Issue #1968 OpenClaw reviewer receipt attestor")
    ap.add_argument("--mode", choices=("verify", "sign"), default="verify")
    ap.add_argument("--audit-db", required=True)
    ap.add_argument("--openclaw-config", required=True)
    ap.add_argument("--snapshot-dir", required=True)
    ap.add_argument("--report", required=True)
    ap.add_argument("--session-key", required=True)
    ap.add_argument("--session-id", required=True)
    ap.add_argument("--run-id", required=True)
    ap.add_argument("--output-dir", default="/var/lib/cst-issue1968-reviewer-dev/receipts")
    ap.add_argument("--activation-permit", default="/etc/cst-issue1968-reviewer-dev/authorized/enable-reviewer-signing")
    ap.add_argument("--public-key", default="/etc/cst-issue1968-reviewer-dev/public/reviewer-public.pem")
    ap.add_argument("--pin-file", default="/etc/cst-issue1968-reviewer-dev/authorized/reviewer-key-pinned.json")
    args = ap.parse_args()
    try:
        claims, proof, report_sha = attest(
            audit_db=args.audit_db, config_path=args.openclaw_config,
            snapshot_dir=args.snapshot_dir, report_path=args.report,
            session_key=args.session_key, session_id=args.session_id, run_id=args.run_id,
        )
        if args.mode == "verify":
            print(json.dumps({
                "decision": "ATTESTOR_VERIFY_PASS_NO_SIGNATURE",
                "reviewerProvenanceVerified": True,
                "reviewerSignatureCreated": False,
                "reportSha256": report_sha,
                "openclawRunId": args.run_id,
                "reviewRunId": args.session_id,
                "receiptPersistencePerformed": False,
                "ownerOtpIssued": False,
                "workerDispatchAuthorized": False,
                "prodAuthorized": False,
            }, sort_keys=True))
            return 0
        if os.environ.get("CST_DEV_ISSUE1968_REVIEWER_SIGNING_ENABLED") != "true":
            deny("REVIEWER_SIGNING_DEFAULT_OFF")
        now = int(time.time() * 1000)
        pinned = read_json(args.pin_file, 4096)
        private, public, pin = load_signing_key(
            os.environ.get("CREDENTIALS_DIRECTORY", ""), args.public_key, args.pin_file,
        )
        verify_activation_permit(args.activation_permit, pin, now)
        envelope, receipt_sha = sign_envelope(claims, private, pin)
        if verify_envelope(envelope, public, pin) != receipt_sha:
            deny("REVIEWER_RECEIPT_SELF_VERIFY_FAILED")
        proof["receiptSha256"] = receipt_sha
        proof_signature = base64.urlsafe_b64encode(
            private.sign(AUDIT_DOMAIN + canonical(proof))
        ).decode("ascii").rstrip("=")
        proof_envelope = {
            "kind": AUDIT_PROOF_KIND,
            "proof": proof,
            "reviewerSpkiSha256": pin,
            "signatureBase64url": proof_signature,
        }
        out = Path(args.output_dir)
        out.mkdir(parents=True, exist_ok=True, mode=0o700)
        write_exclusive(out / (args.session_id + ".receipt.json"), envelope)
        write_exclusive(out / (args.session_id + ".audit-proof.json"), proof_envelope)
        print(json.dumps({
            "decision": "SIGNED_RECEIPT_CANDIDATE_WRITTEN_NOT_PERSISTED",
            "receiptSha256": receipt_sha,
            "reviewerSpkiSha256": pin,
            "reportSha256": report_sha,
            "databaseWritePerformed": False,
            "ownerOtpIssued": False,
            "workerDispatchAuthorized": False,
            "prodAuthorized": False,
        }, sort_keys=True))
        return 0
    except (OSError, UnicodeError, ValueError, TypeError, Refuse) as exc:
        reason = str(exc) if isinstance(exc, Refuse) else "ATTESTOR_INPUT_OR_RUNTIME_INVALID"
        print(json.dumps({"decision": "NO_GO", "reason": reason}, sort_keys=True))
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
