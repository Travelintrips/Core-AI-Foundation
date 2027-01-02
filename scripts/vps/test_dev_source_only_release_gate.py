"""Offline, synthetic fail-closed release classification (no network or deploy)."""
import contextlib
import copy
import io
import json
import os
from pathlib import Path
import unittest
from unittest.mock import patch
from urllib.error import HTTPError

from dev_source_only_release_gate import (
    ComparisonError, DECISION_BLOCK, DECISION_RELEASE, DECISION_SKIP,
    classify_compare, compare_remote, is_held_owner_otp_path,
    is_held_stage2_review_path, main, safe_path, valid_compare_bearer_token,
)

BASE = "1" * 40
HEAD = "2" * 40


def make_compare(names, status="ahead"):
    files = [{"filename": name, "status": "modified"} for name in names]
    return {
        "base_commit": {"sha": BASE},
        "commits": [{"sha": HEAD}],
        "merge_base_commit": {"sha": BASE},
        "status": status,
        "ahead_by": 1,
        "behind_by": 0,
        "total_commits": 1,
        "files": files,
    }


class VerifiedInventoryTests(unittest.TestCase):
    def test_hold_summary_is_scoped_to_validated_comparison(self):
        otp = "artifacts/api-server/src/services/engineeringOwnerOtp.ts"
        stage = "artifacts/api-server/src/services/engineeringStage2Review.ts"
        session = "artifacts/api-server/src/services/engineeringOwnerSession.ts"
        for names, counts in [([otp], (1, 0)), ([stage], (0, 1)),
                              ([stage, otp, "app.ts", session], (2, 1))]:
            with self.subTest(counts=counts):
                result = classify_compare(make_compare(names), BASE, HEAD)
                self.assertEqual(result["decision"], DECISION_BLOCK)
                self.assertEqual(result["held_files"], dict(owner_otp=counts[0], stage2_review=counts[1]))
                self.assertEqual((result["baseline_sha"], result["target_sha"]), (BASE, HEAD))
                for name in names:
                    self.assertNotIn(name, json.dumps(result))
        for name in ("app.ts", "scripts/windows/ai-core/test.py"):
            self.assertNotIn("held_files", classify_compare(make_compare([name]), BASE, HEAD))

    def test_counts_both_holds_after_the_compare_limit(self):
        import subprocess
        import tempfile
        from dev_source_only_release_gate import _complete_files

        def git(*args):
            return subprocess.check_output(["git", *args], text=True).strip()

        with tempfile.TemporaryDirectory() as root, contextlib.chdir(root):
            git("init", "-q")
            git("-c", "user.name=QA", "-c", "user.email=qa@example.invalid",
                "commit", "--allow-empty", "-qm", "baseline")
            base = git("rev-parse", "HEAD")
            for name in [f"000/file-{i}" for i in range(303)] + [
                "artifacts/api-server/src/services/engineeringOwnerOtp.ts",
                "artifacts/api-server/src/services/engineeringStage2Review.ts",
            ]:
                path = Path(name)
                path.parent.mkdir(parents=True, exist_ok=True)
                path.touch()
            git("add", ".")
            git("-c", "user.name=QA", "-c", "user.email=qa@example.invalid",
                "commit", "-qm", "candidate")
            head = git("rev-parse", "HEAD")
            data = make_compare([])
            data["base_commit"]["sha"] = data["merge_base_commit"]["sha"] = base
            data["commits"][0]["sha"] = head
            data["files"] = [{"filename": f"000/file-{i}", "status": "added"}
                             for i in range(300)]
            def classify(payload):
                return classify_compare(payload, base, head, verify_checkout=True)

            result = classify(data)
            self.assertEqual(result["changed_file_count"], 305)
            self.assertEqual(result["held_files"], {"owner_otp": 1, "stage2_review": 1})
            self.assertEqual((result["baseline_sha"], result["target_sha"]), (base, head))
            self.assertEqual(result["decision"], DECISION_BLOCK)
            self.assertEqual(result["reason"], "ISSUE1947_OWNER_OTP_RELEASE_AUTH_UNVERIFIED")
            for change in ({"filename": "absent"}, {"filename": "000/file-1"},
                           {"previous_filename": "old"}, {"status": "modified"}):
                bad = copy.deepcopy(data)
                bad["files"][0].update(change)
                with self.assertRaises(ComparisonError):
                    classify(bad)
            bad = copy.deepcopy(data)
            bad["commits"].insert(0, {"sha": BASE})
            bad["ahead_by"] = bad["total_commits"] = 2
            with self.assertRaises(ComparisonError):
                classify(bad)
            with self.assertRaises(ComparisonError):
                _complete_files(head, base, [], [])
            otp_path = Path("artifacts/api-server/src/services/engineeringOwnerOtp.ts")
            otp_path.unlink()
            git("add", "-u")
            git("-c", "user.name=QA", "-c", "user.email=qa@example.invalid",
                "commit", "--amend", "-qm", "stage2 only")
            head = git("rev-parse", "HEAD")
            data["commits"][0]["sha"] = head
            self.assertEqual(classify(data)["reason"], "ISSUE1947_STAGE2_REVIEW_RELEASE_AUTH_UNVERIFIED")

    def test_exact_boundary_with_verified_tree(self):
        names = [f"scripts/windows/ai-core/test-{i}.py" for i in range(300)]
        data = make_compare(names)
        raw = b"".join(b"M\0" + path.encode() + b"\0" for path in names)
        responses = [HEAD.encode(), b"false", b"", HEAD.encode(), raw]
        with patch("subprocess.check_output", side_effect=responses):
            result = classify_compare(data, BASE, HEAD, verify_checkout=True)
        self.assertEqual(result["decision"], DECISION_SKIP)
        self.assertEqual(result["changed_file_count"], 300)

    def test_unreliable_git_output_cannot_release(self):
        import subprocess
        names = [f"app/{i}.py" for i in range(300)]
        data = make_compare(names)
        raw = b"".join(b"M\0" + path.encode() + b"\0" for path in names)
        for output in (raw[:-1], raw[:-len(b"M\0app/299.py\0")],
                       raw + b"M\0APP/1.py\0", raw + b"R\0old\0new\0",
                       raw + b"D\0old\0A\0new\0", raw + b"M\0../bad\0",
                       subprocess.TimeoutExpired("git", 20)):
            responses = [HEAD.encode(), b"false", b"", HEAD.encode(), output]
            with patch("subprocess.check_output", side_effect=responses):
                with self.assertRaises(ComparisonError):
                    classify_compare(data, BASE, HEAD, verify_checkout=True)

    def test_incomplete_history_is_rejected(self):
        from dev_source_only_release_gate import _complete_files
        with patch("subprocess.check_output", side_effect=[HEAD.encode(), b"true"]):
            with self.assertRaises(ComparisonError):
                _complete_files(BASE, HEAD, [], [])


