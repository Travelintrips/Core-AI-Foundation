#!/usr/bin/env python3
"""Non-authorizing OpenClaw PR advisory evidence check (Issue #1947).

IMPORTANT: A PR author can edit its body; this proves packet shape/commit
binding, NOT that OpenClaw ran, nor reviewer independence. Sensitive changes
also need a distinct, current-head GitHub human review. A required status
check must be enabled in branch rules before this is a merge prerequisite.
Owner Stage2 OTP, cryptographic signing and all release gates stay separate.
"""
from __future__ import annotations

import argparse
from datetime import datetime, timezone
import json
from pathlib import Path
import re
import sys

SHA40 = re.compile(r"^[a-f0-9]{40}$")
UUID = re.compile(r"^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$")
LOGIN = re.compile(r"^[A-Za-z0-9][A-Za-z0-9-]{0,79}$")
BOT_LOGIN = re.compile(r"^[A-Za-z0-9][A-Za-z0-9-]{0,79}\[bot\]$")
MARKER = "CST_OPENCLAW_REVIEW_V1"
COMMENT = re.compile(r"<!--\s*CST_OPENCLAW_REVIEW_V1\s*\n(.*?)\n\s*-->", re.S)
EXPECTED_RECEIPT_KEYS = frozenset({
    "reviewerAgent", "executorAgent", "sourceSha", "runId",
    "verdict", "reviewedPaths",
})
EXPECTED_INPUT_KEYS = frozenset({
    "headSha", "baseRef", "authorLogin", "draft", "body", "files", "reviews",
})
ALLOWED_BASES = frozenset(("main", "develop"))
MAX_FILES = 500
MAX_BODY_BYTES = 100_000
SENSITIVE_SEGMENTS = frozenset({
    "security", "secrets", "secret", "auth", "oauth", "iam", "rls",
    "policies", "migrations", "migration", "deploy", "production",
    "payments", "finance", "payroll",
})
SENSITIVE_PREFIXES = (
    ".github/",
    "scripts/security/",
    "scripts/vps/",
    "scripts/dev/openclaw_pr_advisory_gate.py",
    "scripts/dev/test_openclaw_pr_advisory_gate.py",
    "artifacts/api-server/src/engineering-stage2-design/",
    "artifacts/api-server/src/routes/engineering-stage2-design",
    "artifacts/api-server/src/services/engineeringStage2",
    "artifacts/api-server/src/services/engineeringOwner",
    "artifacts/api-server/src/services/__tests__/engineeringStage2",
    "artifacts/api-server/src/__tests__/engineeringStage2",
)
DOC_SUFFIXES = (".md", ".mdx", ".txt")


class Refuse(ValueError):
    """A source or review assertion that cannot be trusted for this gate."""


def _no_duplicate_fields(pairs: list[tuple[str, object]]) -> dict[str, object]:
    out = {}
    for key, value in pairs:
        if key in out:
            raise Refuse("DUPLICATE_JSON_FIELDS")
        out[key] = value
    return out


def _path_ok(value: object) -> bool:
    return (
        isinstance(value, str)
        and 0 < len(value) <= 512
        and "\\" not in value
        and "\x00" not in value
        and not value.startswith("/")
        and all(part not in ("", ".", "..") for part in value.split("/"))
    )


def _is_sensitive(path: str) -> bool:
    lowered = path.lower()
    segments = lowered.split("/")
    return (
        any(lowered.startswith(p.lower()) for p in SENSITIVE_PREFIXES)
        or any(
            part == word or part.startswith((word + ".", word + "-", word + "_"))
            for part in segments for word in SENSITIVE_SEGMENTS
        )
    )


def _is_docs_only(paths: list[str]) -> bool:
    return all(p.lower().endswith(DOC_SUFFIXES) and not _is_sensitive(p) for p in paths)


def _receipt(body: str) -> dict[str, object]:
    if body.count(MARKER) != 1:
        raise Refuse("MISSING_OR_DUPLICATED_OPENCLAW_RECEIPT")
    matches = list(COMMENT.finditer(body))
    if len(matches) != 1:
        raise Refuse("OPENCLAW_RECEIPT_SYNTAX_INVALID")
    try:
        packet = json.loads(matches[0].group(1), object_pairs_hook=_no_duplicate_fields)
    except (ValueError, TypeError) as exc:
        raise Refuse("OPENCLAW_RECEIPT_JSON_INVALID") from exc
    if not isinstance(packet, dict) or set(packet) != EXPECTED_RECEIPT_KEYS:
        raise Refuse("OPENCLAW_RECEIPT_SCHEMA_INVALID")
    return packet


def _distinct_current_human_approval(reviews: list[object], author: str, sha: str) -> bool:
    latest = {}
    for item in reviews:
        if not isinstance(item, dict):
            raise Refuse("GITHUB_REVIEW_RECORD_INVALID")
        if set(item) != {
            "login", "userType", "authorAssociation",
            "state", "commitId", "submittedAt",
        }:
            raise Refuse("GITHUB_REVIEW_SCHEMA_INVALID")
        login = item["login"]
        # A read-only bot COMMENTED review is valid GitHub metadata but never
        # counts as the distinct HUMAN approval on sensitive changes.
        # Only GitHub Bot identities may use the bracketed [bot] suffix.
        if not isinstance(login, str) or not (
            LOGIN.fullmatch(login)
            or (item["userType"] == "Bot" and BOT_LOGIN.fullmatch(login))
        ):
            raise Refuse("GITHUB_REVIEW_LOGIN_INVALID")
        stamp = item["submittedAt"]
        if not isinstance(stamp, str) or not re.fullmatch(
            r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z", stamp
        ):
            raise Refuse("GITHUB_REVIEW_DATE_INVALID")
        try:
            parsed = datetime.fromisoformat(stamp.replace("Z", "+00:00"))
        except ValueError as exc:
            raise Refuse("GITHUB_REVIEW_DATE_INVALID") from exc
        if parsed.tzinfo != timezone.utc or parsed.isoformat(timespec="seconds") != stamp.replace("Z", "+00:00"):
            raise Refuse("GITHUB_REVIEW_DATE_INVALID")
        # The source uses the timestamp to order each reviewer's latest
        # decision. A stale older approval must not override CHANGES_REQUESTED.
        key = login.lower()
        previous = latest.get(key)
        if previous is None or item["submittedAt"] >= previous["submittedAt"]:
            latest[key] = item
    return any(
        item["state"] == "APPROVED"
        and item["userType"] == "User"
        and item["authorAssociation"] in {"OWNER", "MEMBER", "COLLABORATOR"}
        and item["commitId"] == sha
        and login != author.lower()
        for login, item in latest.items()
    )


