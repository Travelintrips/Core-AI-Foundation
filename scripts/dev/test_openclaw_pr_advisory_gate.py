"""Negative, offline, no-network tests of the advisory PR evidence gate."""
from __future__ import annotations

import importlib.util
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

SOURCE = Path(__file__).with_name("openclaw_pr_advisory_gate.py")
spec = importlib.util.spec_from_file_location("openclaw_pr_gate", SOURCE)
assert spec and spec.loader
gate = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = gate
spec.loader.exec_module(gate)

SHA = "a" * 40
RUN = "e9368000-7777-4444-a111-123456789abc"
SOURCE_FILE = "artifacts/api-server/src/services/codingOrchestratorService.ts"
SENSITIVE_FILE = "artifacts/api-server/src/services/engineeringStage2ReviewAttestation.ts"


def make_review(*, login="approved-reviewer", user_type="User",
                state="APPROVED", sha=SHA, when="2026-12-06T10:10:10Z",
                association="COLLABORATOR"):
    return {
        "login": login,
        "userType": user_type,
        "authorAssociation": association,
        "state": state,
        "commitId": sha,
        "submittedAt": when,
    }


def packet(*, sha=SHA, paths=None, verdict="PASS_ADVISORY_SOURCE_ONLY"):
    return {
        "reviewerAgent": "cst-engineering-reviewer",
        "executorAgent": "gpt02-dev",
        "sourceSha": sha,
        "runId": RUN,
        "verdict": verdict,
        "reviewedPaths": paths or [SOURCE_FILE],
    }


def comment(data):
    return "<!-- CST_OPENCLAW_REVIEW_V1\n" + json.dumps(data) + "\n-->"


def sample(*, paths=None, review=None, author="Travelintrips", draft=False):
    selected = paths or [SOURCE_FILE]
    return {
        "headSha": SHA,
        "baseRef": "develop",
        "authorLogin": author,
        "draft": draft,
        "files": selected,
        "reviews": review or [],
        "body": comment(packet(paths=selected)),
    }


def fail(data, fragment):
    try:
        gate.check(data)
    except gate.Refuse as exc:
        assert fragment in str(exc), f"expected {fragment}, got {exc}"
        return
    raise AssertionError(f"expected refusal {fragment}")


