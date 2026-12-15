#!/usr/bin/env python3
"""Fail-closed Github compare gate for isolated DEV source-only releases.

A verified pure Windows GPT02 source change may skip a no-op VPS DEV
container restart. This module NEVER grants dispatch/production deploy.
"""
import argparse
import json
import os
import re
import subprocess
import sys
from pathlib import Path
from urllib.request import Request, urlopen

REPO = "Travelintrips/Core-AI-Foundation"
API = "https://api.github.com/repos/" + REPO + "/compare/"
SHA = re.compile(r"^[a-f0-9]{40}$")
WINDOWS_SOURCE = "scripts/windows/ai-core/"
SAFE_EXACT = frozenset((
    ".github/workflows/gpt02-dell-canonical-dev-backport.yml",
    ".github/workflows/hostinger-dev-deploy.yml",
    "scripts/vps/dev_ci_watcher.py",
    "scripts/vps/dev_source_only_release_gate.py",
    "scripts/vps/test_dev_source_only_release_gate.py",
    "scripts/vps/test_dev_ci_watcher_source_only.py",
    # Issue1947 signed evidence INSPECTION ONLY: never lifts OTP/Stage2 holds
    # or grants shared-container release. Exact files; not directory prefixes.
    ".github/workflows/verify-issue1947-signed-source-evidence.yml",
    "scripts/vps/issue1947_dev_release_authorization.py",
    "scripts/vps/test_issue1947_dev_release_authorization.py",
    "scripts/vps/test_issue1947_release_gate_integration.py",
))
SAFE_STATUSES = frozenset(("added", "modified", "removed"))
DECISION_SKIP = "SKIP_DEV_RESTART"
DECISION_RELEASE = "NORMAL_DEV_RELEASE"
DECISION_BLOCK = "BLOCK_UNVERIFIED"

# Issue1947 Owner OTP is currently a source/isolated QA success but NOT
# a live credential-authenticated, V2/V3-migrated or Owner-approved release.
# A merge into develop must NOT silently turn these files into a whole-image
# DEV release that also promotes unrelated GPT02/B001 changes.
# This denylist is intentionally static; changing the status requires a
# separately reviewed, explicit release gate and its own protected QA.
OWNER_OTP_HOLD_EXACT = frozenset((
    "artifacts/api-server/src/services/engineeringOwnerSession.ts",
    "artifacts/api-server/src/services/engineeringOwnerOtpStrictCookie.ts",
    # The standalone-only regression accompanies the shared app mount removal.
    # Until credential auth and Owner release are verified, a mixed patch
    # containing this gate must NOT restart/push the shared GPT02/B001 image.
    "artifacts/api-server/src/__tests__/engineeringOwnerOtpStandaloneMountIsolation.test.ts",
))
OWNER_OTP_HOLD_PREFIXES = (
    "artifacts/api-server/src/engineering-owner-otp",
    "artifacts/api-server/src/routes/engineering-owner-otp",
    "artifacts/api-server/src/services/engineeringOwnerOtp",
    "artifacts/api-server/scripts/security/engineering-owner-otp",
    ".github/workflows/cst-dev-owner-otp",
    ".github/workflows/cst-dev-issue1947",
)


def is_held_owner_otp_path(name):
    """Match one bounded OTP filename family, not similarly named suffixes."""
    if not valid_git_path(name):
        return False
    if name in OWNER_OTP_HOLD_EXACT:
        return True
    for prefix in OWNER_OTP_HOLD_PREFIXES:
        if not name.startswith(prefix):
            continue
        suffix = name[len(prefix):]
        if suffix and (
            suffix[0] in ".-/" or
            (prefix.endswith("engineeringOwnerOtp") and suffix[0].isupper())
        ):
            return True
    return False


# Issue1947 Stage2 P1 is source-merged but not a live authorized design
# decision service. A future comparison containing only Stage2 files must
# still block a shared DEV image release; a nonempty source-only QA diff is
# never an authenticated reviewer signature or Owner release authorization.
# This is a separate hold from historical engineeringOwnerOtp routes.
STAGE2_REVIEW_HOLD_PREFIXES = (
    "artifacts/api-server/src/engineering-stage2-design",
    "artifacts/api-server/src/routes/engineering-stage2-design",
    "artifacts/api-server/src/services/engineeringStage2",
    "artifacts/api-server/src/services/__tests__/engineeringStage2",
    "artifacts/api-server/src/__tests__/engineeringStage2",
    "artifacts/api-server/scripts/security/stage2-p1-design-otp",
    ".github/workflows/cst-dev-stage2",
)