def check(data: object) -> dict[str, object]:
    """Validate syntactic advisory evidence, not cryptographic reviewer identity."""
    if not isinstance(data, dict) or set(data) != EXPECTED_INPUT_KEYS:
        raise Refuse("PR_CONTEXT_SCHEMA_INVALID")
    sha, base, author = data["headSha"], data["baseRef"], data["authorLogin"]
    paths, reviews, body = data["files"], data["reviews"], data["body"]
    if not isinstance(sha, str) or not SHA40.fullmatch(sha):
        raise Refuse("PR_HEAD_SHA_INVALID")
    if base not in ALLOWED_BASES:
        raise Refuse("PR_TARGET_BRANCH_UNSUPPORTED")
    # GitHub Actions publishes automation PRs as this one exact platform
    # identity. Do not treat arbitrary bracketed bot names as trusted.
    if not isinstance(author, str) or not (
        LOGIN.fullmatch(author) or author == "github-actions[bot]"
    ):
        raise Refuse("PR_AUTHOR_INVALID")
    if type(data["draft"]) is not bool:
        raise Refuse("PR_DRAFT_STATUS_INVALID")
    if not isinstance(paths, list) or not 0 < len(paths) <= MAX_FILES:
        raise Refuse("PR_FILES_INCOMPLETE_OR_OVERSIZED")
    if any(not _path_ok(p) for p in paths) or len(set(paths)) != len(paths):
        raise Refuse("PR_CHANGED_PATHS_INVALID")
    if not isinstance(reviews, list) or len(reviews) > 500:
        raise Refuse("GITHUB_REVIEWS_INCOMPLETE")
    if not isinstance(body, str) or len(body.encode("utf-8")) > MAX_BODY_BYTES:
        raise Refuse("PR_BODY_INVALID")

    # Nothing here can grant merge, deploy, Owner approval or Stage2 release.
    sensitive = any(_is_sensitive(p) for p in paths)
    if data["draft"]:
        raise Refuse("DRAFT_IS_NOT_REVIEWED_FOR_MERGE")
    if _is_docs_only(paths):
        return {"decision": "PASS_DOCS_ONLY", "sensitive": False}
    packet = _receipt(body)
    if packet["reviewerAgent"] != "cst-engineering-reviewer":
        raise Refuse("WRONG_REVIEW_AGENT")
    if packet["executorAgent"] != "gpt02-dev":
        raise Refuse("WRONG_EXECUTOR_AGENT")
    if packet["reviewerAgent"] == packet["executorAgent"]:
        raise Refuse("REVIEWER_EXECUTOR_NOT_SEPARATE")
    if packet["sourceSha"] != sha:
        raise Refuse("STALE_REVIEW_SHA")
    if not isinstance(packet["runId"], str) or not UUID.fullmatch(packet["runId"]):
        raise Refuse("OPENCLAW_RUN_ID_INVALID")
    if packet["verdict"] != "PASS_ADVISORY_SOURCE_ONLY":
        raise Refuse("OPENCLAW_NOT_PASS_ADVISORY")
    review_paths = packet["reviewedPaths"]
    if (
        not isinstance(review_paths, list)
        or any(not _path_ok(p) for p in review_paths)
        or set(review_paths) != set(paths)
        or len(review_paths) != len(paths)
    ):
        raise Refuse("REVIEW_PATHS_DO_NOT_MATCH_DIFF")
    if sensitive and not _distinct_current_human_approval(reviews, author, sha):
        raise Refuse("SENSITIVE_DISTINCT_GITHUB_REVIEW_REQUIRED")
    return {
        "decision": "PASS_ADVISORY_PACKET_FORMAT_ONLY",
        "sensitive": sensitive,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="CST-DEV OpenClaw advisory PR check")
    parser.add_argument("--input", required=True, help="read-only GitHub PR snapshot JSON")
    args = parser.parse_args()
    try:
        data = json.loads(Path(args.input).read_text(encoding="utf-8"),
                          object_pairs_hook=_no_duplicate_fields)
        result = check(data)
        exit_code = 0
    except (OSError, UnicodeError, ValueError, TypeError) as exc:
        reason = str(exc) if isinstance(exc, Refuse) else "INPUT_UNAVAILABLE_OR_INVALID"
        result = {"decision": "NO_GO", "reason": reason, "sensitive": None}
        exit_code = 2
    print(json.dumps({
        **result,
        "reviewerProvenanceVerified": False,
        "reviewerSignatureVerified": False,
        "ownerDesignApprovalRecorded": False,
        "releaseAuthorized": False,
        "workerDispatchAuthorized": False,
        "prodAuthorized": False,
        "branchProtectionExternallyRequired": True,
    }, separators=(",", ":"), sort_keys=True))
    return exit_code


if __name__ == "__main__":
    raise SystemExit(main())
