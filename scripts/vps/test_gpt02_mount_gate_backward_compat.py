"""Offline canonical-mount compatibility regression; does not read secrets or deploy."""
from __future__ import annotations
import importlib.util
from pathlib import Path
import unittest
from unittest.mock import patch

SOURCE = Path(__file__).with_name("gpt02_superadmin_reader_mount_gate.py")
spec = importlib.util.spec_from_file_location("gpt02_mount_compat_candidate", SOURCE)
gate = importlib.util.module_from_spec(spec)
spec.loader.exec_module(gate)


class CanonicalMountBackCompatTests(unittest.TestCase):
    def test_legacy_public_exports_preserved(self):
        for name in (
            "ReaderMountDenied", "_public_key", "_regular_root_file",
            "_root_parents", "get_custody_mounts", "get_reader_mounts",
            "get_worker_issuer_mounts", "validate_custody_configuration",
            "validate_release_environment", "validate_worker_issuer_configuration",
            "validate_worker_issuer_environment",
        ):
            with self.subTest(name=name):
                self.assertTrue(callable(getattr(gate, name, None)))

    def test_canonical_opt_in_is_independent_and_disabled_by_default(self):
        # Disabled canonical does not imply enabling the historical reader.
        self.assertFalse(gate.validate_canonical_publication_environment({
            "APP_ENV": "development", "NODE_ENV": "development",
            gate.READER_FLAG: "false",
        }))
        with patch.object(Path, "lstat", side_effect=AssertionError("NO_FILES")), \
             patch.object(Path, "iterdir", side_effect=AssertionError("NO_DIR")):
            self.assertEqual(gate.get_canonical_publication_mounts(
                enabled=False, environment="development", production=False), ())

    def test_canonical_production_and_invalid_flags_fail_before_file_access(self):
        for environment, production in (("production", True), ("development", True)):
            with self.subTest(environment=environment, production=production):
                with patch.object(Path, "lstat", side_effect=AssertionError("NO_FILES")):
                    with self.assertRaisesRegex(gate.ReaderMountDenied, "CANONICAL_MOUNT_DEV_ONLY"):
                        gate.get_canonical_publication_mounts(
                            enabled=True, environment=environment, production=production)
        with self.assertRaisesRegex(gate.ReaderMountDenied, "CANONICAL_FEATURE_FLAG_INVALID"):
            gate.get_canonical_publication_mounts(
                enabled=1, environment="development", production=False)

    def test_canonical_missing_public_custody_fails_closed(self):
        with patch.object(Path, "lstat", side_effect=FileNotFoundError()):
            with self.assertRaisesRegex(gate.ReaderMountDenied, "CANONICAL_PUBLIC_DIRECTORY_UNAVAILABLE"):
                gate.get_canonical_publication_mounts(
                    enabled=True, environment="development", production=False)

    def test_invalid_canonical_project_and_handoff_are_denied(self):
        settings = {
            "APP_ENV": "development", "NODE_ENV": "development",
            "SUPABASE_URL_DEV": "https://" + gate.DEV_PROJECT + ".supabase.co",
            gate.CANONICAL_PUBLICATION_FLAG: "true",
        }
        with self.assertRaisesRegex(gate.ReaderMountDenied, "CANONICAL_HANDOFF_NOT_ENABLED"):
            gate.validate_canonical_publication_configuration(settings)
        with self.assertRaisesRegex(gate.ReaderMountDenied, "CANONICAL_PROJECT_MISMATCH"):
            gate.validate_canonical_publication_configuration({
                **settings, "GPT02_DEV_CUSTODY_HANDOFF_ENABLED": "true",
                "SUPABASE_URL_DEV": "https://wrong-project.supabase.co",
            })


if __name__ == "__main__":
    unittest.main()