class GateTests(unittest.TestCase):
    def test_windows_native_source_only_skips_restart(self):
        d = make_compare([
            "scripts/windows/ai-core/dev_chatgpt_native_transport.py",
            "scripts/windows/ai-core/test_dev_chatgpt_native_transport.py",
            ".github/workflows/gpt02-dell-canonical-dev-backport.yml",
        ])
        v = classify_compare(d, BASE, HEAD)
        self.assertEqual(v["decision"], DECISION_SKIP)
        self.assertFalse(v["prod_permitted"])
        self.assertFalse(v["worker_dispatch_permitted"])

    def test_issue1947_signed_source_only_files_skip_dev_restart(self):
        paths = [
            ".github/workflows/verify-issue1947-signed-source-evidence.yml",
            "scripts/vps/dev_source_only_release_gate.py",
            "scripts/vps/issue1947_dev_release_authorization.py",
            "scripts/vps/test_issue1947_dev_release_authorization.py",
            "scripts/vps/test_issue1947_release_gate_integration.py",
        ]
        result = classify_compare(make_compare(paths), BASE, HEAD)
        self.assertEqual(result["decision"], DECISION_SKIP)
        self.assertFalse(result["worker_dispatch_permitted"])
        self.assertFalse(result["prod_permitted"])
        self.assertFalse(result["changes_made"])

    def test_issue1947_signed_source_never_bypasses_otp_or_stage2_hold(self):
        evidence = "scripts/vps/issue1947_dev_release_authorization.py"
        held = (
            "artifacts/api-server/src/engineering-owner-otp-runtime.ts",
            "artifacts/api-server/src/services/engineeringStage2PolicyBOwnerConsentCore.ts",
        )
        for path in held:
            for order in ([evidence, path], [path, evidence]):
                with self.subTest(order=order):
                    result = classify_compare(make_compare(order), BASE, HEAD)
                    self.assertEqual(result["decision"], DECISION_BLOCK)

    def test_issue1947_signed_source_sibling_paths_are_not_allowlisted(self):
        for path in (
            "scripts/vps/issue1947_dev_release_authorization.py.evil",
            "scripts/vps/issue1947_dev_release_authorization_extra.py",
            ".github/workflows/verify-issue1947-signed-source-evidence-copy.yml",
        ):
            with self.subTest(path=path):
                result = classify_compare(make_compare([path]), BASE, HEAD)
                self.assertEqual(result["decision"], DECISION_RELEASE)

    def test_old_issue1947_workflow_prefix_stays_held(self):
        path = ".github/workflows/cst-dev-issue1947-signed-release-source-qa.yml"
        result = classify_compare(make_compare([path]), BASE, HEAD)
        self.assertEqual(result["decision"], DECISION_BLOCK)
        self.assertEqual(result["reason"],
                         "ISSUE1947_OWNER_OTP_RELEASE_AUTH_UNVERIFIED")

    def test_release_gate_source_code_eligible_under_strict_review(self):
        d = make_compare([
            "scripts/vps/dev_ci_watcher.py",
            "scripts/vps/dev_source_only_release_gate.py",
            "scripts/vps/test_dev_source_only_release_gate.py",
            "scripts/vps/test_dev_ci_watcher_source_only.py",
            ".github/workflows/hostinger-dev-deploy.yml",
            "scripts/windows/ai-core/gpt02-local-cache-readback.js",
        ])
        self.assertEqual(classify_compare(d, BASE, HEAD)["decision"], DECISION_SKIP)

    def test_any_api_or_frontend_change_forces_normal_release(self):
        for name in (
            "artifacts/api-server/src/app.ts",
            "deploy/hostinger-dev/Dockerfile",
            "pnpm-lock.yaml",
            "scripts/vps/deploy_dev_release.py",
            ".github/workflows/ci.yml",
        ):
            with self.subTest(name=name):
                files = make_compare(["scripts/windows/ai-core/test_dev_chatgpt_native_transport.py", name])
                self.assertEqual(classify_compare(files, BASE, HEAD)["decision"], DECISION_RELEASE)

    def test_manual_dispatch_cannot_bypass_issue1947_source_gate(self):
        workflow = (Path(__file__).resolve().parents[2] /
                    ".github/workflows/hostinger-dev-deploy.yml").read_text(encoding="utf-8")
        self.assertIn("workflow_dispatch:", workflow)
        self.assertIn('EVENT_NAME: ${{ github.event_name }}', workflow)
        scope = workflow.split("      - name: Inspect exact current DEV SHA and authorized Git changes", 1)[1]
        scope = scope.split("      - name:", 1)[0]
        before_baseline, after_baseline = scope.split(
            "          # Fail closed if the deployed baseline", 1)
        self.assertIn('if [[ "$EVENT_NAME" == "workflow_dispatch" ]]', before_baseline)
        self.assertIn('SOURCE_ONLY_SCOPE=MANUAL_REQUIRES_EXACT_DEV_COMPARE', before_baseline)
        self.assertNotIn('SOURCE_ONLY_SCOPE=MANUAL_DEPLOY_EXPLICIT', scope)
        self.assertNotIn('echo "skip_restart=false"', before_baseline)
        self.assertNotIn("exit 0", before_baseline)
        self.assertIn('code="$(curl --silent', after_baseline)
        self.assertIn('if ! python3 scripts/vps/dev_source_only_release_gate.py', after_baseline)
        self.assertIn('--baseline-sha "$baseline" --target-sha "$EXPECTED_SHA"', after_baseline)

    def test_issue1947_owner_otp_live_release_blocked_before_full_image(self):
        paths = (
            "artifacts/api-server/src/engineering-owner-otp-standalone.ts",
            "artifacts/api-server/src/engineering-owner-otp-runtime.ts",
            "artifacts/api-server/src/routes/engineering-owner-otp-http.ts",
            "artifacts/api-server/src/services/engineeringOwnerOtpPg.ts",
            "artifacts/api-server/src/services/engineeringOwnerSession.ts",
            "artifacts/api-server/src/__tests__/engineeringOwnerOtpStandaloneMountIsolation.test.ts",
            "artifacts/api-server/scripts/security/engineering-owner-otp-v3-scoped-owner-read-dev.sql",
            ".github/workflows/cst-dev-owner-otp-pg17-qa.yml",
            ".github/workflows/cst-dev-issue1947-standalone-isolation-qa.yml",
        )
        for path in paths:
            with self.subTest(path=path):
                result = classify_compare(make_compare([path]), BASE, HEAD)
                self.assertEqual(result["decision"], DECISION_BLOCK)
                self.assertEqual(result["reason"],
                                 "ISSUE1947_OWNER_OTP_RELEASE_AUTH_UNVERIFIED")
                self.assertFalse(result["prod_permitted"])
                self.assertFalse(result["worker_dispatch_permitted"])

    def test_issue1947_stage2_standalone_alone_remains_held_before_dev_restart(self):
        # Pure Stage2 compare after any future DEV baseline update must not be
        # classified as an ordinary application release without scoped approval.
        paths = (
            "artifacts/api-server/src/engineering-stage2-design-runtime.ts",
            "artifacts/api-server/src/engineering-stage2-design-standalone.ts",
            "artifacts/api-server/src/routes/engineering-stage2-design-http.ts",
            "artifacts/api-server/src/services/engineeringStage2DesignOtpCore.ts",
            "artifacts/api-server/src/services/engineeringStage2DesignOtpPg.ts",
            "artifacts/api-server/src/services/engineeringStage2DesignScopedOwnerRead.ts",
            "artifacts/api-server/src/services/engineeringStage2ReviewAttestation.ts",
            "artifacts/api-server/src/services/__tests__/engineeringStage2DesignOtpCore.test.ts",
            "artifacts/api-server/src/services/__tests__/engineeringStage2DesignOtpOperationalFailures.test.ts",
            "artifacts/api-server/src/services/__tests__/engineeringStage2DesignOtpReceiptAuth.test.ts",
            "artifacts/api-server/src/services/__tests__/engineeringStage2DesignPg17Integration.test.ts",
            "artifacts/api-server/src/services/__tests__/engineeringStage2DesignHttpPg17Integration.test.ts",
            "artifacts/api-server/src/services/__tests__/engineeringStage2DesignScopedOwnerRead.test.ts",
            "artifacts/api-server/src/services/__tests__/engineeringStage2ReviewAttestation.test.ts",
            "artifacts/api-server/src/__tests__/engineeringStage2DesignStandaloneIsolation.test.ts",
            "artifacts/api-server/scripts/security/stage2-p1-design-otp-dev-initial.sql",
            "artifacts/api-server/scripts/security/stage2-p1-design-otp-dev-v2.sql",
            "artifacts/api-server/scripts/security/stage2-p1-design-otp-dev-v3.sql",
            ".github/workflows/cst-dev-stage2-review-signer.yml",
        )
        for path in paths:
            with self.subTest(path=path):
                self.assertTrue(is_held_stage2_review_path(path))
                outcome = classify_compare(make_compare([path]), BASE, HEAD)
                self.assertEqual(outcome["decision"], DECISION_BLOCK)
                self.assertEqual(outcome["reason"],
                                 "ISSUE1947_STAGE2_REVIEW_RELEASE_AUTH_UNVERIFIED")
                self.assertFalse(outcome["worker_dispatch_permitted"])
                self.assertFalse(outcome["prod_permitted"])

    def test_issue1947_stage2_mixed_patch_cannot_release_unrelated_app_code(self):
        paths = [
            "artifacts/api-server/src/services/engineeringStage2ReviewAttestation.ts",
            "artifacts/api-server/src/routes/agent-runtime.ts",
            "scripts/windows/ai-core/test_dev_chatgpt_native_transport.py",
        ]
        for kind in ("added", "modified", "removed"):
            with self.subTest(kind=kind):
                case = make_compare(paths)
                case["files"][0]["status"] = kind
                verdict = classify_compare(case, BASE, HEAD)
                self.assertEqual(verdict["decision"], DECISION_BLOCK)
                self.assertEqual(verdict["reason"],
                                 "ISSUE1947_STAGE2_REVIEW_RELEASE_AUTH_UNVERIFIED")

    def test_issue1947_owner_otp_and_stage2_mixed_hold_prioritizes_legacy_in_both_orders(self):
        old = "artifacts/api-server/src/services/engineeringOwnerOtpPg.ts"
        new = "artifacts/api-server/src/services/engineeringStage2ReviewAttestation.ts"
        app = "artifacts/api-server/src/routes/agent-runtime.ts"
        # Preserve historical Owner OTP release hold even after Stage2 source
        # has merged: order of GitHub compare entries must not change reason.
        for names in ((old,new),(new,old),(old,new,app),(app,new,old)):
            with self.subTest(names=names):
                actual = classify_compare(make_compare(names), BASE, HEAD)
                self.assertEqual(actual["decision"], DECISION_BLOCK)
                self.assertEqual(actual["reason"],
                                 "ISSUE1947_OWNER_OTP_RELEASE_AUTH_UNVERIFIED")
                self.assertFalse(actual["prod_permitted"])
                self.assertFalse(actual["worker_dispatch_permitted"])

    def test_issue1947_stage2_similarly_named_paths_do_not_expand_hold_scope(self):
        for path in (
            "artifacts/api-server/src/services/engineeringStage20Unrelated.ts",
            "artifacts/api-server/src/services/engineeringStage2xUnrelated.ts",
            "artifacts/api-server/src/engineering-stage2-designation.ts",
            "artifacts/api-server/src/routes/engineering-stage2-designated.ts",
            "artifacts/api-server/scripts/security/stage2-p1-design-otpassword.sql",
            ".github/workflows/cst-dev-stage20-release.yml",
            "scripts/windows/ai-core/engineeringStage2DesignOnly.py",
        ):
            with self.subTest(path=path):
                self.assertFalse(is_held_stage2_review_path(path))

    def test_standalone_only_security_fix_cannot_restart_shared_dev_image(self):
        # app.ts alone is an ordinary application change, but this exact
        # security patch also carries the Owner OTP mount-isolation regression.
        # Its combined GitHub compare MUST remain blocked until explicit release.
        result = classify_compare(make_compare([
            "artifacts/api-server/src/app.ts",
            "artifacts/api-server/src/__tests__/engineeringOwnerOtpStandaloneMountIsolation.test.ts",
            "scripts/vps/dev_source_only_release_gate.py",
        ]), BASE, HEAD)
        self.assertEqual(result["decision"], DECISION_BLOCK)
        self.assertEqual(result["reason"],
                         "ISSUE1947_OWNER_OTP_RELEASE_AUTH_UNVERIFIED")
        self.assertEqual(result["changed_file_count"], 3)
        self.assertFalse(result["prod_permitted"])
        self.assertFalse(result["worker_dispatch_permitted"])

    def test_mixed_otp_and_windows_source_also_blocked(self):
        result = classify_compare(make_compare([
            "scripts/windows/ai-core/gpt02-local-cache-readback.js",
            "artifacts/api-server/src/services/engineeringOwnerOtpCore.ts",
            "artifacts/api-server/src/routes/agent-runtime.ts",
        ]), BASE, HEAD)
        self.assertEqual(result["decision"], DECISION_BLOCK)
        self.assertEqual(result["changed_file_count"], 3)

    def test_ordinary_non_otp_app_changes_still_use_existing_release_gate(self):
        result = classify_compare(make_compare([
            "artifacts/api-server/src/routes/agent-runtime.ts",
        ]), BASE, HEAD)
        self.assertEqual(result["decision"], DECISION_RELEASE)

    def test_similarly_named_unrelated_files_are_not_in_otp_hold_scope(self):
        for path in (
            "docs/engineering-owner-otp-guide.md",
            "artifacts/api-server/src/services/engineeringOwnerOther.ts",
            "artifacts/api-server/src/services/engineeringOwnerOtpous.ts",
            "artifacts/api-server/src/engineering-owner-otpous.ts",
            ".github/workflows/cst-dev-issue19470-ci.yml",
            ".github/workflows/cst-dev-owner-otpous-qa.yml",
            "scripts/windows/ai-core/engineering-owner-otp-helper.py",
        ):
            with self.subTest(path=path):
                self.assertFalse(is_held_owner_otp_path(path))

    def test_held_paths_block_on_add_remove_and_any_order(self):
        blocked = "artifacts/api-server/src/services/engineeringOwnerOtpPg.ts"
        unrelated = "scripts/windows/ai-core/agent-scoped.py"
        for kind in ("added", "removed", "modified"):
            for names in ([blocked, unrelated], [unrelated, blocked]):
                with self.subTest(kind=kind, names=names):
                    d = make_compare(names)
                    for item in d["files"]:
                        if item["filename"] == blocked:
                            item["status"] = kind
                    result = classify_compare(d, BASE, HEAD)
                    self.assertEqual(result["decision"], DECISION_BLOCK)
                    self.assertEqual(result["reason"],
                                     "ISSUE1947_OWNER_OTP_RELEASE_AUTH_UNVERIFIED")

    def test_malformed_file_with_held_path_never_promotes(self):
        d = make_compare([
            "artifacts/api-server/src/services/engineeringOwnerOtpPg.ts",
            "scripts/windows/ai-core/../escaped.py",
        ])
        with self.assertRaisesRegex(ComparisonError, "invalid Git file path"):
            classify_compare(d, BASE, HEAD)

    def test_production_files_not_allowlisted(self):
        self.assertFalse(safe_path("deploy/hostinger-prod/Dockerfile"))
        self.assertFalse(safe_path(".github/workflows/hostinger-nodejs-deploy.yml"))

    def test_renames_fail_closed_even_if_allowlisted(self):
        d = make_compare(["scripts/windows/ai-core/a.py"])
        d["files"][0]["status"] = "renamed"
        d["files"][0]["previous_filename"] = "scripts/windows/ai-core/b.py"
        with self.assertRaises(ComparisonError):
            classify_compare(d, BASE, HEAD)

    def test_truncated_300_files_fail_closed(self):
        d = make_compare([f"scripts/windows/ai-core/file_{n}.py" for n in range(300)])
        with self.assertRaisesRegex(ComparisonError, "truncated"):
            classify_compare(d, BASE, HEAD)

    def test_empty_diff_not_assumed_source_only(self):
        d = make_compare([])
        with self.assertRaisesRegex(ComparisonError, "file list"):
            classify_compare(d, BASE, HEAD)

    def test_last_commit_must_equal_target_sha(self):
        d = make_compare(["scripts/windows/ai-core/a.py"])
        d["commits"][-1]["sha"] = "3" * 40
        with self.assertRaisesRegex(ComparisonError, "not pinned"):
            classify_compare(d, BASE, HEAD)

    def test_incomplete_commits_list_fails_closed(self):
        d = make_compare(["scripts/windows/ai-core/a.py"])
        d["commits"] = []
        with self.assertRaises(ComparisonError):
            classify_compare(d, BASE, HEAD)

    def test_missing_merge_base_blocks(self):
        d = make_compare(["scripts/windows/ai-core/a.py"])
        d.pop("merge_base_commit")
        with self.assertRaises(ComparisonError):
            classify_compare(d, BASE, HEAD)

    def test_non_descendant_blocks(self):
        d = make_compare(["scripts/windows/ai-core/a.py"], status="diverged")
        d["behind_by"] = 1
        with self.assertRaises(ComparisonError):
            classify_compare(d, BASE, HEAD)

    def test_incorrect_sha_blocks(self):
        d = make_compare(["scripts/windows/ai-core/a.py"])
        d["base_commit"]["sha"] = "a" * 40
        with self.assertRaises(ComparisonError):
            classify_compare(d, BASE, HEAD)

    def test_bad_sha_never_accepted(self):
        with self.assertRaises(ComparisonError):
            classify_compare(make_compare(["scripts/windows/ai-core/a.py"]),
                             "wrong", HEAD)

    def test_different_statuses_allow_source_only_add_remove(self):
        d = make_compare(["scripts/windows/ai-core/a.py", "scripts/windows/ai-core/b.py"])
        d["files"][0]["status"] = "added"
        d["files"][1]["status"] = "removed"
        self.assertEqual(classify_compare(d, BASE, HEAD)["decision"], DECISION_SKIP)

    def test_duplicates_fail_closed(self):
        d = make_compare(["scripts/windows/ai-core/a.py"] * 2)
        with self.assertRaises(ComparisonError):
            classify_compare(d, BASE, HEAD)

    def test_invalid_paths_denied_not_skipped(self):
        for name in (
            "scripts/windows/ai-core/../app.ts",
            "scripts/windows/ai-core//foo.js",
            "scripts/windows/ai-core\\bad.js",
            "scripts/windows/ai-core/./temp.py",
            "/scripts/windows/ai-core/z.py",
        ):
            with self.subTest(name=name):
                d = make_compare([name])
                with self.assertRaisesRegex(ComparisonError, "invalid Git file path"):
                    classify_compare(d, BASE, HEAD)

    def test_malformed_entries_fail_closed(self):
        for bad in (None, "a", 3):
            with self.subTest(value=bad):
                d = make_compare(["scripts/windows/ai-core/a.py"])
                d["files"][0] = bad
                with self.assertRaises(ComparisonError):
                    classify_compare(d, BASE, HEAD)

    def test_missing_commit_count_fail_closed(self):
        d = make_compare(["scripts/windows/ai-core/a.py"])
        d.pop("total_commits")
        with self.assertRaises(ComparisonError):
            classify_compare(d, BASE, HEAD)

    def test_same_sha_is_no_op(self):
        self.assertEqual(classify_compare(None, BASE, BASE)["reason"], "DEV_ALREADY_AT_EXACT_SHA")

    def test_boolean_commit_count_cannot_pass(self):
        d = make_compare(["scripts/windows/ai-core/a.py"])
        d["total_commits"] = True
        with self.assertRaises(ComparisonError):
            classify_compare(d, BASE, HEAD)


