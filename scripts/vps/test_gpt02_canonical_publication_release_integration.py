#!/usr/bin/env python3
"""Isolated public-proof mount and DEV start contract; no real processes/secrets."""
from __future__ import annotations

import contextlib
import importlib.util
import io
import os
import stat
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import gpt02_superadmin_reader_mount_gate as gate
from test_gpt02_superadmin_reader_mount_gate import public_configuration

SPEC = importlib.util.spec_from_file_location("canonical_release_test", Path(__file__).with_name("deploy_dev_release.py"))
release = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(release)
SHA = "b" * 40


def canonical_values():
    return {
        **public_configuration(), gate.READER_FLAG: "false",
        gate.CANONICAL_PUBLICATION_FLAG: "true", release.HANDOFF_FLAG: "true",
        gate.WORKER_ISSUER_FLAG: "true",
    }


class CanonicalConfigurationTests(unittest.TestCase):
    def test_default_off_is_strict_and_does_not_inspect_files(self):
        with patch.object(Path, "lstat", side_effect=AssertionError("no file IO")), \
                patch.object(Path, "iterdir", side_effect=AssertionError("no file IO")):
            self.assertFalse(gate.validate_canonical_publication_environment({}))
            self.assertEqual(gate.get_canonical_publication_mounts(enabled=False, environment="production", production=True), ())
            self.assertEqual(release.prepare_canonical_publication_state({}, release.DEV),
                             ("-e", gate.CANONICAL_PUBLICATION_FLAG + "=false"))
            for invalid in (True, 1, "1", " true", '"true"', None):
                with self.subTest(invalid=invalid), self.assertRaises(gate.ReaderMountDenied):
                    gate.validate_canonical_publication_environment({gate.CANONICAL_PUBLICATION_FLAG: invalid})
            with self.assertRaises(gate.ReaderMountDenied):
                gate.get_canonical_publication_mounts(enabled="true", environment="development", production=False)

    def test_dev_project_pilot_and_two_pins_are_required(self):
        values = canonical_values()
        gate.validate_canonical_publication_configuration(values)
        prefix = "GPT02_DEV_CUSTODY_ISSUER_PUBLIC_KEY_SPKI"
        changes = (
            {"APP_ENV": "production"}, {"NODE_ENV": "test"},
            {"SUPABASE_URL_DEV": "https://other-project.supabase.co"},
            {"SUPABASE_URL": "https://other-project.supabase.co"},
            {"SUPABASE_SERVICE_ROLE_KEY": "synthetic-not-a-secret"},
            {release.HANDOFF_FLAG: "false"}, {release.HANDOFF_FLAG: '"true"'},
            {prefix + "_B64": ""}, {prefix + "_SHA256": "0" * 64},
            {prefix + suffix: values["GPT02_DEV_CUSTODY_ATTESTOR_PUBLIC_KEY_SPKI" + suffix]
             for suffix in ("_B64", "_SHA256")},
        )
        with patch.object(Path, "lstat", side_effect=AssertionError("no file IO")):
            for change in changes:
                with self.subTest(fields=list(change)), self.assertRaises(gate.ReaderMountDenied) as caught:
                    gate.validate_canonical_publication_configuration({**values, **change})
                self.assertRegex(str(caught.exception), r"^CANONICAL_[A-Z_]+$")
                self.assertNotIn("synthetic", str(caught.exception))
            with self.assertRaises(gate.ReaderMountDenied):
                gate.get_canonical_publication_mounts(enabled=True, environment="production", production=True)

    def test_canary_and_rollback_are_explicitly_disabled_without_inspection(self):
        with patch.object(Path, "lstat", side_effect=AssertionError("no file IO")), \
                patch.object(release, "command", side_effect=AssertionError("no process")):
            for name in ("cst-dev-canary-" + SHA[:12], "core-ai-dev-prev-test", "ai-core-prod-api"):
                self.assertEqual(release.prepare_canonical_publication_state(canonical_values(), name),
                                 ("-e", gate.CANONICAL_PUBLICATION_FLAG + "=false"))

    def test_environment_parser_preserves_literal_flag_instead_of_activating_quotes(self):
        values = {**canonical_values(), "SUPABASE_DATABASE_URL_DEV": "synthetic-database-reference",
                  "SUPABASE_SERVICE_ROLE_KEY_DEV": "synthetic-service-value", "SESSION_SECRET": "synthetic-session-value"}
        for malformed in ('"true"', "true ", " true"):
            with self.subTest(malformed=malformed), tempfile.TemporaryDirectory() as temporary:
                env = Path(temporary) / "synthetic.env"
                env.write_text("\n".join(key + "=" + value for key, value in {
                    **values, gate.CANONICAL_PUBLICATION_FLAG: malformed}.items()))
                stdout, stderr = io.StringIO(), io.StringIO()
                with patch.object(release, "ENV", env), contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
                    result = release.env_guard()
                self.assertEqual(result[gate.CANONICAL_PUBLICATION_FLAG], malformed)
                self.assertEqual(stdout.getvalue() + stderr.getvalue(), "")
                with self.assertRaisesRegex(gate.ReaderMountDenied, "FEATURE_FLAG_INVALID"):
                    release.prepare_canonical_publication_state(result, release.DEV)


