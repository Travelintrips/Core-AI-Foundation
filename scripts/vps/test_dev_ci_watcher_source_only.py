"""Synthetic watcher behavior: no network, releases or host changes."""
import io
import json
import unittest
from contextlib import redirect_stdout
from unittest.mock import patch

import dev_ci_watcher as watcher
from dev_source_only_release_gate import ComparisonError, DECISION_RELEASE, DECISION_SKIP

BASE = "1" * 40
HEAD = "2" * 40


class WatcherSourceOnlyTests(unittest.TestCase):
    def setup_mocks(self, *, local=BASE, ci=True, classification=DECISION_SKIP):
        self.stack = []
        def do_patch(name, **kwargs):
            p = patch("dev_ci_watcher." + name, **kwargs)
            mock = p.start()
            self.addCleanup(p.stop)
            return mock
        self.latest = do_patch("latest_sha", return_value=HEAD)
        self.local = do_patch("local_sha", return_value=local)
        self.ci = do_patch("ci_green", return_value=(ci, ["CI Verify", "DEV Fast Verify"] if ci else []))
        self.compare = do_patch("compare_remote", return_value={"decision": classification,
                                                                 "reason": "synthetic"})
        self.run = do_patch("subprocess.run")
        return self

    def execute(self, expected_sha=None):
        out = io.StringIO()
        with redirect_stdout(out):
            watcher.main(expected_sha=expected_sha)
        return out.getvalue()

    def test_source_only_skips_release(self):
        self.setup_mocks()
        output = self.execute()
        self.assertIn("SOURCE_ONLY_NO_RESTART", output)
        self.compare.assert_called_once_with(BASE, HEAD)
        self.run.assert_not_called()

    def test_existing_exact_sha_does_nothing(self):
        self.setup_mocks(local=HEAD)
        self.assertIn("VPS_DEV_POLL=READY", self.execute())
        self.ci.assert_not_called()
        self.compare.assert_not_called()
        self.run.assert_not_called()

    def test_ci_not_green_does_not_touch_release(self):
        self.setup_mocks(ci=False)
        self.assertIn("WAITING_CI", self.execute())
        self.compare.assert_not_called()
        self.run.assert_not_called()

    def test_app_change_keeps_normal_release(self):
        self.setup_mocks(classification=DECISION_RELEASE)
        self.local.side_effect = [BASE, HEAD]
        output = self.execute()
        self.assertIn("RELEASING", output)
        self.run.assert_called_once()
        self.assertEqual(self.run.call_args.args[0][-1], HEAD)

    def test_unverified_git_evidence_does_not_release(self):
        self.setup_mocks()
        self.compare.side_effect = ComparisonError("unverifiable")
        with self.assertRaises(ComparisonError):
            self.execute()
        self.run.assert_not_called()

    def test_invalid_classification_does_not_release(self):
        self.setup_mocks(classification="UNRECOGNIZED")
        with self.assertRaisesRegex(RuntimeError, "did not authorize"):
            self.execute()
        self.run.assert_not_called()

    def test_unhealthy_baseline_preserves_existing_recovery_behavior(self):
        self.setup_mocks(local=None, classification=DECISION_RELEASE)
        self.local.side_effect = [None, HEAD]
        self.assertIn("RELEASING", self.execute())
        self.compare.assert_not_called()
        self.run.assert_called_once()

    def test_manual_pin_mismatch_denies_before_ci(self):
        self.setup_mocks()
        with self.assertRaisesRegex(RuntimeError, "differs from current develop"):
            self.execute(expected_sha=BASE)
        self.local.assert_not_called()
        self.ci.assert_not_called()
        self.run.assert_not_called()

    def test_manual_pin_invalid_denies_before_remote(self):
        self.setup_mocks()
        for bad in ("", "2" * 7, "G" * 40):
            with self.subTest(bad=bad), self.assertRaises(ComparisonError):
                self.execute(expected_sha=bad)
        self.latest.assert_not_called()
        self.run.assert_not_called()

    def test_manual_pin_passes_exact_sha_after_existing_checks(self):
        self.setup_mocks(classification=DECISION_RELEASE)
        self.local.side_effect = [BASE, HEAD]
        self.assertIn("VPS_DEV_POLL=PASS", self.execute(expected_sha=HEAD))
        self.assertEqual(self.latest.call_count, 2)
        self.ci.assert_called_once_with(HEAD)
        self.compare.assert_called_once_with(BASE, HEAD)
        self.run.assert_called_once()
        self.assertEqual(self.run.call_args.args[0][-1], HEAD)

    def test_manual_pin_rejects_changed_develop_before_release(self):
        self.setup_mocks(classification=DECISION_RELEASE)
        self.latest.side_effect = [HEAD, "3" * 40]
        with self.assertRaisesRegex(RuntimeError, "develop changed"):
            self.execute(expected_sha=HEAD)
        self.run.assert_not_called()

    def test_manual_pin_preserves_source_only_no_restart(self):
        self.setup_mocks()
        self.assertIn("SOURCE_ONLY_NO_RESTART", self.execute(expected_sha=HEAD))
        self.run.assert_not_called()

    def test_manual_pin_preserves_ci_hold(self):
        self.setup_mocks(ci=False)
        self.assertIn("WAITING_CI", self.execute(expected_sha=HEAD))
        self.compare.assert_not_called()
        self.run.assert_not_called()

    def test_manual_pin_rejects_unknown_baseline(self):
        self.setup_mocks(local=None, classification=DECISION_RELEASE)
        with self.assertRaises(ComparisonError):
            self.execute(expected_sha=HEAD)
        self.compare.assert_not_called()
        self.run.assert_not_called()

    def test_manual_pin_preserves_classification_denial(self):
        self.setup_mocks(classification="UNRECOGNIZED")
        with self.assertRaisesRegex(RuntimeError, "did not authorize"):
            self.execute(expected_sha=HEAD)
        self.run.assert_not_called()

    def test_manual_pin_preserves_unverified_comparison_denial(self):
        self.setup_mocks()
        self.compare.side_effect = ComparisonError("unverifiable")
        with self.assertRaises(ComparisonError):
            self.execute(expected_sha=HEAD)
        self.run.assert_not_called()