class _SyntheticCompareResponse:
    status = 200

    def __init__(self, value):
        self._data = json.dumps(value).encode("utf-8")

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False

    def read(self, max_bytes):
        return self._data[:max_bytes]


class GitHubCompareAuthenticationTests(unittest.TestCase):
    def test_gha_readonly_bearer_used_only_in_compare_request(self):
        secret = "ghs_SYNTHETIC_EPHEMERAL_READ_ONLY_TOKEN"
        with patch.dict(os.environ, {"GITHUB_COMPARE_TOKEN": secret,
                                          "GITHUB_ACTIONS": "true"}):
            with patch("dev_source_only_release_gate.urlopen",
                       return_value=_SyntheticCompareResponse(
                           make_compare(["scripts/vps/deploy_dev_release.py"]))) as remote:
                result = compare_remote(BASE, HEAD)
        self.assertEqual(result["decision"], DECISION_RELEASE)
        request = remote.call_args.args[0]
        self.assertEqual(request.get_header("Authorization"), "Bearer " + secret)
        self.assertEqual(remote.call_args.kwargs, {"timeout": 12})
        self.assertNotIn(secret, json.dumps(result))
        self.assertFalse(result["worker_dispatch_permitted"])
        self.assertFalse(result["prod_permitted"])

    def test_vps_unauthenticated_readonly_probe_still_supported(self):
        with patch.dict(os.environ, {"GITHUB_COMPARE_TOKEN": "",
                                          "GITHUB_ACTIONS": "false"}):
            with patch("dev_source_only_release_gate.urlopen",
                       return_value=_SyntheticCompareResponse(
                           make_compare(["scripts/windows/ai-core/safe.js"]))) as remote:
                result = compare_remote(BASE, HEAD)
        self.assertEqual(result["decision"], DECISION_SKIP)
        self.assertIsNone(remote.call_args.args[0].get_header("Authorization"))

    def test_actions_missing_token_fails_closed_before_network(self):
        with patch.dict(os.environ, {"GITHUB_ACTIONS": "true",
                                          "GITHUB_COMPARE_TOKEN": ""}):
            with patch("dev_source_only_release_gate.urlopen") as remote:
                with self.assertRaisesRegex(
                        ComparisonError, "credential unavailable"):
                    compare_remote(BASE, HEAD)
                remote.assert_not_called()

    def test_bounded_rfc6750_token_forms_are_accepted_without_leakage(self):
        examples = (
            "ghs_SYNTHETIC.aB_C~dE+fG/hI==",
            "ghs_" + "A" * 1024 + ".base64url~+/==",
        )
        for secret in examples:
            with self.subTest(length=len(secret)):
                with patch.dict(os.environ, {
                    "GITHUB_COMPARE_TOKEN": secret,
                    "GITHUB_ACTIONS": "true",
                }):
                    with patch("dev_source_only_release_gate.urlopen",
                               return_value=_SyntheticCompareResponse(
                                   make_compare(["scripts/vps/deploy_dev_release.py"]))) as remote:
                        result = compare_remote(BASE, HEAD)
                self.assertEqual(result["decision"], DECISION_RELEASE)
                self.assertEqual(
                    remote.call_args.args[0].get_header("Authorization"),
                    "Bearer " + secret,
                )
                self.assertNotIn(secret, json.dumps(result))
                self.assertFalse(result["prod_permitted"])
                self.assertFalse(result["worker_dispatch_permitted"])

    def test_bearer_header_injection_and_oversize_tokens_block_before_network(self):
        bad_values = (
            "ghs_SYNTHETIC:secret",
            "ghs_SYNTHETIC WITH_SPACE",
            "ghs_SYNTHETIC=INTERNAL_PADDING",
            "ghs_SYNTHETIC" + chr(13) + chr(10) + "INJECTED",
            "ghs_SYNTHETIC" + chr(9) + "TAB",
            "ghs_" + "A" * 8192,
            "ghs_SYNTHETIC" + chr(0x2603),
        )
        # os.environ itself rejects NUL before any code under test runs.
        # Exercise that impossible header byte against the pure validator.
        self.assertFalse(valid_compare_bearer_token(
            "ghs_SYNTHETIC" + chr(0) + "NULL"))
        for secret in bad_values:
            with self.subTest(length=len(secret)):
                with patch.dict(os.environ, {
                    "GITHUB_COMPARE_TOKEN": secret,
                    "GITHUB_ACTIONS": "true",
                }):
                    with patch("dev_source_only_release_gate.urlopen") as remote:
                        with self.assertRaisesRegex(
                                ComparisonError, "invalid GitHub Compare auth"):
                            compare_remote(BASE, HEAD)
                        remote.assert_not_called()

    def test_invalid_auth_never_attempts_network(self):
        with patch.dict(os.environ, {"GITHUB_COMPARE_TOKEN": "bad\\nheader"}):
            with patch("dev_source_only_release_gate.urlopen") as remote:
                with self.assertRaisesRegex(
                        ComparisonError, "invalid GitHub Compare auth"):
                    compare_remote(BASE, HEAD)
                remote.assert_not_called()

    def test_rate_limit_remains_explicit_fail_closed_no_secret_output(self):
        secret = "ghs_SYNTHETIC_EPHEMERAL_READ_ONLY_TOKEN"
        args = ["compare", "--baseline-sha", BASE, "--target-sha", HEAD]
        with patch.dict(os.environ, {"GITHUB_COMPARE_TOKEN": secret}), \
                patch("sys.argv", args), \
                patch("dev_source_only_release_gate.urlopen",
                      side_effect=HTTPError("https://api.github.com", 403,
                                           "rate limit", None, None)), \
                contextlib.redirect_stdout(io.StringIO()) as output:
            with self.assertRaises(SystemExit) as end:
                main()
        self.assertEqual(end.exception.code, 2)
        verdict = json.loads(output.getvalue())
        self.assertEqual(verdict["decision"], DECISION_BLOCK)
        self.assertEqual(verdict["reason"], "HTTP Error 403: rate limit")
        self.assertFalse(verdict["prod_permitted"])
        self.assertFalse(verdict["worker_dispatch_permitted"])
        self.assertNotIn(secret, output.getvalue())