def is_held_stage2_review_path(name):
    """Match Stage2 P1 source, SQL and tests without similarly named siblings."""
    if not valid_git_path(name):
        return False
    for prefix in STAGE2_REVIEW_HOLD_PREFIXES:
        if not name.startswith(prefix):
            continue
        suffix = name[len(prefix):]
        # JS/TS camel-case Stage2 components and tested filename families.
        if suffix and (suffix[0] in ".-/" or (
            prefix.endswith("engineeringStage2") and suffix[0].isupper()
        )):
            return True
    return False


class ComparisonError(ValueError):
    pass


def canonical_sha(value):
    if not isinstance(value, str) or not SHA.fullmatch(value):
        raise ComparisonError("invalid exact commit SHA")
    return value


def valid_git_path(name):
    if not isinstance(name, str) or not name:
        return False
    if chr(92) in name or chr(0) in name:
        return False
    if name.startswith("/") or name.endswith("/"):
        return False
    return not any(part in ("", ".", "..") for part in name.split("/"))


def safe_path(name):
    return valid_git_path(name) and (name.startswith(WINDOWS_SOURCE) or name in SAFE_EXACT)


def verdict(decision, reason, count=0):
    return {
        "scope": "CST_DEV_SOURCE_ONLY_RELEASE_GATE_V1",
        "decision": decision, "reason": reason,
        "changed_file_count": count,
        "prod_permitted": False,
        "worker_dispatch_permitted": False,
        "changes_made": False,
    }


def _complete_files(base, target, commits, sample):
    """Verify a full Git checkout against the capped Compare response."""
    def git(*args):
        try:
            return subprocess.check_output(
                ["git", "--no-replace-objects", *args], stderr=subprocess.DEVNULL,
                timeout=20,
            )
        except (OSError, subprocess.SubprocessError) as exc:
            raise ComparisonError("Git evidence unavailable") from exc

    if (git("rev-parse", "HEAD").strip() != target.encode() or
            git("rev-parse", "--is-shallow-repository").strip() != b"false"):
        raise ComparisonError("full checkout of exact target required")
    git("merge-base", "--is-ancestor", base, target)
    expected = sorted(canonical_sha(c.get("sha")) for c in commits)
    actual = git("rev-list", "--max-count=251", base + ".." + target).decode().splitlines()
    if sorted(actual) != expected:
        raise ComparisonError("Git and Compare commit histories differ")

    raw = git("diff-tree", "--no-commit-id", "--name-status", "--no-renames",
              "--no-ext-diff", "--ignore-submodules=none", "-r", "-z", base, target, "--")
    fields = raw.decode("utf-8").split("\0")
    if fields.pop() or len(fields) % 2 or len(fields) < 600:
        raise ComparisonError("incomplete Git file list")
    kinds = {"A": "added", "M": "modified", "D": "removed"}
    files = {}
    for code, name in zip(fields[::2], fields[1::2]):
        if code not in kinds or name in files:
            raise ComparisonError("unsupported or duplicate Git change")
        files[name] = kinds[code]
    # Do not infer rename status from a partial list.
    if "added" in files.values() and "removed" in files.values():
        raise ComparisonError("possible rename in large comparison")
    matched = set()
    for entry in sample:
        if not isinstance(entry, dict):
            raise ComparisonError("invalid Compare entry")
        name = entry.get("filename")
        if (not valid_git_path(name) or name in matched or name not in files
                or files[name] != entry.get("status") or entry.get("previous_filename")):
            raise ComparisonError("Git and Compare file evidence differ")
        matched.add(name)
    return [{"filename": name, "status": kind} for name, kind in files.items()]


