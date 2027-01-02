"""Synthetic Docker identity readbacks at the production source rollback boundary."""
import unittest
from unittest.mock import patch
import deploy_dev_release as release

class ReleaseIdentityIntegration(unittest.TestCase):
    def setUp(self):
        self.image = "sha256:" + "b" * 64
        self.cid = "a" * 64
        self.attempt = "c" * 32
        self.sha = "d" * 40
        self.name = "cst-dev-canary-" + "d" * 12
        self.meta = {"Id": self.cid, "Name": "/" + self.name,
                     "Image": self.image,
                     "Config": {"Labels": {"cst.dev.release-attempt": self.attempt, "cst.dev.commit": self.sha}}}

    def test_exact_removal_uses_immutable_id(self):
        with patch.object(release, "list_occupants", return_value=[self.cid]), \
                patch.object(release, "inspect", return_value=self.meta), \
                patch.object(release, "command") as command:
            release.remove_canary(self.name, self.image, self.sha, self.attempt)
            command.assert_called_once_with("docker", "rm", "-f", self.cid)

    def test_unrelated_canary_preserved(self):
        self.meta["Config"]["Labels"]["cst.dev.release-attempt"] = "e" * 32
        with patch.object(release, "list_occupants", return_value=[self.cid]), \
                patch.object(release, "inspect", return_value=self.meta), \
                patch.object(release, "command") as command:
            with self.assertRaisesRegex(RuntimeError, "IDENTITY_UNVERIFIED"):
                release.remove_canary(self.name, self.image, self.sha, self.attempt)
            command.assert_not_called()

    def test_no_candidate_is_noop(self):
        with patch.object(release, "list_occupants", return_value=[]), \
                patch.object(release, "command") as command:
            release.remove_canary(self.name, self.image, self.sha, self.attempt)
            command.assert_not_called()

    def test_ambiguous_occupant_refused(self):
        with patch.object(release, "list_occupants", return_value=[self.cid, "e" * 64]), \
                patch.object(release, "command") as command:
            with self.assertRaisesRegex(RuntimeError, "OCCUPANT_UNVERIFIED"):
                release.remove_canary(self.name, self.image, self.sha, self.attempt)
            command.assert_not_called()

    def test_other_project_scope_rejected(self):
        with patch.object(release, "command") as command:
            with self.assertRaisesRegex(RuntimeError, "SCOPE_INVALID"):
                release.list_occupants("ai-core-prod-api")
            command.assert_not_called()

    def test_mutable_image_denied_before_config(self):
        with patch.object(release, "env_guard") as guard:
            with self.assertRaisesRegex(RuntimeError, "TARGET_INVALID"):
                release.start(release.DEV, 18082, "mutable:tag", "a" * 40,
                              attempt_id=self.attempt)
            guard.assert_not_called()
    def test_failed_cleanup_preserves_primary_and_cleans_temp(self):
        from pathlib import Path
        from tempfile import TemporaryDirectory
        with TemporaryDirectory() as root:
            temp = Path(root) / "staging"
            temp.mkdir()
            primary = RuntimeError("initial rollback failure")
            with patch.object(release, "remove_canary", side_effect=RuntimeError("foreign")):
                release.cleanup_failed_attempt(self.name, self.image, self.sha, self.attempt, temp, primary)
            self.assertFalse(temp.exists())
            self.assertEqual(str(primary), "initial rollback failure")
            self.assertIn("DEV_RELEASE_CLEANUP_FAILED=RuntimeError", primary.__notes__)

    def test_cleanup_without_primary_is_not_silently_successful(self):
        from pathlib import Path
        from tempfile import TemporaryDirectory
        with TemporaryDirectory() as root:
            temp = Path(root) / "staging"
            temp.mkdir()
            with patch.object(release, "remove_canary", side_effect=RuntimeError("foreign")):
                with self.assertRaisesRegex(RuntimeError, "foreign"):
                    release.cleanup_failed_attempt(self.name, self.image, self.sha, self.attempt, temp, None)
            self.assertFalse(temp.exists())
    def test_wrong_commit_label_preserved(self):
        self.meta["Config"]["Labels"]["cst.dev.commit"] = "e" * 40
        with patch.object(release, "list_occupants", return_value=[self.cid]), \
                patch.object(release, "inspect", return_value=self.meta), \
                patch.object(release, "command") as command:
            with self.assertRaisesRegex(RuntimeError, "IDENTITY_UNVERIFIED"):
                release.remove_canary(self.name, self.image, self.sha, self.attempt)
            command.assert_not_called()

    def test_static_foreign_tree_preserved(self):
        from pathlib import Path
        from tempfile import TemporaryDirectory
        with TemporaryDirectory() as root:
            live = Path(root) / "live"
            previous = Path(root) / "previous"
            live.mkdir()
            previous.mkdir()
            (live / "foreign").write_text("do not delete")
            with patch.object(release, "STATIC", live):
                with self.assertRaisesRegex(RuntimeError, "STATIC_OCCUPANT_UNVERIFIED"):
                    release.restore_static(previous, (0,0))
            self.assertTrue((live / "foreign").exists())
            self.assertTrue(previous.exists())

    def test_static_exact_staging_restores_backup(self):
        from pathlib import Path
        from tempfile import TemporaryDirectory
        with TemporaryDirectory() as root:
            live = Path(root) / "live"
            previous = Path(root) / "previous"
            live.mkdir()
            previous.mkdir()
            (previous / "old").write_text("original")
            identity = (live.stat().st_dev, live.stat().st_ino)
            with patch.object(release, "STATIC", live):
                release.restore_static(previous, identity)
            self.assertEqual((live / "old").read_text(), "original")
            self.assertFalse(previous.exists())