class DevPushScopeTest(unittest.TestCase):
    def route(self, files, event="push", ref="refs/heads/develop", before="a"*40,
              checkout="b"*40, parent="a"*40):
        from dev_push_scope import classify

        def git(*args):
            if args[0] == "rev-parse":
                return checkout if args[1] == "HEAD" else parent
            return "".join(f"{header}\0{path}\0" for path, header in files)
        return classify(event, ref, before, "b"*40, git)

    def test_exact_component(self):
        from dev_push_scope import ISOLATED, CONTROL
        add = ":000000 100644 000 ab1 A"
        modify = ":100644 100644 ab1 ab2 M"
        files = [(p, add) for p in ISOLATED] + [("AGENTS.md", modify)]
        self.assertEqual(self.route(files), "tenant-executor")
        self.assertEqual(self.route([(p, modify) for p in CONTROL]), "routing-only")
        self.assertEqual(self.route([("AGENTS.md", modify)]), "shared")
        for path in ("artifacts/api-server/src/app.ts", "deploy/ai-workers/other.py",
                     "artifacts/api-server/src/services/engineeringOwnerOtp.ts",
                     "artifacts/api-server/src/services/engineeringStage2Review.ts",
                     "deploy/ai-workers/tenant_pos_dev_executor.py\nother",
                     "scripts/vps/dev_push_scope.py"):
            with self.subTest(path=path):
                self.assertEqual(self.route(files + [(path, modify)]), "shared")

    def test_no_inferred_scope(self):
        path = "deploy/ai-workers/tenant_pos_dev_executor.py"
        files = [(path, ":100644 100644 ab1 ab2 M")]
        for options in (dict(event="workflow_dispatch"), dict(ref="refs/heads/main"),
                        dict(before="0"*40), dict(before=""), dict(parent="c"*40)):
            self.assertEqual(self.route(files, **options), "shared")
        with self.assertRaises(ValueError):
            self.route(files, checkout="c"*40)
        for header in (":100644 000000 ab1 000 D", ":100644 120000 ab1 ab2 T",
                       ":100644 100755 ab1 ab2 M", "invalid"):
            self.assertEqual(self.route([(path, header)]), "shared")
        self.assertEqual(self.route([]), "shared")

    def test_governance_sop_exact_route(self):
        from dev_push_scope import GOVERNANCE_SOP, GOVERNANCE_BOOTSTRAP
        modify = ":100644 100644 ab1 ab2 M"
        sop = [(GOVERNANCE_SOP, modify)]
        self.assertEqual(self.route(sop), "routing-only")
        self.assertEqual(self.route([(p, modify) for p in GOVERNANCE_BOOTSTRAP]),
                         "routing-only")
        for path in ("CST-GLOBAL-DEVELOPMENT-SOP.md.bak", "AGENTS.md",
                     "artifacts/api-server/src/app.ts",
                     "artifacts/api-server/src/services/engineeringOwnerOtp.ts",
                     "artifacts/api-server/src/services/engineeringStage2Review.ts",
                     ".github/workflows/hostinger-dev-deploy.yml",
                     ".github/workflows/dev-gemini-reviewer-secret-delivery.yml"):
            with self.subTest(path=path):
                self.assertEqual(self.route(sop + [(path, modify)]), "shared")
        for path in GOVERNANCE_BOOTSTRAP - {GOVERNANCE_SOP}:
            self.assertEqual(self.route(sop + [(path, modify)]), "shared")

    def test_governance_sop_fail_closed(self):
        from dev_push_scope import GOVERNANCE_SOP
        modify = ":100644 100644 ab1 ab2 M"
        sop = [(GOVERNANCE_SOP, modify)]
        for options in (dict(event="workflow_dispatch"), dict(ref="refs/heads/main"),
                        dict(before="0"*40), dict(parent="c"*40)):
            with self.subTest(options=options):
                self.assertEqual(self.route(sop, **options), "shared")
        for header in (":000000 100644 000 ab2 A", ":100644 000000 ab1 000 D",
                       ":100644 120000 ab1 ab2 T", ":100644 100755 ab1 ab2 M"):
            with self.subTest(header=header):
                self.assertEqual(self.route([(GOVERNANCE_SOP, header)]), "shared")
        with self.assertRaises(ValueError):
            self.route(sop, checkout="c"*40)

    def test_release_requires_positive_decision(self):
        workflow = (Path(__file__).resolve().parents[2] /
                    ".github/workflows/hostinger-dev-deploy.yml").read_text()
        self.assertIn("needs.source-only-scope.outputs.skip_restart == 'false'", workflow)
        self.assertIn("if: steps.scope.outputs.route == 'shared'", workflow)
        self.assertIn("PUSH_BEFORE: ${{ github.event.before }}", workflow)
        self.assertIn("SHARED_DEV_RELEASE=NOT_REQUESTED", workflow)

if __name__ == "__main__":
    unittest.main()
