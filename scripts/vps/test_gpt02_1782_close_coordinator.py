"""Offline-only security regression for the CST-DEV close-only coordinator hook.

Every positive case mocks the installed systemd context and close-only
subprocess. No host file, credential, Nginx, timer or live generation is read.
"""
import json
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import gpt02_1782_reader_attempt as controller

GID = "35698828-28d1-46d9-8223-5cd82aa50364"
SHA = "a" * 64


def child_message(**override):
    item = {
        "scope": controller.SCOPE,
        "generationId": GID,
        "contextSha256": SHA,
        "recovery": "GENERATION_CLOSED_503_VERIFIED",
        "coordination": "MATCH",
        "nginx_http503_json_no_store": True,
        "existing_guard_invoked": False,
        "owner_authorization_granted": False,
        "watcher_timer_resumed": False,
        "readerE2eVerified": False,
        "jobCheckpointChanged": False,
        "action": "KEEP_GATE_CLOSED",
    }
    item.update(override)
    return json.dumps(item).encode()


class CloseOnlyCoordinatorTests(unittest.TestCase):
    def test_missing_or_unknown_generation_never_launches(self):
        with patch.object(controller.subprocess, "run", side_effect=AssertionError):
            for args in (
                ["close"],
                ["close", "--generation", "00000000-0000-0000-0000-000000000000"],
                ["close", "--generation", GID, "--claim", GID],
                ["close", "--generation", GID, "--intent", GID],
                ["inspect", "--generation", GID],
                ["reserve", "--generation", GID],
                ["close", "--generation", GID, "--backup", "/etc/nginx/other"],
            ):
                with self.subTest(args=args):
                    code, state = controller.command(args)
                    self.assertEqual(code, 2)
                    self.assertEqual(state["state"], "INVALID_ARGUMENT")
                    self.assertFalse(state["executionPermitted"])

    def test_source_tree_never_performs_live_close_even_as_root(self):
        with (
            patch.object(controller.os, "geteuid", return_value=0),
            patch.object(controller.os, "getegid", return_value=0),
            patch.dict(controller.os.environ, {
                "INVOCATION_ID": "synthetic-ci",
                "GPT02_CLOSE_ONLY_RECOVERY_ENABLED": "true",
            }, clear=True),
            patch.object(controller.context, "read_root_file", side_effect=AssertionError),
            patch.object(controller.subprocess, "run", side_effect=AssertionError),
        ):
            code, item = controller.command(["close", "--generation", GID])
        self.assertEqual(code, 2)
        self.assertEqual(item["state"], "CLOSE_SYSTEMD_INSTALLED_CONTEXT_REQUIRED")
        self.assertFalse(item["closeMayHaveRun"])
        self.assertFalse(item["readerE2eVerified"])

    def test_missing_root_or_systemd_rejected_before_any_io(self):
        for uid, gid, env in (
            (1000, 0, {"INVOCATION_ID": "x", "GPT02_CLOSE_ONLY_RECOVERY_ENABLED": "true"}),
            (0, 1000, {"INVOCATION_ID": "x", "GPT02_CLOSE_ONLY_RECOVERY_ENABLED": "true"}),
            (0, 0, {"GPT02_CLOSE_ONLY_RECOVERY_ENABLED": "true"}),
            (0, 0, {"INVOCATION_ID": "x"}),
        ):
            with (
                self.subTest(uid=uid, gid=gid, env=env),
                patch.object(controller, "__file__", str(controller.LIVE_CONTROLLER)),
                patch.object(controller.os, "geteuid", return_value=uid),
                patch.object(controller.os, "getegid", return_value=gid),
                patch.dict(controller.os.environ, env, clear=True),
                patch.object(controller.context, "read_root_file", side_effect=AssertionError),
                patch.object(controller.subprocess, "run", side_effect=AssertionError),
            ):
                code, item = controller.command(["close", "--generation", GID])
                self.assertEqual(code, 2)
                self.assertEqual(item["state"], "CLOSE_SYSTEMD_INSTALLED_CONTEXT_REQUIRED")
                self.assertFalse(item["closeMayHaveRun"])

    def installed(self):
        return (
            patch.object(controller, "__file__", str(controller.LIVE_CONTROLLER)),
            patch.object(controller.os, "geteuid", return_value=0),
            patch.object(controller.os, "getegid", return_value=0),
            patch.dict(controller.os.environ, {
                "INVOCATION_ID": "fixture-only",
                "GPT02_CLOSE_ONLY_RECOVERY_ENABLED": "true",
            }, clear=True),
            patch.object(controller.context, "read_root_file",
                         return_value=SimpleNamespace(data=b"fixture-only")),
        )

    def test_pinned_fallback_drift_rejected_without_subprocess(self):
        with self.installed()[0], self.installed()[1], self.installed()[2], self.installed()[3], self.installed()[4], (
            patch.object(controller.context, "digest", return_value="0"*64)
        ), patch.object(controller.subprocess, "run", side_effect=AssertionError):
            code, item = controller.command(["close", "--generation", GID])
        self.assertEqual(code, 2)
        self.assertEqual(item["state"], "CLOSE_FALLBACK_SOURCE_DRIFT")
        self.assertFalse(item["closeMayHaveRun"])

    def test_failed_fallback_read_cannot_claim_child_invoked(self):
        patches = self.installed()
        with patches[0], patches[1], patches[2], patches[3], (
            patch.object(controller.context, "read_root_file",
                         side_effect=OSError("private detail redacted"))
        ), patch.object(controller.subprocess, "run", side_effect=AssertionError("must not run")):
            code, item = controller.command(["close", "--generation", GID])
        self.assertEqual(code, 2)
        self.assertEqual(item["state"], "CLOSE_RESULT_UNVERIFIED")
        self.assertFalse(item["closeMayHaveRun"])
        self.assertFalse(item["readerE2eVerified"])
        self.assertNotIn("private detail", str(item))

    def test_valid_close_only_delegate_never_promotes_to_owner_e2e(self):
        args = []
        def child(command, **kwargs):
            args.append((command, kwargs))
            return SimpleNamespace(returncode=0, stdout=child_message())
        patches = self.installed()
        with patches[0], patches[1], patches[2], patches[3], patches[4], (
            patch.object(controller.context, "digest", return_value=controller.FALLBACK_PIN)
        ), patch.object(controller.subprocess, "run", side_effect=child):
            code, item = controller.command(["close", "--generation", GID])
        self.assertEqual(code, 0)
        self.assertEqual(item["state"], "GENERATION_CLOSED_503_VERIFIED")
        self.assertTrue(item["closeMayHaveRun"])
        for flag in ("executionPermitted", "reservePermitted", "openPermitted",
                     "readerE2eVerified", "jobCheckpointChanged",
                     "ownerAuthorizationGranted", "watcherTimerResumed"):
            self.assertFalse(item[flag])
        self.assertEqual(args[0][0], [
            "/usr/bin/python3", str(controller.LIVE_FALLBACK),
            "--close-only", "--generation", GID,
        ])
        self.assertEqual(args[0][1]["timeout"], 75)
        self.assertEqual(args[0][1]["stderr"], controller.subprocess.DEVNULL)

    def test_forged_or_unresolved_result_can_never_claim_success(self):
        cases = [
            (0, child_message(scope="PROD")),
            (0, child_message(generationId="a" * 36)),
            (0, child_message(contextSha256="z" * 64)),
            (0, child_message(nginx_http503_json_no_store=False)),
            (0, child_message(readerE2eVerified=True)),
            (0, child_message(jobCheckpointChanged=True)),
            (0, child_message(watcher_timer_resumed=True)),
            (0, child_message(coordination="UNRESOLVED")),
            (3, child_message(recovery="CLOSED_POINTER_UNRESOLVED", coordination="UNRESOLVED")),
            (0, b'{"scope":"x","scope":"x"}'),
            (0, b"not json"),
            (0, b"x"*8193),
            (2, child_message()),
        ]
        for returncode, stdout in cases:
            patches = self.installed()
            with self.subTest(returncode=returncode, stdout=stdout[:35]), (
                patches[0]
            ), patches[1], patches[2], patches[3], patches[4], (
                patch.object(controller.context, "digest", return_value=controller.FALLBACK_PIN)
            ), patch.object(controller.subprocess, "run",
                            return_value=SimpleNamespace(returncode=returncode, stdout=stdout)):
                code, item = controller.command(["close", "--generation", GID])
                self.assertEqual(code, 2)
                self.assertEqual(item["state"], "CLOSE_RESULT_UNVERIFIED")
                self.assertTrue(item["closeMayHaveRun"])
                self.assertFalse(item["readerE2eVerified"])

    def test_timeout_is_not_misreported_as_no_side_effect(self):
        patches = self.installed()
        with patches[0], patches[1], patches[2], patches[3], patches[4], (
            patch.object(controller.context, "digest", return_value=controller.FALLBACK_PIN)
        ), patch.object(controller.subprocess, "run",
                        side_effect=controller.subprocess.TimeoutExpired("closer", 75)):
            code, item = controller.command(["close", "--generation", GID])
        self.assertEqual(code, 2)
        self.assertEqual(item["state"], "CLOSE_RESULT_UNVERIFIED")
        self.assertTrue(item["closeMayHaveRun"])


if __name__ == "__main__":
    unittest.main()
