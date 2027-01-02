#!/usr/bin/env python3
"""Non-authorizing CST risk-based PR review evidence check (Issue #1947).

IMPORTANT: Self-review and legacy advisory packets remain non-cryptographic declarations.
DeepSeek Chat packets are verified against a pinned Ed25519 worker public key and
must bind the exact current PR head and every changed path. Sensitive diffs still
require a distinct, current-head GitHub human approval. No result authorizes merge,
Owner Stage2 OTP, worker dispatch, deployment or production.
"""
from __future__ import annotations

import argparse
from datetime import datetime, timezone
import json
from pathlib import Path
import re
import subprocess
import sys

SHA40 = re.compile(r"^[a-f0-9]{40}$")
UUID = re.compile(r"^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$")
LOGIN = re.compile(r"^[A-Za-z0-9][A-Za-z0-9-]{0,79}$")
BOT_LOGIN = re.compile(r"^[A-Za-z0-9][A-Za-z0-9-]{0,79}\[bot\]$")
SELF_MARKER = "CST_CHATGPT_SELF_REVIEW_V1"
SELF_COMMENT = re.compile(r"<!--\s*CST_CHATGPT_SELF_REVIEW_V1\s*\n(.*?)\n\s*-->", re.S)
SELF_KEYS = frozenset({"reviewer", "sourceSha", "verdict", "reviewedPaths"})
MARKER = "CST_OPENCLAW_REVIEW_V1"
COMMENT = re.compile(r"<!--\s*CST_OPENCLAW_REVIEW_V1\s*\n(.*?)\n\s*-->", re.S)
DEEPSEEK_MARKER = "CST_DEEPSEEK_REVIEW_V1"
DEEPSEEK_COMMENT = re.compile(r"<!--\s*CST_DEEPSEEK_REVIEW_V1\s*\n(.*?)\n\s*-->", re.S)
EXPECTED_RECEIPT_KEYS = frozenset({
    "reviewerAgent", "executorAgent", "sourceSha", "runId",
    "verdict", "reviewedPaths",
})
MANUAL_EVIDENCE_TYPE = "MANUAL_OPENCLAW_SOURCE_ONLY_V1"
EXPECTED_MANUAL_RECEIPT_KEYS = frozenset({
    "evidenceType", "runner", "provider", "model", "sourceSha", "baseSha",
    "sourceDiffSha256", "sourceDiffBytes", "promptSha256", "promptBytes",
    "responseSha256", "sessionId", "requestId", "reviewedAtUtc", "verdict",
    "findings", "reviewedPaths", "unreviewedPaths", "invocationCount",
    "assistantTurns", "launcherRetries", "fallbacks",
    "containerCleanupVerified", "containerRemainingCount", "tokensReported",
    "billingVerified", "nativeGatewayNonceReceiptVerified",
    "reviewerProvenanceVerified", "reviewerSignatureVerified",
    "selfAssertedInPrBody", "releaseAuthorized", "ownerOtpIssued",
    "workerDispatchAuthorized", "prodAuthorized",
})
EXPECTED_INPUT_KEYS = frozenset({
    "headSha", "baseSha", "commits", "baseRef", "authorLogin",
    "draft", "body", "files", "reviews",
})
MAX_COMMITS = 250
HEX64 = re.compile(r"^[a-f0-9]{64}$")
HEX32 = re.compile(r"^[a-f0-9]{32}$")