def classify_compare(data, base_sha, target_sha, *, verify_checkout=False):
    """Classify a complete GitHub Compare payload; never infer missing files."""
    base_sha, target_sha = canonical_sha(base_sha), canonical_sha(target_sha)
    if base_sha == target_sha:
        return verdict(DECISION_SKIP, "DEV_ALREADY_AT_EXACT_SHA")
    if not isinstance(data, dict):
        raise ComparisonError("compare result unavailable")
    base = data.get("base_commit")
    ancestor = data.get("merge_base_commit")
    commits = data.get("commits")
    # GitHub REST compare endpoint returns base_commit, merge_base_commit and
    # commits[-1] as head. It does NOT have a "head_commit" member.
    if (not isinstance(base, dict) or not isinstance(ancestor, dict) or
            not isinstance(commits, list) or not commits or
            not all(isinstance(commit, dict) for commit in commits)):
        raise ComparisonError("missing Git ancestry evidence")
    if (base.get("sha") != base_sha or commits[-1].get("sha") != target_sha or
            ancestor.get("sha") != base_sha):
        raise ComparisonError("comparison not pinned to deployed SHA")
    status = data.get("status")
    ahead, behind = data.get("ahead_by"), data.get("behind_by")
    if (status != "ahead" or type(ahead) is not int or ahead < 1 or
            type(behind) is not int or behind != 0):
        raise ComparisonError("target not a strict descendant of deployed SHA")
    files = data.get("files")
    if not isinstance(files, list) or not 1 <= len(files) <= 300 or (len(files) == 300 and not verify_checkout):
        raise ComparisonError("missing or potentially truncated file list")
    if type(data.get("total_commits")) is not int or not 1 <= data["total_commits"] <= 250:
        raise ComparisonError("missing or truncated commit history")
    if data["total_commits"] != ahead or len(commits) != ahead:
        raise ComparisonError("incomplete compare commit list")
    if len(files) == 300:
        files = _complete_files(base_sha, target_sha, commits, files)
    result = _classify_files(files)
    if "held_files" in result:
        result.update(baseline_sha=base_sha, target_sha=target_sha)
    return result


def _classify_files(files):
    seen = set()
    app_changes = []
    held_owner_otp_changes = []
    held_stage2_review_changes = []
    for entry in files:
        if not isinstance(entry, dict):
            raise ComparisonError("invalid changed-file entry")
        name, kind = entry.get("filename"), entry.get("status")
        if not valid_git_path(name):
            raise ComparisonError("invalid Git file path")
        if name.casefold() in seen:
            raise ComparisonError("duplicate case-insensitive path")
        seen.add(name.casefold())
        if kind not in SAFE_STATUSES or entry.get("previous_filename"):
            raise ComparisonError("unsupported/renamed path status")
        if is_held_owner_otp_path(name):
            held_owner_otp_changes.append(name)
        if is_held_stage2_review_path(name):
            held_stage2_review_changes.append(name)
        if not safe_path(name):
            app_changes.append(name)
    # Security gate is before the ordinary NORMAL_DEV_RELEASE classifier.
    # One held file in a mixed change set must block promotion of the entire
    # image, not merely the OTP route.
    if held_owner_otp_changes or held_stage2_review_changes:
        # Preserve the primary reason for existing consumers. Both holds
        # matter to reviewers even when OTP takes precedence.
        reason = ("ISSUE1947_OWNER_OTP_RELEASE_AUTH_UNVERIFIED" if held_owner_otp_changes
                  else "ISSUE1947_STAGE2_REVIEW_RELEASE_AUTH_UNVERIFIED")
        result = verdict(DECISION_BLOCK, reason, len(files))
        result["held_files"] = {
            "owner_otp": len(held_owner_otp_changes),
            "stage2_review": len(held_stage2_review_changes),
        }
        return result
    if app_changes:
        return verdict(DECISION_RELEASE, "APPLICATION_OR_UNLISTED_CHANGE_PRESENT", len(files))
    return verdict(DECISION_SKIP, "ONLY_ALLOWLISTED_WINDOWS_DEV_SOURCE_CHANGED", len(files))


def valid_compare_bearer_token(value):
    """Validate a bounded RFC 6750 bearer header value without disclosure."""
    return (type(value) is str and 10 <= len(value) <= 8192 and
            re.fullmatch(r"[A-Za-z0-9._~+/-]+=*", value) is not None)