class WatcherCiGreenTests(unittest.TestCase):
    class FakeResponse:
        def __init__(self, payload):
            self.payload = payload
        def __enter__(self):
            return self
        def __exit__(self, *args):
            return False
        def read(self):
            return json.dumps(self.payload).encode()

    def test_ci_green_uses_authenticated_workflow_endpoints_and_exact_sha(self):
        import json
        from unittest.mock import Mock
        runs = {
            "ci.yml": [{
                "name": "CI Verify", "head_sha": HEAD, "head_branch": "develop",
                "event": "push", "status": "completed", "conclusion": "success",
            }],
            "dev-fast-verify.yml": [{
                "name": "DEV Fast Verify", "head_sha": HEAD, "head_branch": "develop",
                "event": "push", "status": "completed", "conclusion": "success",
            }],
        }
        def open_url(req, timeout):
            self.assertIn("Authorization", req.headers)
            self.assertEqual(req.headers["Authorization"], "Bearer test-read-token")
            workflow = "ci.yml" if "/ci.yml/" in req.full_url else "dev-fast-verify.yml"
            return self.FakeResponse({"workflow_runs": runs[workflow]})
        with patch("dev_ci_watcher.subprocess.check_output", return_value="test-read-token\n") as auth, \
             patch("dev_ci_watcher.urlopen", side_effect=open_url):
            ready, verified = watcher.ci_green(HEAD)
        self.assertTrue(ready)
        self.assertEqual(set(verified), {"CI Verify", "DEV Fast Verify"})
        auth.assert_called_once_with(["gh", "auth", "token"], text=True, timeout=10)

    def test_ci_green_rejects_wrong_sha_and_non_push_runs(self):
        runs = {
            "ci.yml": [{
                "name": "CI Verify", "head_sha": BASE, "head_branch": "develop",
                "event": "push", "status": "completed", "conclusion": "success",
            }],
            "dev-fast-verify.yml": [{
                "name": "DEV Fast Verify", "head_sha": HEAD, "head_branch": "develop",
                "event": "workflow_dispatch", "status": "completed", "conclusion": "success",
            }],
        }
        def open_url(req, timeout):
            workflow = "ci.yml" if "/ci.yml/" in req.full_url else "dev-fast-verify.yml"
            return self.FakeResponse({"workflow_runs": runs[workflow]})
        with patch("dev_ci_watcher.subprocess.check_output", return_value="test-read-token\n"), \
             patch("dev_ci_watcher.urlopen", side_effect=open_url):
            ready, verified = watcher.ci_green(HEAD)
        self.assertFalse(ready)
        self.assertEqual(verified, [])

    def test_ci_green_fails_closed_without_read_credential(self):
        with patch("dev_ci_watcher.subprocess.check_output", return_value="\n"):
            with self.assertRaisesRegex(RuntimeError, "credential unavailable"):
                watcher.ci_green(HEAD)


if __name__ == "__main__":
    unittest.main()