# One narrowly scoped, Owner-authorized manual OpenClaw source-only run.
# These values are pinned to the VPS audit record and cannot be generalized
# to another PR or review. The PR body remains author-editable, so this is
# an advisory format assertion only, never cryptographic provenance.
MANUAL_REVIEW_SOURCE_SHA = "4e44241606c4fe21647d67497eff1f4101f36784"
MANUAL_REVIEW_BASE_SHA = "ae8866bb57029c7990b0bba74ce490fc914ebbda"
MANUAL_REVIEW_DIFF_SHA256 = "cdc7ecac4911ec777e68ac942e08c70d749e1cf4cc0e15fb087ae4064db4ee40"
MANUAL_REVIEW_PROMPT_SHA256 = "8abaa08f2d0c6e92dab257a9565b7580251b0fcfd625c7650d567f9a03900b23"
MANUAL_REVIEW_RESPONSE_SHA256 = "96a3fd371548f3cf1accb78e01d61dd6bd717d0610be61ae02b9c27da23b4355"
MANUAL_REVIEW_SESSION_ID = "fd544b36-38f6-4dad-9c07-4f951265edfa"
MANUAL_REVIEW_REQUEST_ID = "85eb61262fd049419f59410c9a8285ce"
MANUAL_REVIEWED_AT_UTC = "2026-12-10T11:34:48.206147+00:00"
MANUAL_REVIEWED_PATHS = frozenset({
    "artifacts/api-server/src/middleware/agentServiceAuth.ts",
    "artifacts/api-server/src/routes/__tests__/agent-runtime-audit-http-canary.test.ts",
    "artifacts/api-server/src/routes/__tests__/agent-runtime-b00106-credential.test.ts",
    "artifacts/api-server/src/routes/__tests__/agent-runtime-openai-policy.test.ts",
    "artifacts/api-server/src/routes/__tests__/agent-runtime.test.ts",
    "artifacts/api-server/src/routes/__tests__/b00106ReviewerModelBudget.pg17.test.ts",
    "artifacts/api-server/src/routes/__tests__/b00106ReviewerModelBudget.test.ts",
    "artifacts/api-server/src/routes/agent-runtime.ts",
    "artifacts/api-server/src/routes/agentRuntimeOpenAiPolicy.ts",
    "artifacts/api-server/src/routes/b00106ReviewerModelBudget.ts",
    "docs/runbooks/b00106-reviewer-credential-defaultoff-source-20261210.md",
})
MANUAL_UNREVIEWED_PATHS = frozenset({
    ".github/workflows/cst-openclaw-advisory-review.yml",
    "scripts/dev/openclaw_pr_advisory_gate.py",
    "scripts/dev/test_openclaw_pr_advisory_gate.py",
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
    "artifacts/api-server/src/routes/agent-runtime",
    "artifacts/api-server/src/routes/agentRuntimeOpenAiPolicy",
    "artifacts/api-server/src/routes/b00106ReviewerModelBudget",
    "artifacts/api-server/src/middleware/agentServiceAuth",
    "artifacts/ai-platform/src/lib/b00106ReviewerStatus",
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
    if not isinstance(packet, dict) or frozenset(packet) not in {
        EXPECTED_RECEIPT_KEYS, EXPECTED_MANUAL_RECEIPT_KEYS,
    }:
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


def _manual_openclaw_source_evidence(
    packet: dict[str, object],
    data: dict[str, object],
    paths: list[str],
    reviews: list[object],
    author: str,
    current_sha: str,
) -> dict[str, object]:
    """Accept only this pinned manual run as non-cryptographic advisory evidence."""
    if frozenset(packet) != EXPECTED_MANUAL_RECEIPT_KEYS:
        raise Refuse("MANUAL_OPENCLAW_EVIDENCE_SCHEMA_INVALID")
    if packet["evidenceType"] != MANUAL_EVIDENCE_TYPE:
        raise Refuse("MANUAL_OPENCLAW_EVIDENCE_TYPE_INVALID")
    if data["baseRef"] != "develop" or author != "Travelintrips":
        raise Refuse("MANUAL_OPENCLAW_PR_IDENTITY_MISMATCH")
    if data["baseSha"] != MANUAL_REVIEW_BASE_SHA or packet["baseSha"] != MANUAL_REVIEW_BASE_SHA:
        raise Refuse("MANUAL_OPENCLAW_BASE_SHA_MISMATCH")
    if packet["sourceSha"] != MANUAL_REVIEW_SOURCE_SHA:
        raise Refuse("MANUAL_OPENCLAW_SOURCE_SHA_MISMATCH")
    commits = data["commits"]
    if (
        not isinstance(commits, list)
        or MANUAL_REVIEW_SOURCE_SHA not in commits
        or current_sha not in commits
        or current_sha == MANUAL_REVIEW_SOURCE_SHA
    ):
        raise Refuse("MANUAL_OPENCLAW_SOURCE_NOT_IN_CURRENT_PR_HISTORY")

    pinned_values = {
        "runner": "existing_pinned_cst_openclaw_manual_dev_launcher",
        "provider": "openai",
        "model": "gpt-4o-mini",
        "sourceDiffSha256": MANUAL_REVIEW_DIFF_SHA256,
        "sourceDiffBytes": 55846,
        "promptSha256": MANUAL_REVIEW_PROMPT_SHA256,
        "promptBytes": 58371,
        "responseSha256": MANUAL_REVIEW_RESPONSE_SHA256,
        "sessionId": MANUAL_REVIEW_SESSION_ID,
        "requestId": MANUAL_REVIEW_REQUEST_ID,
        "reviewedAtUtc": MANUAL_REVIEWED_AT_UTC,
        "verdict": "PASS_SOURCE_ONLY",
        "findings": [],
        "invocationCount": 1,
        "assistantTurns": 1,
        "launcherRetries": 0,
        "fallbacks": [],
        "containerCleanupVerified": True,
        "containerRemainingCount": 0,
        "tokensReported": 17464,
        "billingVerified": False,
        "nativeGatewayNonceReceiptVerified": False,
        "reviewerProvenanceVerified": False,
        "reviewerSignatureVerified": False,
        "selfAssertedInPrBody": True,
        "releaseAuthorized": False,
        "ownerOtpIssued": False,
        "workerDispatchAuthorized": False,
        "prodAuthorized": False,
    }
    if any(packet.get(key) != value for key, value in pinned_values.items()):
        raise Refuse("MANUAL_OPENCLAW_EVIDENCE_PIN_MISMATCH")
    if not isinstance(packet["sourceDiffSha256"], str) or not HEX64.fullmatch(packet["sourceDiffSha256"]):
        raise Refuse("MANUAL_OPENCLAW_SOURCE_HASH_INVALID")
    if not isinstance(packet["promptSha256"], str) or not HEX64.fullmatch(packet["promptSha256"]):
        raise Refuse("MANUAL_OPENCLAW_PROMPT_HASH_INVALID")
    if not isinstance(packet["responseSha256"], str) or not HEX64.fullmatch(packet["responseSha256"]):
        raise Refuse("MANUAL_OPENCLAW_RESPONSE_HASH_INVALID")
    if not isinstance(packet["sessionId"], str) or not UUID.fullmatch(packet["sessionId"]):
        raise Refuse("MANUAL_OPENCLAW_SESSION_ID_INVALID")
    if not isinstance(packet["requestId"], str) or not HEX32.fullmatch(packet["requestId"]):
        raise Refuse("MANUAL_OPENCLAW_REQUEST_ID_INVALID")

    reviewed = packet["reviewedPaths"]
    unreviewed = packet["unreviewedPaths"]
    for value, expected, reason in (
        (reviewed, MANUAL_REVIEWED_PATHS, "MANUAL_OPENCLAW_REVIEWED_PATHS_INVALID"),
        (unreviewed, MANUAL_UNREVIEWED_PATHS, "MANUAL_OPENCLAW_UNREVIEWED_PATHS_INVALID"),
    ):
        if (
            not isinstance(value, list)
            or any(not _path_ok(path) for path in value)
            or len(value) != len(set(value))
            or set(value) != set(expected)
        ):
            raise Refuse(reason)
    if set(reviewed) & set(unreviewed) or set(reviewed) | set(unreviewed) != set(paths):
        raise Refuse("MANUAL_OPENCLAW_PATH_COVERAGE_MISMATCH")
    if not _distinct_current_human_approval(reviews, author, current_sha):
        raise Refuse("SENSITIVE_DISTINCT_GITHUB_REVIEW_REQUIRED")
    return {
        "decision": "PASS_MANUAL_OPENCLAW_SOURCE_EVIDENCE_FORMAT_ONLY",
        "sensitive": True,
        "manualEvidenceSelfAsserted": True,
        "manualReviewedPathCount": len(reviewed),
        "unreviewedPathsCoveredByCurrentHumanApproval": True,
    }


def _deepseek_chat_ed25519_evidence(
    body: str,
    data: dict[str, object],
    paths: list[str],
    reviews: list[object],
    author: str,
    current_sha: str,
) -> dict[str, object]:
    if body.count(DEEPSEEK_MARKER) != 1 or MARKER in body or SELF_MARKER in body:
        raise Refuse("DEEPSEEK_RECEIPT_MISSING_DUPLICATED_OR_MIXED")
    matches = list(DEEPSEEK_COMMENT.finditer(body))
    if len(matches) != 1:
        raise Refuse("DEEPSEEK_RECEIPT_SYNTAX_INVALID")
    try:
        packet = json.loads(matches[0].group(1), object_pairs_hook=_no_duplicate_fields)
    except (ValueError, TypeError) as exc:
        raise Refuse("DEEPSEEK_RECEIPT_JSON_INVALID") from exc
    if not isinstance(packet, dict):
        raise Refuse("DEEPSEEK_RECEIPT_SCHEMA_INVALID")
    verifier = Path(__file__).with_name("verify_deepseek_pr_attestation.mjs")
    try:
        completed = subprocess.run(
            ["node", str(verifier)],
            input=json.dumps({
                "packet": packet,
                "headSha": current_sha,
                "files": paths,
            }, separators=(",", ":")),
            text=True,
            capture_output=True,
            timeout=15,
            check=False,
        )
    except (OSError, subprocess.TimeoutExpired) as exc:
        raise Refuse("DEEPSEEK_VERIFIER_UNAVAILABLE") from exc
    if completed.returncode != 0:
        reason = completed.stderr.strip().splitlines()[-1] if completed.stderr.strip() else "DEEPSEEK_ATTESTATION_INVALID"
        raise Refuse(reason[:160])
    try:
        result = json.loads(completed.stdout)
    except (ValueError, TypeError) as exc:
        raise Refuse("DEEPSEEK_VERIFIER_OUTPUT_INVALID") from exc
    if not isinstance(result, dict) or result.get("decision") != "PASS_DEEPSEEK_CHAT_ED25519_SOURCE_ONLY":
        raise Refuse("DEEPSEEK_VERIFIER_NO_PASS")
    if not _distinct_current_human_approval(reviews, author, current_sha):
        raise Refuse("SENSITIVE_DISTINCT_GITHUB_REVIEW_REQUIRED")
    return {
        **result,
        "sensitive": True,
        "manualEvidenceSelfAsserted": False,
    }


def check(data: object) -> dict[str, object]:
    """Validate syntactic advisory evidence, not cryptographic reviewer identity."""
    if not isinstance(data, dict) or set(data) != EXPECTED_INPUT_KEYS:
        raise Refuse("PR_CONTEXT_SCHEMA_INVALID")
    sha, base, author = data["headSha"], data["baseRef"], data["authorLogin"]
    base_sha, commits = data["baseSha"], data["commits"]
    paths, reviews, body = data["files"], data["reviews"], data["body"]
    if not isinstance(sha, str) or not SHA40.fullmatch(sha):
        raise Refuse("PR_HEAD_SHA_INVALID")
    if not isinstance(base_sha, str) or not SHA40.fullmatch(base_sha):
        raise Refuse("PR_BASE_SHA_INVALID")
    if (
        not isinstance(commits, list)
        or not 0 < len(commits) <= MAX_COMMITS
        or any(not isinstance(item, str) or not SHA40.fullmatch(item) for item in commits)
        or len(set(commits)) != len(commits)
        or sha not in commits
    ):
        raise Refuse("PR_COMMIT_LIST_INVALID")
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
    if _is_docs_only(paths):
        if data["draft"]:
            raise Refuse("DRAFT_IS_NOT_REVIEWED_FOR_MERGE")
        return {"decision": "PASS_DOCS_ONLY", "sensitive": False}
    # A DeepSeek Chat packet is accepted only after Ed25519 verification against
    # the pinned worker public key, exact current HEAD and complete changed-path coverage.
    if DEEPSEEK_MARKER in body:
        if base != "develop":
            raise Refuse("DEEPSEEK_REVIEW_DEV_ONLY")
        if data["draft"]:
            raise Refuse("DRAFT_IS_NOT_REVIEWED_FOR_MERGE")
        return _deepseek_chat_ed25519_evidence(body, data, paths, reviews, author, sha)
    # Self-review is a declared source check, NOT independent provenance.
    # DEV-only alternative; keep human review for sensitive paths.
    if SELF_MARKER in body:
        if base != "develop":
            raise Refuse("SELF_REVIEW_DEV_ONLY")
        if data["draft"]:
            raise Refuse("DRAFT_IS_NOT_REVIEWED_FOR_MERGE")
        if body.count(SELF_MARKER) != 1 or MARKER in body:
            raise Refuse("SELF_REVIEW_AMBIGUOUS")
        matches = list(SELF_COMMENT.finditer(body))
        if len(matches) != 1:
            raise Refuse("SELF_REVIEW_SYNTAX_INVALID")
        try:
            self_packet = json.loads(matches[0].group(1), object_pairs_hook=_no_duplicate_fields)
        except (ValueError, TypeError) as exc:
            raise Refuse("SELF_REVIEW_JSON_INVALID") from exc
        if not isinstance(self_packet, dict) or set(self_packet) != SELF_KEYS:
            raise Refuse("SELF_REVIEW_SCHEMA_INVALID")
        if self_packet["reviewer"] != "ChatGPT" or self_packet["verdict"] != "PASS_SELF_REVIEW":
            raise Refuse("SELF_REVIEW_NOT_PASS")
        if self_packet["sourceSha"] != sha:
            raise Refuse("STALE_REVIEW_SHA")
        reviewed = self_packet["reviewedPaths"]
        if (not isinstance(reviewed, list) or any(not _path_ok(p) for p in reviewed)
                or set(reviewed) != set(paths) or len(reviewed) != len(paths)):
            raise Refuse("REVIEW_PATHS_DO_NOT_MATCH_DIFF")
        if sensitive and not _distinct_current_human_approval(reviews, author, sha):
            raise Refuse("SENSITIVE_DISTINCT_GITHUB_REVIEW_REQUIRED")
        return {"decision": "PASS_SELF_REVIEW_DECLARATION_ONLY", "sensitive": sensitive,
                "selfReviewDeclared": True}
    packet = _receipt(body)
    if packet.get("evidenceType") == MANUAL_EVIDENCE_TYPE:
        return _manual_openclaw_source_evidence(
            packet, data, paths, reviews, author, sha
        )
    if data["draft"]:
        raise Refuse("DRAFT_IS_NOT_REVIEWED_FOR_MERGE")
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
        "reviewerProvenanceVerified": bool(result.get("reviewerProvenanceVerified", False)),
        "reviewerSignatureVerified": bool(result.get("reviewerSignatureVerified", False)),
        "ownerDesignApprovalRecorded": False,
        "releaseAuthorized": False,
        "workerDispatchAuthorized": False,
        "prodAuthorized": False,
        "branchProtectionExternallyRequired": True,
        "manualEvidenceSelfAsserted": bool(result.get("manualEvidenceSelfAsserted", False)),
    }, separators=(",", ":"), sort_keys=True))
    return exit_code


if __name__ == "__main__":
    raise SystemExit(main())