def compare_remote(base_sha, target_sha, timeout=12):
    base_sha, target_sha = canonical_sha(base_sha), canonical_sha(target_sha)
    if base_sha == target_sha:
        return verdict(DECISION_SKIP, "DEV_ALREADY_AT_EXACT_SHA")
    url = API + base_sha + "..." + target_sha
    headers = {
        "User-Agent": "CST-VPS-DEV-Source-Only-Gate/1.0",
        "Accept": "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
    }
    # GitHub Actions uses its short-lived, read-scoped job credential for
    # Compare. The VPS read-only probe still works without an auth variable.
    # Never print, journal or persist the credential.
    token = os.environ.get("GITHUB_COMPARE_TOKEN", "")
    if os.environ.get("GITHUB_ACTIONS") == "true" and not token:
        raise ComparisonError("GitHub Actions Compare credential unavailable")
    if token:
        # RFC 6750 section 2.1 b64token also permits ".", "~", "+", "/"
        # and trailing "=" padding. CI credentials may exceed 512 bytes.
        # Keep the ASCII header bounded; reject whitespace, controls,
        # colon and interior "=" without printing any token bytes.
        if not valid_compare_bearer_token(token):
            raise ComparisonError("invalid GitHub Compare auth configuration")
        headers["Authorization"] = "Bearer " + token
    req = Request(url, headers=headers)
    with urlopen(req, timeout=timeout) as response:
        if response.status != 200:
            raise ComparisonError("GitHub Compare was not HTTP 200")
        raw = response.read(4 * 1024 * 1024 + 1)
        if len(raw) > 4 * 1024 * 1024:
            raise ComparisonError("compare response exceeded bounded size")
    return classify_compare(
        json.loads(raw), base_sha, target_sha,
        verify_checkout=os.environ.get("CST_VERIFY_DEV_CHECKOUT") == "true",
    )


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--baseline-sha", required=True)
    parser.add_argument("--target-sha", required=True)
    parser.add_argument("--compare-json-file", type=Path, help="offline contract test only")
    # Signed-grant inspection is diagnostic-only until an independently
    # reviewed infrastructure authority and deployment admission exist.
    # It NEVER changes BLOCK_UNVERIFIED to NORMAL_DEV_RELEASE.
    parser.add_argument("--release-grant-file", type=Path)
    parser.add_argument("--release-signature-file", type=Path)
    parser.add_argument("--release-public-key-file", type=Path)
    parser.add_argument("--owner-receipt-sha256")
    options = parser.parse_args()
    try:
        if options.compare_json_file:
            body = json.loads(options.compare_json_file.read_text(encoding="utf-8"))
            result = classify_compare(body, options.baseline_sha, options.target_sha)
        else:
            result = compare_remote(options.baseline_sha, options.target_sha)
    except (ComparisonError, OSError, ValueError, TypeError, KeyError) as exc:
        result = verdict(DECISION_BLOCK, str(exc)[:110])
    # Optional inspection may show a signed grant matches the SHA and intent,
    # but cannot attest the public-key custodian or grant deployment access.
    # Keep the original classification unmodified, even on inspection PASS.
    grant_parts = (options.release_grant_file, options.release_signature_file,
                   options.release_public_key_file, options.owner_receipt_sha256)
    if any(part is not None for part in grant_parts):
        result["release_grant_evidence"] = "NO_GO"
        if all(part is not None for part in grant_parts):
            try:
                from issue1947_dev_release_authorization import verify_release_grant
                grant_file, signature_file, public_key_file, receipt_sha = grant_parts
                if (grant_file.is_symlink() or signature_file.is_symlink()
                        or public_key_file.is_symlink()):
                    raise ComparisonError("symlink grant evidence denied")
                grant = verify_release_grant(
                    payload_bytes=grant_file.read_bytes(),
                    signature_b64url=signature_file.read_text(encoding="ascii").strip(),
                    pinned_public_key=public_key_file.read_bytes(),
                    target_source_sha=options.target_sha,
                    current_baseline_sha=options.baseline_sha,
                    owner_intent_receipt_sha256=receipt_sha)
                if grant["verified"] is True:
                    result["release_grant_evidence"] = "SIGNATURE_VALID_SOURCE_ONLY"
            except Exception:
                # Never expose receipts, keys, signatures or path information.
                result["release_grant_evidence"] = "NO_GO"
    print(json.dumps(result, sort_keys=True))
    if result["decision"] == DECISION_BLOCK:
        raise SystemExit(2)


if __name__ == "__main__":
    main()
