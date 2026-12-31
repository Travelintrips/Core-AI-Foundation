"""Negative, offline, no-network tests of the advisory PR evidence gate."""
from __future__ import annotations

import importlib.util
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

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
BASE_SHA = "b" * 40
MANUAL_HEAD_SHA = "c" * 40
MANUAL_SOURCE_SHA = "4e44241606c4fe21647d67497eff1f4101f36784"
MANUAL_BASE_SHA = "ae8866bb57029c7990b0bba74ce490fc914ebbda"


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
        "baseSha": BASE_SHA,
        "commits": [SHA],
        "baseRef": "develop",
        "authorLogin": author,
        "draft": draft,
        "files": selected,
        "reviews": review or [],
        "body": comment(packet(paths=selected)),
    }


MANUAL_REVIEWED_PATHS = [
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
]
MANUAL_UNREVIEWED_PATHS = [
    ".github/workflows/cst-openclaw-advisory-review.yml",
    "scripts/dev/openclaw_pr_advisory_gate.py",
    "scripts/dev/test_openclaw_pr_advisory_gate.py",
]

def manual_packet():
    return {
        "evidenceType": "MANUAL_OPENCLAW_SOURCE_ONLY_V1",
        "runner": "existing_pinned_cst_openclaw_manual_dev_launcher",
        "provider": "openai",
        "model": "gpt-4o-mini",
        "sourceSha": MANUAL_SOURCE_SHA,
        "baseSha": MANUAL_BASE_SHA,
        "sourceDiffSha256": "cdc7ecac4911ec777e68ac942e08c70d749e1cf4cc0e15fb087ae4064db4ee40",
        "sourceDiffBytes": 55846,
        "promptSha256": "8abaa08f2d0c6e92dab257a9565b7580251b0fcfd625c7650d567f9a03900b23",
        "promptBytes": 58371,
        "responseSha256": "96a3fd371548f3cf1accb78e01d61dd6bd717d0610be61ae02b9c27da23b4355",
        "sessionId": "fd544b36-38f6-4dad-9c07-4f951265edfa",
        "requestId": "85eb61262fd049419f59410c9a8285ce",
        "reviewedAtUtc": "2026-12-10T11:34:48.206147+00:00",
        "verdict": "PASS_SOURCE_ONLY",
        "findings": [],
        "reviewedPaths": MANUAL_REVIEWED_PATHS,
        "unreviewedPaths": MANUAL_UNREVIEWED_PATHS,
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

def manual_sample(*, approval=True, draft=True):
    current_files = MANUAL_REVIEWED_PATHS + MANUAL_UNREVIEWED_PATHS
    reviews = [make_review(login="bizportal", sha=MANUAL_HEAD_SHA)] if approval else []
    return {
        "headSha": MANUAL_HEAD_SHA,
        "baseSha": MANUAL_BASE_SHA,
        "commits": [MANUAL_SOURCE_SHA, MANUAL_HEAD_SHA],
        "baseRef": "develop",
        "authorLogin": "Travelintrips",
        "draft": draft,
        "body": comment(manual_packet()),
        "files": current_files,
        "reviews": reviews,
    }


def fail(data, fragment):
    try:
        gate.check(data)
    except gate.Refuse as exc:
        assert fragment in str(exc), f"expected {fragment}, got {exc}"
        return
    raise AssertionError(f"expected refusal {fragment}")


class AdvisoryGateTests(unittest.TestCase):
    def self_review(self, paths=None, **overrides):
        d = sample(paths=paths)
        packet = {"reviewer": "ChatGPT", "sourceSha": SHA,
                  "verdict": "PASS_SELF_REVIEW", "reviewedPaths": d["files"]}
        packet.update(overrides)
        d["body"] = "<!-- CST_CHATGPT_SELF_REVIEW_V1\n" + json.dumps(packet) + "\n-->"
        return d

    def test_self_review_routine_no_openclaw(self):
        d = self.self_review()
        self.assertEqual(gate.check(d)["decision"], "PASS_SELF_REVIEW_DECLARATION_ONLY")

    def test_self_review_sensitive_needs_human_current_sha(self):
        for path in (SENSITIVE_FILE, "artifacts/api-server/src/routes/agent-runtime.ts",
                     "artifacts/ai-platform/src/lib/b00106ReviewerStatus.ts"):
            d = self.self_review([path])
            fail(d, "SENSITIVE_DISTINCT_GITHUB_REVIEW_REQUIRED")
            d["reviews"] = [make_review(sha="b" * 40)]
            fail(d, "SENSITIVE_DISTINCT_GITHUB_REVIEW_REQUIRED")
            d["reviews"] = [make_review(login=d["authorLogin"])]
            fail(d, "SENSITIVE_DISTINCT_GITHUB_REVIEW_REQUIRED")
            d["reviews"] = [make_review()]
            self.assertTrue(gate.check(d)["sensitive"])

    def test_self_review_rejects_invalid_or_stale_evidence(self):
        for kwargs, reason in (
            ({"sourceSha": "b" * 40}, "STALE_REVIEW_SHA"),
            ({"verdict": "REVISE"}, "SELF_REVIEW_NOT_PASS"),
            ({"reviewedPaths": []}, "REVIEW_PATHS_DO_NOT_MATCH_DIFF"),
            ({"releaseAuthorized": True}, "SELF_REVIEW_SCHEMA_INVALID"),
        ):
            fail(self.self_review(**kwargs), reason)

    def test_self_review_does_not_bypass_draft_or_prod(self):
        d = self.self_review()
        d["draft"] = True
        fail(d, "DRAFT_IS_NOT_REVIEWED_FOR_MERGE")
        d["draft"] = False
        d["baseRef"] = "main"
        fail(d, "SELF_REVIEW_DEV_ONLY")

    def test_self_review_cannot_mix_or_duplicate_receipts(self):
        d = self.self_review()
        d["body"] += comment(packet())
        fail(d, "SELF_REVIEW_AMBIGUOUS")
        d = self.self_review()
        d["body"] *= 2
        fail(d, "SELF_REVIEW_AMBIGUOUS")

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
        self.assertRegex(workflow, r"ref: [0-9a-f]{40}")
        self.assertIn("persist-credentials: false", workflow)

    def test_self_review_is_not_approval(self):
        d = sample(paths=[SENSITIVE_FILE])
        d["reviews"] = [make_review(login="Travelintrips")]
        fail(d, "SENSITIVE_DISTINCT_GITHUB_REVIEW_REQUIRED")

    def test_current_workflow_pins_trusted_checker_and_fetches_pr_ancestry(self):
        source = Path(__file__).resolve().parents[2]
        workflow = (source / ".github/workflows/cst-openclaw-advisory-review.yml").read_text()
        self.assertIn("ref: b3e19bb55e881f663ff085578d6c344f3e26cb7a", workflow)
        self.assertIn('run: test "$(git rev-parse HEAD)" = "b3e19bb55e881f663ff085578d6c344f3e26cb7a"', workflow)
        self.assertIn("github.rest.pulls.listCommits", workflow)
        self.assertIn("baseSha: current.base.sha", workflow)
        self.assertIn("commits: commits.map(commit => commit.sha)", workflow)
        self.assertIn("current.commits !== commits.length", workflow)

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


    def test_manual_openclaw_source_evidence_passes_on_draft_without_claiming_provenance(self):
        result = gate.check(manual_sample())
        self.assertEqual(result["decision"], "PASS_MANUAL_OPENCLAW_SOURCE_EVIDENCE_FORMAT_ONLY")
        self.assertTrue(result["manualEvidenceSelfAsserted"])
        self.assertEqual(result["manualReviewedPathCount"], 11)
        self.assertTrue(result["unreviewedPathsCoveredByCurrentHumanApproval"])

    def test_manual_openclaw_requires_current_head_human_approval(self):
        fail(manual_sample(approval=False), "SENSITIVE_DISTINCT_GITHUB_REVIEW_REQUIRED")

    def test_manual_openclaw_rejects_old_head_human_approval(self):
        d = manual_sample()
        d["reviews"] = [make_review(login="bizportal", sha=MANUAL_SOURCE_SHA)]
        fail(d, "SENSITIVE_DISTINCT_GITHUB_REVIEW_REQUIRED")

    def test_manual_openclaw_source_sha_must_be_in_pr_commit_history(self):
        d = manual_sample()
        d["commits"] = [MANUAL_HEAD_SHA]
        fail(d, "MANUAL_OPENCLAW_SOURCE_NOT_IN_CURRENT_PR_HISTORY")

    def test_manual_openclaw_base_sha_is_pinned(self):
        d = manual_sample()
        d["baseSha"] = "d" * 40
        fail(d, "MANUAL_OPENCLAW_BASE_SHA_MISMATCH")

    def test_manual_openclaw_pr_identity_is_pinned(self):
        d = manual_sample()
        d["baseRef"] = "main"
        fail(d, "MANUAL_OPENCLAW_PR_IDENTITY_MISMATCH")
        d = manual_sample()
        d["authorLogin"] = "another-author"
        fail(d, "MANUAL_OPENCLAW_PR_IDENTITY_MISMATCH")

    def test_manual_openclaw_diff_prompt_and_output_hashes_are_pinned(self):
        for key in ("sourceDiffSha256", "promptSha256", "responseSha256"):
            with self.subTest(key=key):
                d = manual_sample()
                packet_data = manual_packet()
                packet_data[key] = "0" * 64
                d["body"] = comment(packet_data)
                fail(d, "MANUAL_OPENCLAW_EVIDENCE_PIN_MISMATCH")

    def test_manual_openclaw_requires_exact_reviewed_and_unreviewed_path_sets(self):
        d = manual_sample()
        packet_data = manual_packet()
        packet_data["reviewedPaths"] = MANUAL_REVIEWED_PATHS[:-1]
        d["body"] = comment(packet_data)
        fail(d, "MANUAL_OPENCLAW_REVIEWED_PATHS_INVALID")
        d = manual_sample()
        packet_data = manual_packet()
        packet_data["unreviewedPaths"] = MANUAL_UNREVIEWED_PATHS[:-1]
        d["body"] = comment(packet_data)
        fail(d, "MANUAL_OPENCLAW_UNREVIEWED_PATHS_INVALID")

    def test_manual_openclaw_rejects_extra_pr_paths(self):
        d = manual_sample()
        d["files"] = d["files"] + ["src/another-sensitive.ts"]
        fail(d, "MANUAL_OPENCLAW_PATH_COVERAGE_MISMATCH")

    def test_manual_openclaw_rejects_retry_fallback_or_multiple_invocations(self):
        for key, value in (("launcherRetries", 1), ("fallbacks", ["secondary"]), ("invocationCount", 2)):
            with self.subTest(key=key):
                d = manual_sample()
                packet_data = manual_packet()
                packet_data[key] = value
                d["body"] = comment(packet_data)
                fail(d, "MANUAL_OPENCLAW_EVIDENCE_PIN_MISMATCH")

    def test_manual_openclaw_requires_ephemeral_container_cleanup(self):
        d = manual_sample()
        packet_data = manual_packet()
        packet_data["containerCleanupVerified"] = False
        d["body"] = comment(packet_data)
        fail(d, "MANUAL_OPENCLAW_EVIDENCE_PIN_MISMATCH")

    def test_manual_openclaw_evidence_survives_ready_transition(self):
        result = gate.check(manual_sample(draft=False))
        self.assertEqual(result["decision"], "PASS_MANUAL_OPENCLAW_SOURCE_EVIDENCE_FORMAT_ONLY")
        self.assertTrue(result["manualEvidenceSelfAsserted"])

    def test_manual_openclaw_still_requires_human_approval_when_ready(self):
        fail(manual_sample(approval=False, draft=False), "SENSITIVE_DISTINCT_GITHUB_REVIEW_REQUIRED")

    def test_manual_openclaw_cannot_claim_native_receipt_or_release_authority(self):
        for key in ("nativeGatewayNonceReceiptVerified", "reviewerProvenanceVerified",
                    "reviewerSignatureVerified", "releaseAuthorized", "ownerOtpIssued",
                    "workerDispatchAuthorized", "prodAuthorized", "billingVerified"):
            with self.subTest(key=key):
                d = manual_sample()
                packet_data = manual_packet()
                packet_data[key] = True
                d["body"] = comment(packet_data)
                fail(d, "MANUAL_OPENCLAW_EVIDENCE_PIN_MISMATCH")

    def test_manual_openclaw_cli_never_grants_release_or_provenance(self):
        with tempfile.TemporaryDirectory() as tmp:
            infile = Path(tmp) / "pr.json"
            infile.write_text(json.dumps(manual_sample()), encoding="utf-8")
            out = subprocess.run(
                [sys.executable, "-B", str(SOURCE), "--input", str(infile)],
                capture_output=True, text=True, check=False,
            )
            self.assertEqual(out.returncode, 0, out.stderr)
            result = json.loads(out.stdout)
            self.assertTrue(result["manualEvidenceSelfAsserted"])
            self.assertFalse(result["reviewerProvenanceVerified"])
            self.assertFalse(result["reviewerSignatureVerified"])
            self.assertFalse(result["releaseAuthorized"])
            self.assertFalse(result["ownerDesignApprovalRecorded"])
            self.assertFalse(result["prodAuthorized"])


    def test_deepseek_signed_receipt_delegates_to_pinned_verifier_and_requires_human_approval(self):
        d = sample(paths=[SENSITIVE_FILE], review=[make_review()], draft=False)
        packet_data = {"evidenceType": "DEEPSEEK_CHAT_ED25519_SOURCE_ONLY_V1", "reviews": [{"attestation": {}, "prompt": "signed prompt", "response": "signed response"}]}
        d["body"] = "<!-- CST_DEEPSEEK_REVIEW_V1\n" + json.dumps(packet_data) + "\n-->"
        verified = {
            "decision": "PASS_DEEPSEEK_CHAT_ED25519_SOURCE_ONLY",
            "reviewer": "DeepSeek Chat",
            "reviewerProvenanceVerified": True,
            "reviewerSignatureVerified": True,
            "reviewedPathCount": 1,
            "attestationCount": 1,
        }
        completed = subprocess.CompletedProcess(["node"], 0, json.dumps(verified), "")
        with mock.patch.object(gate.subprocess, "run", return_value=completed) as run:
            result = gate.check(d)
        self.assertTrue(result["reviewerProvenanceVerified"])
        self.assertTrue(result["reviewerSignatureVerified"])
        self.assertEqual(result["reviewedPathCount"], 1)
        verifier_input = json.loads(run.call_args.kwargs["input"])
        self.assertEqual(verifier_input["headSha"], SHA)
        self.assertEqual(verifier_input["files"], [SENSITIVE_FILE])
        self.assertEqual(verifier_input["packet"], packet_data)

    def test_deepseek_signed_receipt_requires_distinct_current_human_approval(self):
        d = sample(paths=[SENSITIVE_FILE], review=[], draft=False)
        d["body"] = "<!-- CST_DEEPSEEK_REVIEW_V1\n" + json.dumps({"evidenceType": "DEEPSEEK_CHAT_ED25519_SOURCE_ONLY_V1", "reviews": []}) + "\n-->"
        verified = {
            "decision": "PASS_DEEPSEEK_CHAT_ED25519_SOURCE_ONLY",
            "reviewerProvenanceVerified": True,
            "reviewerSignatureVerified": True,
        }
        completed = subprocess.CompletedProcess(["node"], 0, json.dumps(verified), "")
        with mock.patch.object(gate.subprocess, "run", return_value=completed):
            fail(d, "SENSITIVE_DISTINCT_GITHUB_REVIEW_REQUIRED")

    def test_deepseek_signed_receipt_rejects_verifier_failure(self):
        d = sample(paths=[SENSITIVE_FILE], review=[make_review()], draft=False)
        d["body"] = "<!-- CST_DEEPSEEK_REVIEW_V1\n" + json.dumps({"evidenceType": "DEEPSEEK_CHAT_ED25519_SOURCE_ONLY_V1", "reviews": []}) + "\n-->"
        completed = subprocess.CompletedProcess(["node"], 2, "", "DEEPSEEK_SIGNATURE_INVALID")
        with mock.patch.object(gate.subprocess, "run", return_value=completed):
            fail(d, "DEEPSEEK_SIGNATURE_INVALID")

    def test_deepseek_signed_receipt_rejects_duplicate_or_mixed_markers(self):
        d = sample(paths=[SENSITIVE_FILE], review=[make_review()], draft=False)
        d["body"] = "<!-- CST_DEEPSEEK_REVIEW_V1\n{}\n-->\n<!-- CST_OPENCLAW_REVIEW_V1\n{}\n-->"
        fail(d, "DEEPSEEK_RECEIPT_MISSING_DUPLICATED_OR_MIXED")

if __name__ == "__main__":
    unittest.main()