class CanonicalMountAndReleaseTests(unittest.TestCase):
    def setUp(self):
        self.stack = contextlib.ExitStack()
        self.metadata = {}
        for file, mode, size in (
            (gate.WORKER_PROOF, 0o600, 566), (gate.DBA_PROOF, 0o600, 802),
            (gate.READER_FILE, 0o600, 274), (gate.TRUST_CA, 0o644, 200),
            (gate.WORKER_KEY_FILE, 0o600, 48),
        ):
            self.metadata[file] = SimpleNamespace(st_mode=stat.S_IFREG | mode, st_uid=0, st_gid=0, st_nlink=1, st_size=size)
            for parent in file.parents:
                self.metadata.setdefault(parent, SimpleNamespace(st_mode=stat.S_IFDIR | 0o755, st_uid=0, st_gid=0))
        for directory in (gate.CUSTODY_DIR, gate.READER_DIR, gate.WORKER_KEY_DIR, release.HANDOFF_DIR, release.HANDOFF_PROOF_DIR):
            self.metadata[directory] = SimpleNamespace(st_mode=stat.S_IFDIR | 0o700, st_uid=0, st_gid=0)
            for parent in directory.parents:
                self.metadata.setdefault(parent, SimpleNamespace(st_mode=stat.S_IFDIR | 0o755, st_uid=0, st_gid=0))
        self.entries = [gate.WORKER_PROOF, gate.DBA_PROOF]
        self.lstat = self.stack.enter_context(patch.object(Path, "lstat", autospec=True, side_effect=self.stat))
        self.stack.enter_context(patch.object(Path, "stat", autospec=True, side_effect=self.stat))
        self.stack.enter_context(patch.object(Path, "iterdir", autospec=True, side_effect=lambda p: iter(self.entries) if p == gate.CUSTODY_DIR else iter(())))
        self.stack.enter_context(patch.object(Path, "read_text", side_effect=AssertionError("no content read")))
        self.stack.enter_context(patch.object(Path, "read_bytes", side_effect=AssertionError("no content read")))
        self.command = self.stack.enter_context(patch.object(release, "command"))
        self.stack.enter_context(patch.object(release.subprocess, "run", side_effect=AssertionError("real process forbidden")))
        self.stack.enter_context(patch.object(release, "urlopen", side_effect=AssertionError("network forbidden")))
        self.values = canonical_values()
        self.stack.enter_context(patch.object(release, "env_guard", return_value=self.values))
        self.v6check = self.stack.enter_context(patch.object(release, "verify_gpt02_reader_ipv6_network"))

    def tearDown(self):
        self.stack.close()

    def stat(self, path, *args, **kwargs):
        if path not in self.metadata:
            raise FileNotFoundError()
        return self.metadata[path]

    def mounts(self):
        return gate.get_canonical_publication_mounts(enabled=True, environment="development", production=False)

    def test_only_public_directory_mount_without_reader_credential_ca_or_freshness_reads(self):
        for private in (gate.READER_FILE, gate.TRUST_CA, gate.WORKER_KEY_FILE):
            del self.metadata[private]
        expected = ("--mount", f"type=bind,source={gate.CUSTODY_DIR},target={gate.CUSTODY_DIR},readonly")
        self.assertEqual(self.mounts(), expected)
        self.assertEqual(release.prepare_canonical_publication_state(self.values, release.DEV),
                         expected + ("-e", gate.CANONICAL_PUBLICATION_FLAG + "=true"))
        self.command.assert_not_called()
        inspected = {call.args[0] for call in self.lstat.call_args_list}
        self.assertTrue(inspected.isdisjoint({gate.READER_FILE, gate.TRUST_CA, gate.WORKER_KEY_FILE}))

    def test_missing_public_proofs_do_not_create_bootstrap_dependency(self):
        self.entries.clear()
        del self.metadata[gate.WORKER_PROOF]
        del self.metadata[gate.DBA_PROOF]
        self.assertEqual(self.mounts().count("--mount"), 1)
        self.command.assert_not_called()

    def test_unsafe_directory_or_public_file_is_denied(self):
        cases = (
            (gate.CUSTODY_DIR, "st_mode", stat.S_IFLNK | 0o700),
            (gate.CUSTODY_DIR, "st_mode", stat.S_IFDIR | 0o755),
            (gate.CUSTODY_DIR, "st_uid", 1000),
            (gate.CUSTODY_DIR.parent, "st_mode", stat.S_IFDIR | 0o777),
            (gate.WORKER_PROOF, "st_mode", stat.S_IFLNK | 0o600),
            (gate.WORKER_PROOF, "st_nlink", 2),
            (gate.DBA_PROOF, "st_size", 8193),
            (gate.DBA_PROOF, "st_mode", stat.S_IFREG | 0o640),
        )
        for path, field, value in cases:
            old = getattr(self.metadata[path], field)
            with self.subTest(path=str(path), field=field):
                setattr(self.metadata[path], field, value)
                with self.assertRaisesRegex(gate.ReaderMountDenied, "PUBLIC_DIRECTORY_UNSAFE"):
                    self.mounts()
            setattr(self.metadata[path], field, old)
        del self.metadata[gate.CUSTODY_DIR]
        with self.assertRaisesRegex(gate.ReaderMountDenied, "PUBLIC_DIRECTORY_UNAVAILABLE"):
            self.mounts()

    def test_unexpected_directory_entries_are_not_exposed(self):
        self.entries.append(gate.CUSTODY_DIR / "unexpected-input")
        with self.assertRaisesRegex(gate.ReaderMountDenied, "PUBLIC_DIRECTORY_UNSAFE"):
            self.mounts()
        self.command.assert_not_called()

    def test_live_start_with_reader_disabled_never_loads_or_mounts_reader(self):
        release.start(release.DEV, 18082, "sha256:" + "b" * 64, SHA, attempt_id="c" * 32)
        commands = [call.args for call in self.command.call_args_list]
        # Existing independently enabled worker issuer still has its own loader.
        self.assertEqual(commands[0], ("systemctl", "start", "gpt02-reader-custody-worker-attestor-key-loader.service"))
        self.assertEqual(commands[1][:2], ("docker", "run"))
        self.assertEqual(len(commands), 2)
        self.assertNotIn("gpt02-owner-ledger-credential-loader.service", repr(commands))
        self.assertNotIn(str(gate.READER_FILE), repr(commands))
        self.assertNotIn(str(gate.TRUST_CA), repr(commands))
        self.assertIn(self.mounts()[1], commands[1])
        self.assertIn(gate.CANONICAL_PUBLICATION_FLAG + "=true", commands[1])
        self.v6check.assert_not_called()

    def test_disabled_actual_start_has_no_file_or_loader_side_effects(self):
        self.values.update({gate.CANONICAL_PUBLICATION_FLAG: "false", release.HANDOFF_FLAG: "false", gate.WORKER_ISSUER_FLAG: "false"})
        self.lstat.side_effect = AssertionError("disabled stat")
        release.start(release.DEV, 18082, "sha256:" + "b" * 64, SHA, attempt_id="c" * 32)
        self.assertEqual(self.command.call_count, 1)
        argv = self.command.call_args.args
        self.assertEqual(argv[:2], ("docker", "run"))
        self.assertIn(gate.CANONICAL_PUBLICATION_FLAG + "=false", argv)
        self.assertNotIn(f"type=bind,source={gate.CUSTODY_DIR},target={gate.CUSTODY_DIR},readonly", argv)

    def test_canary_actual_start_has_no_canonical_mount_or_authority(self):
        release.start("cst-dev-canary-" + SHA[:12], 18084, "sha256:" + "b" * 64, SHA, attempt_id="c" * 32)
        argv = self.command.call_args.args
        self.assertEqual(argv[:2], ("docker", "run"))
        self.assertIn(gate.CANONICAL_PUBLICATION_FLAG + "=false", argv)
        self.assertNotIn(f"type=bind,source={gate.CUSTODY_DIR},target={gate.CUSTODY_DIR},readonly", argv)
        inspected = {call.args[0] for call in self.lstat.call_args_list}
        self.assertNotIn(gate.CUSTODY_DIR, inspected)

    def test_invalid_pin_stops_before_any_existing_loader_or_docker(self):
        self.values["GPT02_DEV_CUSTODY_ISSUER_PUBLIC_KEY_SPKI_SHA256"] = "0" * 64
        with self.assertRaisesRegex(gate.ReaderMountDenied, "CANONICAL_TRUST_CONFIGURATION_INVALID"):
            release.start(release.DEV, 18082, "sha256:" + "b" * 64, SHA, attempt_id="c" * 32)
        self.command.assert_not_called()

    def test_existing_reader_mount_is_deduplicated_only_when_identical(self):
        self.values[gate.READER_FLAG] = "true"
        release.start(release.DEV, 18082, "sha256:" + "b" * 64, SHA, attempt_id="c" * 32)
        argv = next(call.args for call in self.command.call_args_list if call.args[:2] == ("docker", "run"))
        self.assertEqual(argv.count(self.mounts()[1]), 1)
        self.assertIn(str(gate.READER_FILE), repr(argv))
        options = self.mounts() + ("-e", gate.CANONICAL_PUBLICATION_FLAG + "=true")
        different = ("--mount", self.mounts()[1].replace(",readonly", ""))
        self.assertEqual(release.deduplicate_exact_mounts(options, different), options)