class AdvisoryGateTests(unittest.TestCase):
    def test_valid_advisory_is_not_cryptographic(self):
        result = gate.check(sample())
        self.assertEqual(result["decision"], "PASS_ADVISORY_PACKET_FORMAT_ONLY")
        self.assertFalse(result["sensitive"])

    def test_sensitive_requires_distinct_human_review(self):
        d = sample(paths=[SENSITIVE_FILE])
        fail(d, "SENSITIVE_DISTINCT_GITHUB_REVIEW_REQUIRED")
        d["reviews"] = [make_review()]
        self.assertTrue(gate.check(d)["sensitive"])

    def test_sensitive_owner_review_can_approve_bot_authored_pr(self):
        d = sample(paths=[SENSITIVE_FILE], author="ci-author-bot")
        d["reviews"] = [make_review(login="Travelintrips")]
        self.assertTrue(gate.check(d)["sensitive"])

    def test_official_github_actions_bot_author_with_owner_review(self):
        d = sample(paths=[SENSITIVE_FILE], author="github-actions[bot]")
        d["reviews"] = [make_review(login="Travelintrips", association="OWNER")]
        self.assertTrue(gate.check(d)["sensitive"])

    def test_untrusted_bracketed_bot_author_denied(self):
        d = sample(author="attacker[bot]")
        fail(d, "PR_AUTHOR_INVALID")

    def test_untrusted_github_review_association_denied(self):
        d = sample(paths=[SENSITIVE_FILE])
        d["reviews"] = [make_review()]
        d["reviews"][0]["authorAssociation"] = "NONE"
        fail(d, "SENSITIVE_DISTINCT_GITHUB_REVIEW_REQUIRED")

    def test_review_checker_workflow_never_skips_and_pins_trusted_source(self):
        source = Path(__file__).resolve().parents[2]
        workflow = (source / ".github/workflows/cst-openclaw-advisory-review.yml").read_text()
        self.assertNotIn("if: github.event.pull_request.draft == false", workflow)
        self.assertIn("ref: 8e655d92167a96eb011d808a368d01081151294e", workflow)
        self.assertIn("persist-credentials: false", workflow)

    def test_self_review_is_not_approval(self):
        d = sample(paths=[SENSITIVE_FILE])
        d["reviews"] = [make_review(login="Travelintrips")]
        fail(d, "SENSITIVE_DISTINCT_GITHUB_REVIEW_REQUIRED")

    def test_github_bot_commented_review_does_not_block_valid_owner_review(self):
        d = sample(paths=[SENSITIVE_FILE], author="github-actions[bot]")
        bot = make_review(login="chatgpt-codex-connector[bot]", user_type="Bot",
                          association="NONE", state="COMMENTED")
        d["reviews"] = [bot, make_review(login="Travelintrips", association="OWNER")]
        self.assertTrue(gate.check(d)["sensitive"])

    def test_github_bot_comment_alone_cannot_approve_sensitive_change(self):
        d = sample(paths=[SENSITIVE_FILE], author="github-actions[bot]")
        d["reviews"] = [make_review(login="chatgpt-codex-connector[bot]", user_type="Bot",
                                     association="NONE", state="COMMENTED")]
        fail(d, "SENSITIVE_DISTINCT_GITHUB_REVIEW_REQUIRED")

    def test_bot_suffix_is_not_accepted_for_human_review_login(self):
        d = sample(paths=[SENSITIVE_FILE], author="github-actions[bot]")
        d["reviews"] = [make_review(login="chatgpt-codex-connector[bot]",
                                     user_type="User", association="OWNER")]
        fail(d, "GITHUB_REVIEW_LOGIN_INVALID")

    def test_bot_review_is_not_human(self):
        d = sample(paths=[SENSITIVE_FILE])
        d["reviews"] = [make_review(user_type="Bot")]
        fail(d, "SENSITIVE_DISTINCT_GITHUB_REVIEW_REQUIRED")

    def test_old_sha_review_is_not_current(self):
        d = sample(paths=[SENSITIVE_FILE])
        d["reviews"] = [make_review(sha="b" * 40)]
        fail(d, "SENSITIVE_DISTINCT_GITHUB_REVIEW_REQUIRED")

    def test_latest_changes_requested_revokes_old_approval(self):
        d = sample(paths=[SENSITIVE_FILE])
        d["reviews"] = [
            make_review(when="2026-12-06T10:00:00Z"),
            make_review(state="CHANGES_REQUESTED", when="2026-12-06T11:00:00Z"),
        ]
        fail(d, "SENSITIVE_DISTINCT_GITHUB_REVIEW_REQUIRED")

    def test_latest_dismissal_revokes_old_approval(self):
        d = sample(paths=[SENSITIVE_FILE])
        d["reviews"] = [
            make_review(when="2026-12-06T10:00:00Z"),
            make_review(state="DISMISSED", when="2026-12-06T11:00:00Z"),
        ]
        fail(d, "SENSITIVE_DISTINCT_GITHUB_REVIEW_REQUIRED")

    def test_review_order_is_not_trusted_as_latest(self):
        d = sample(paths=[SENSITIVE_FILE])
        d["reviews"] = [
            make_review(state="CHANGES_REQUESTED", when="2026-12-06T11:00:00Z"),
            make_review(when="2026-12-06T10:00:00Z"),
        ]
        fail(d, "SENSITIVE_DISTINCT_GITHUB_REVIEW_REQUIRED")

    def test_malformed_review_schema(self):
        d = sample(paths=[SENSITIVE_FILE])
        d["reviews"] = [{"state": "APPROVED"}]
        fail(d, "GITHUB_REVIEW_SCHEMA_INVALID")

    def test_missing_evidence_denies_code_change(self):
        d = sample()
        d["body"] = ""
        fail(d, "MISSING_OR_DUPLICATED_OPENCLAW_RECEIPT")

    def test_duplicate_markers_denied(self):
        d = sample()
        d["body"] += d["body"]
        fail(d, "MISSING_OR_DUPLICATED_OPENCLAW_RECEIPT")

    def test_invalid_json_fails(self):
        d = sample()
        d["body"] = "<!-- CST_OPENCLAW_REVIEW_V1\n{broken\n-->"
        fail(d, "OPENCLAW_RECEIPT_JSON_INVALID")

    def test_duplicate_json_field_denied(self):
        d = sample()
        d["body"] = '<!-- CST_OPENCLAW_REVIEW_V1\n{"x":1,"x":2}\n-->'
        fail(d, "OPENCLAW_RECEIPT_JSON_INVALID")

    def test_extra_claims_do_not_grant_owner_approval(self):
        d = sample()
        extra = packet()
        extra["ownerApprovalRecorded"] = True
        d["body"] = comment(extra)
        fail(d, "OPENCLAW_RECEIPT_SCHEMA_INVALID")

    def test_other_reviewer_agent_denied(self):
        d = sample()
        extra = packet()
        extra["reviewerAgent"] = "gpt02-dev"
        d["body"] = comment(extra)
        fail(d, "WRONG_REVIEW_AGENT")

    def test_same_executor_denied(self):
        d = sample()
        extra = packet()
        extra["executorAgent"] = "cst-engineering-reviewer"
        d["body"] = comment(extra)
        fail(d, "WRONG_EXECUTOR_AGENT")

    def test_stale_advisory_sha_denied(self):
        d = sample()
        d["body"] = comment(packet(sha="b" * 40))
        fail(d, "STALE_REVIEW_SHA")

    def test_revise_not_a_pass(self):
        d = sample()
        d["body"] = comment(packet(verdict="REVISE"))
        fail(d, "OPENCLAW_NOT_PASS_ADVISORY")

    def test_pass_that_claims_signed_approval_not_accepted(self):
        d = sample()
        d["body"] = comment(packet(verdict="APPROVED"))
        fail(d, "OPENCLAW_NOT_PASS_ADVISORY")

    def test_unknown_run_id_denied(self):
        d = sample()
        extra = packet()
        extra["runId"] = "not-verified"
        d["body"] = comment(extra)
        fail(d, "OPENCLAW_RUN_ID_INVALID")

    def test_missing_reviewed_file_denied(self):
        d = sample(paths=[SOURCE_FILE, "artifacts/api-server/src/services/codingCriticalApprovalService.ts"])
        d["body"] = comment(packet(paths=[SOURCE_FILE]))
        fail(d, "REVIEW_PATHS_DO_NOT_MATCH_DIFF")

    def test_extra_reviewed_file_denied(self):
        d = sample()
        d["body"] = comment(packet(paths=[SOURCE_FILE, "scripts/other-file.py"]))
        fail(d, "REVIEW_PATHS_DO_NOT_MATCH_DIFF")

    def test_duplicate_reviewed_file_denied(self):
        d = sample()
        d["body"] = comment(packet(paths=[SOURCE_FILE, SOURCE_FILE]))
        fail(d, "REVIEW_PATHS_DO_NOT_MATCH_DIFF")

    def test_empty_diff_denied(self):
        d = sample()
        d["files"] = []
        fail(d, "PR_FILES_INCOMPLETE_OR_OVERSIZED")

    def test_large_diff_denied(self):
        d = sample()
        d["files"] = ["src/file" + str(i) + ".ts" for i in range(501)]
        fail(d, "PR_FILES_INCOMPLETE_OR_OVERSIZED")

    def test_malformed_or_duplicate_git_paths_denied(self):
        for paths in ([SOURCE_FILE, SOURCE_FILE], ["../bad"], ["C:\\bad"], ["/absolute"]):
            with self.subTest(paths=paths):
                d = sample()
                d["files"] = paths
                fail(d, "PR_CHANGED_PATHS_INVALID")

    def test_wrong_branch_or_draft_denied(self):
        d = sample()
        d["baseRef"] = "production"
        fail(d, "PR_TARGET_BRANCH_UNSUPPORTED")
        d = sample(draft=True)
        fail(d, "DRAFT_IS_NOT_REVIEWED_FOR_MERGE")

    def test_sensitive_workflow_with_markdown_suffix_is_not_docs_only(self):
        d = sample(paths=[".github/workflows/openclaw-review.md"])
        fail(d, "SENSITIVE_DISTINCT_GITHUB_REVIEW_REQUIRED")

    def test_docs_only_non_sensitive_does_not_require_advisory(self):
        d = sample(paths=["docs/README.md", "docs/notes.txt"])
        d["body"] = ""
        self.assertEqual(gate.check(d)["decision"], "PASS_DOCS_ONLY")

    def test_missing_or_unknown_context_is_no_go(self):
        d = sample()
        del d["authorLogin"]
        fail(d, "PR_CONTEXT_SCHEMA_INVALID")
        d = sample()
        d["ownerApproved"] = True
        fail(d, "PR_CONTEXT_SCHEMA_INVALID")

    def test_security_named_files_are_sensitive(self):
        for item in (
            "src/auth.ts", "src/security-policy.md", "src/oauth_helper.py",
            "src/migrations_2026.sql", "packages/service/deploy.yml",
            "scripts/dev/openclaw_pr_advisory_gate.py",
            "scripts/dev/test_openclaw_pr_advisory_gate.py",
        ):
            with self.subTest(path=item):
                d = sample(paths=[item])
                fail(d, "SENSITIVE_DISTINCT_GITHUB_REVIEW_REQUIRED")

    def test_malformed_or_impossible_review_dates_denied(self):
        for stamp in ("2050-99-99T12:00:00Z", "not-a-date", "2026-12-06T10:00:00+00:00"):
            with self.subTest(stamp=stamp):
                d = sample(paths=[SENSITIVE_FILE])
                d["reviews"] = [make_review(when=stamp)]
                fail(d, "GITHUB_REVIEW_DATE_INVALID")

    def test_cli_never_reports_owner_or_release_authorization(self):
        with tempfile.TemporaryDirectory() as tmp:
            infile = Path(tmp) / "pr.json"
            infile.write_text(json.dumps(sample()), encoding="utf-8")
            out = subprocess.run(
                [sys.executable, "-B", str(SOURCE), "--input", str(infile)],
                capture_output=True, text=True, check=False,
            )
            self.assertEqual(out.returncode, 0, out.stderr)
            result = json.loads(out.stdout)
            self.assertFalse(result["ownerDesignApprovalRecorded"])
            self.assertFalse(result["releaseAuthorized"])
            self.assertFalse(result["reviewerSignatureVerified"])
            self.assertFalse(result["reviewerProvenanceVerified"])
            self.assertTrue(result["branchProtectionExternallyRequired"])

    def test_cli_invalid_evidence_exits_nonzero(self):
        with tempfile.TemporaryDirectory() as tmp:
            infile = Path(tmp) / "pr.json"
            invalid = sample()
            invalid["body"] = ""
            infile.write_text(json.dumps(invalid), encoding="utf-8")
            out = subprocess.run(
                [sys.executable, "-B", str(SOURCE), "--input", str(infile)],
                capture_output=True, text=True, check=False,
            )
            self.assertEqual(out.returncode, 2)
            self.assertEqual(json.loads(out.stdout)["decision"], "NO_GO")


if __name__ == "__main__":
    unittest.main()