class DirectoryRenameContractTest(unittest.TestCase):
    def test_directory_target_sees_atomic_replacement_instead_of_old_file_inode(self):
        # This proves the returned directory contract using an isolated pinned
        # directory descriptor; it is not a live Docker-mount acceptance claim.
        with tempfile.TemporaryDirectory() as temporary:
            directory = Path(temporary)
            proof = directory / "worker-attestation.json"
            proof.write_bytes(b"historical-public-fixture")
            metadata = SimpleNamespace(st_mode=stat.S_IFDIR | 0o700, st_uid=0, st_gid=0)
            with patch.object(gate, "CUSTODY_DIR", directory), patch.object(gate, "WORKER_PROOF", proof), \
                    patch.object(gate, "DBA_PROOF", directory / "issuer-receipt.json"), \
                    patch.object(Path, "lstat", return_value=metadata), patch.object(gate, "_root_parents", return_value=True), \
                    patch.object(gate, "_regular_root_file", return_value=True):
                mount = gate.get_canonical_publication_mounts(enabled=True, environment="development", production=False)[1]
            self.assertIn("source=" + str(directory) + ",target=" + str(directory) + ",readonly", mount)
            self.assertNotIn(str(proof), mount)
            directory_fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY)
            previous_fd = os.open(proof, os.O_RDONLY)
            try:
                replacement = directory / "authorized-public-fixture.tmp"
                replacement.write_bytes(b"replacement-public-fixture")
                os.replace(replacement, proof)
                current_fd = os.open("worker-attestation.json", os.O_RDONLY, dir_fd=directory_fd)
                try:
                    self.assertEqual(os.read(current_fd, 64), b"replacement-public-fixture")
                    self.assertEqual(os.read(previous_fd, 64), b"historical-public-fixture")
                finally:
                    os.close(current_fd)
            finally:
                os.close(previous_fd)
                os.close(directory_fd)


if __name__ == "__main__":
    unittest.main()
