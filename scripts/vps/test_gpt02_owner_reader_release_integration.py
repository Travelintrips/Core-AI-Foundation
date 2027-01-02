#!/usr/bin/env python3
"""Call the real DEV start() boundary with synthetic config and fake processes."""
from __future__ import annotations

import contextlib
import importlib.util
import io
import json
import stat
import subprocess
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import gpt02_superadmin_reader_mount_gate as gate
from test_gpt02_superadmin_reader_mount_gate import public_configuration

SCRIPT = Path(__file__).with_name("deploy_dev_release.py")
SPEC = importlib.util.spec_from_file_location("tested_owner_reader_release", SCRIPT)
release = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(release)

SHA = "a" * 40
LOADER = ("systemctl", "start", "gpt02-owner-ledger-credential-loader.service")


class RoutineDevWorkerTests(unittest.TestCase):
    def test_legacy_wrapper_rejects_unknown_targets_and_sets_both_flags_once(self):
        source = SCRIPT.parents[2] / "deploy/vps-dev/cst-vps-dev-release.py"
        spec = importlib.util.spec_from_file_location("legacy_release", source)
        legacy = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(legacy)
        with patch.object(legacy, "command") as command:
            for target, sha in (("ai-core-prod-api", SHA), (legacy.DEV, "bad"),
                                ("cst-dev-canary-" + "b" * 12, SHA)):
                with self.assertRaisesRegex(RuntimeError, "DEV_RELEASE_TARGET_INVALID"):
                    legacy.start(target, 18082, "image", sha)
            command.assert_not_called()
            for name, port in ((legacy.DEV, 18082), ("cst-dev-canary-" + SHA[:12], 18084)):
                legacy.start(name, port, "image", SHA)
                argv = command.call_args.args
                self.assertEqual(argv[:2], ("docker", "run"))
                self.assertIn("127.0.0.1:" + str(port) + ":3000", argv)
                for key in ("AI_DEV_SAFE_WORKERS_ENABLED", "AI_DISPATCHER_ENABLED",
                            "AI_SCHEDULER_ENABLED", "AI_PRODUCTION_WORKERS_ALLOWED"):
                    entries = [i for i, arg in enumerate(argv) if str(arg).startswith(key + "=")]
                    self.assertEqual(len(entries), 1)
                    i = entries[0]
                    self.assertGreater(i, argv.index("--env-file") + 1)
                    self.assertEqual(argv[i - 1:i + 1], ("-e", key + "=false"))

    def test_host_overlay_hash_and_launch_contract(self):
        # Host-only overlay. Its full base never belongs in this repository.
        import hashlib
        path = SCRIPT.parents[2] / "deploy/vps-maintenance/cst-vps-dev-workers-off.patch"
        content = path.read_bytes()
        self.assertEqual(hashlib.sha256(content).hexdigest(),
                         "6491bcd5ec959d6942abb6dbdcc2810fc49a1f1a9ce9a3d6d6ec5776185d358d")
        additions = "\n".join(line[1:] for line in content.decode().splitlines()
                              if line.startswith("+") and not line.startswith("+++"))
        self.assertIn('"AI_DISPATCHER_ENABLED": "false"', additions)
        self.assertIn('"AI_DEV_SAFE_WORKERS_ENABLED": "false"', additions)
        self.assertLess(additions.index("require_off(candidate, flags)"),
                        additions.index('command("docker", "start", cid)'))
        self.assertIn("verify_running_profile(cid, flags)", additions)
        self.assertIn("verify_running_profile(previous", additions)
        self.assertEqual(additions.count("issuer_socket=issuer_socket"), 2)


class ReaderReleaseIntegrationTests(unittest.TestCase):
    def setUp(self):
        self.stack = contextlib.ExitStack()
        self.values = public_configuration()
        self.values["SESSION_SECRET"] = "SYNTHETIC_NEVER_PRINT_OR_PASS_AS_ARG"
        self.environment = self.stack.enter_context(patch.object(release, "env_guard", return_value=self.values))
        self.command = self.stack.enter_context(patch.object(release, "command"))
        self.v6check = self.stack.enter_context(patch.object(release, "verify_gpt02_reader_ipv6_network"))
        self.stack.enter_context(patch.object(release.subprocess, "run", side_effect=AssertionError("real process forbidden")))
        self.stack.enter_context(patch.object(release, "urlopen", side_effect=AssertionError("network forbidden")))
        self.stack.enter_context(patch.object(gate, "_root_parents", return_value=True))
        self.files = self.stack.enter_context(patch.object(gate, "_regular_root_file", return_value=True))
        self.directory = SimpleNamespace(st_mode=stat.S_IFDIR | 0o700, st_uid=0, st_gid=0)
        self.lstat = self.stack.enter_context(patch.object(Path, "lstat", return_value=self.directory))
        self.stat = self.stack.enter_context(patch.object(Path, "stat", return_value=self.directory))
        self.stack.enter_context(patch.object(Path, "read_text", side_effect=AssertionError("real config read forbidden")))
        self.stack.enter_context(patch.object(Path, "read_bytes", side_effect=AssertionError("credential read forbidden")))

    def tearDown(self):
        self.stack.close()

    def start(self, live=False):
        release.start("core-ai-dev" if live else "cst-dev-canary-" + SHA[:12], 18082 if live else 18084, "sha256:" + "b" * 64, SHA, attempt_id="c" * 32)

    def test_disabled_actual_start_has_no_protected_file_io_unit_start_or_reader_mounts(self):
        self.values[gate.READER_FLAG] = "false"
        self.files.side_effect = AssertionError("disabled file inspection")
        self.lstat.side_effect = AssertionError("disabled lstat")
        self.stat.side_effect = AssertionError("disabled stat")
        self.start()
        self.assertEqual(self.command.call_count, 1)
        argv = self.command.call_args.args
        self.assertEqual(argv[:2], ("docker", "run"))
        for path in (gate.READER_FILE, gate.TRUST_CA, gate.CUSTODY_DIR):
            self.assertNotIn(str(path), " ".join(map(str, argv)))
        self.files.assert_not_called()
        self.lstat.assert_not_called()
        self.stat.assert_not_called()

    def test_enabled_actual_start_loads_then_mounts_for_both_canary_and_live(self):
        self.start()
        self.start(live=True)
        commands = [call.args for call in self.command.call_args_list]
        self.assertEqual(commands[0], LOADER)
        self.assertEqual(commands[3], LOADER)
        self.assertEqual(self.environment.call_count, 2)
        self.assertEqual(commands[2], ("docker", "network", "connect", release.GPT02_READER_IPV6_NETWORK, "cst-dev-canary-" + SHA[:12]))
        self.assertEqual(commands[5], ("docker", "network", "connect", release.GPT02_READER_IPV6_NETWORK, "core-ai-dev"))
        self.assertEqual(self.v6check.call_count, 2)
        expected = {
            f"type=bind,source={path},target={path},readonly"
            for path in (gate.READER_FILE, gate.TRUST_CA, gate.CUSTODY_DIR)
        }
        for argv in (commands[1], commands[4]):
            self.assertEqual(argv[:2], ("docker", "run"))
            mounts = {argv[index + 1] for index, value in enumerate(argv) if value == "--mount"}
            self.assertTrue(expected.issubset(mounts))
            self.assertFalse(any(str(proof) in mount for proof in (gate.WORKER_PROOF, gate.DBA_PROOF) for mount in mounts))
            self.assertIn("cst.dev.commit=" + SHA, argv)
            self.assertIn("APP_ENV=development", argv)
            self.assertIn("NODE_ENV=development", argv)
            self.assertNotIn(self.values["SESSION_SECRET"], " ".join(map(str, argv)))
            self.assertFalse(any(value in argv for value in ("psql", "systemd-creds", "--privileged")))

    def test_canary_and_live_keep_workers_off_even_with_authorized_reader(self):
        self.start()
        self.start(live=True)
        commands = [call.args for call in self.command.call_args_list]
        canary, live = commands[1], commands[4]

        def one_env(argv, prefix):
            values = [
                argv[index + 1] for index, value in enumerate(argv[:-1])
                if value == "-e" and argv[index + 1].startswith(prefix + "=")
            ]
            self.assertEqual(len(values), 1)
            self.assertGreater(argv.index(values[0]), argv.index("--env-file") + 1)
            return values[0]

        self.assertEqual(one_env(canary, "AI_DISPATCHER_ENABLED"),
                         "AI_DISPATCHER_ENABLED=false")
        self.assertEqual(one_env(canary, "AI_DEV_SAFE_WORKERS_ENABLED"),
                         "AI_DEV_SAFE_WORKERS_ENABLED=false")
        self.assertEqual(one_env(live, "AI_DISPATCHER_ENABLED"),
                         "AI_DISPATCHER_ENABLED=false")
        self.assertEqual(one_env(live, "AI_DEV_SAFE_WORKERS_ENABLED"),
                         "AI_DEV_SAFE_WORKERS_ENABLED=false")
        for argv in (canary, live):
            self.assertIn("AI_PRODUCTION_WORKERS_ALLOWED=false", argv)
            self.assertIn("AI_SCHEDULER_ENABLED=false", argv)
            self.assertIn("AI_INCIDENT_WATCHER_ENABLED=false", argv)

    def test_unexpected_container_or_commit_denied_before_credentials(self):
        for target, commit in (
            ("ai-core-prod-api", SHA),
            ("cst-dev-canary-" + "b" * 12, SHA),
            ("cst-dev-canary-" + SHA[:12], "bad"),
            (release.DEV, "a" * 39),
        ):
            with self.subTest(target=target, commit=commit):
                with self.assertRaisesRegex(RuntimeError,
                    "DEV_RELEASE_(TARGET_INVALID|CONTAINER_NOT_ALLOWLISTED)"):
                    release.start(target, 18084, "sha256:" + "b" * 64, commit, attempt_id="c" * 32)
        self.environment.assert_not_called()
        self.command.assert_not_called()
        self.v6check.assert_not_called()

    def test_handoff_mount_is_live_only_and_disabled_by_default(self):
        self.assertEqual(release.prepare_handoff_state(self.values, release.DEV), ("-e", release.HANDOFF_FLAG + "=false"))
        values = {**self.values, release.HANDOFF_FLAG: "true",
                  "GPT02_DEV_CUSTODY_WORKER_ISSUER_ENABLED": "true",
                  "SUPABASE_URL_DEV": "https://" + release.EXPECTED_DEV_PROJECT + ".supabase.co"}
        self.assertEqual(release.prepare_handoff_state(values, "cst-dev-canary-test"), ("-e", release.HANDOFF_FLAG + "=false"))
        with patch.object(Path, "lstat", return_value=self.directory):
            args = release.prepare_handoff_state(values, release.DEV)
            self.assertEqual(args, ("--mount", f"type=bind,source={release.HANDOFF_DIR},target={release.HANDOFF_DIR}",
                                    "--mount", f"type=bind,source={release.HANDOFF_PROOF_DIR},target={release.HANDOFF_PROOF_DIR},readonly",
                                    "-e", release.HANDOFF_FLAG + "=true"))
        with patch.object(Path, "lstat", side_effect=FileNotFoundError()):
            with self.assertRaisesRegex(RuntimeError, "GPT02_HANDOFF_STATE_UNAVAILABLE"):
                release.prepare_handoff_state(values, release.DEV)
        with self.assertRaisesRegex(RuntimeError, "GPT02_HANDOFF_ISSUER_NOT_READY"):
            release.prepare_handoff_state({**values, "GPT02_DEV_CUSTODY_WORKER_ISSUER_ENABLED":"false"}, release.DEV)

    def test_ipv6_network_rejected_before_loading_reader_or_running_docker(self):
        self.v6check.side_effect = RuntimeError("GPT02_READER_IPV6_NETWORK_UNTRUSTED")
        with self.assertRaisesRegex(RuntimeError, "GPT02_READER_IPV6_NETWORK_UNTRUSTED"):
            self.start()
        self.command.assert_not_called()

    def test_environment_project_or_pin_mismatch_prevents_unit_and_docker(self):
        cases = (
            {"APP_ENV": "production"}, {"NODE_ENV": "test"},
            {"SUPABASE_URL_DEV": "https://other-project.supabase.co"},
            {"GPT02_DEV_CUSTODY_ISSUER_PUBLIC_KEY_SPKI_SHA256": "0" * 64},
        )
        for changed in cases:
            self.environment.return_value = {**self.values, **changed}
            with self.subTest(fields=list(changed)), self.assertRaises(gate.ReaderMountDenied) as caught:
                self.start()
            self.assertRegex(str(caught.exception), r"^READER_[A-Z_]+$")
            self.command.assert_not_called()
        self.files.assert_not_called()

    def test_missing_proof_is_rejected_before_loading_a_credential(self):
        self.files.side_effect = lambda path, **kwargs: path != gate.WORKER_PROOF
        with self.assertRaisesRegex(gate.ReaderMountDenied, "CUSTODY_PROOF_FILE_UNAVAILABLE"):
            self.start()
        self.command.assert_not_called()

    def test_loader_startup_failure_never_starts_docker(self):
        self.command.side_effect = subprocess.CalledProcessError(1, LOADER)
        with self.assertRaises(subprocess.CalledProcessError):
            self.start()
        self.assertEqual([call.args for call in self.command.call_args_list], [LOADER])

    def test_successful_unit_without_a_valid_reader_mount_never_starts_docker(self):
        self.files.side_effect = lambda path, **kwargs: path != gate.READER_FILE
        with self.assertRaisesRegex(gate.ReaderMountDenied, "CREDENTIAL_CUSTODY_INVALID"):
            self.start()
        self.assertEqual([call.args for call in self.command.call_args_list], [LOADER])


class OwnerReaderIpv6NetworkTests(unittest.TestCase):
    def test_exact_network_allowed_and_wrong_network_rejected(self):
        expected = {
            "Name": release.GPT02_READER_IPV6_NETWORK, "Driver": "bridge",
            "Internal": False, "EnableIPv6": True,
            "Options": {"com.docker.network.bridge.name": release.GPT02_READER_IPV6_BRIDGE},
            "IPAM": {"Config": [
                {"Subnet": release.GPT02_READER_IPV6_SUBNET},
                {"Subnet": release.GPT02_READER_IPV4_SUBNET},
            ]},
            "Containers": {"x": {"Name": "core-ai-dev"}},
        }
        with patch.object(release, "command", return_value=json.dumps([expected])):
            release.verify_gpt02_reader_ipv6_network()
        old_release = {**expected, "Containers": {
            "old": {"Name": "core-ai-dev-prev-20261125171639"},
            "canary": {"Name": "cst-dev-canary-" + SHA[:12]},
        }}
        with patch.object(release, "command", return_value=json.dumps([old_release])):
            release.verify_gpt02_reader_ipv6_network()
        for altered in (
            {**expected, "EnableIPv6": False},
            {**expected, "Internal": True},
            {**expected, "Containers": {"x": {"Name": "ai-task189-other"}}},
            {**expected, "IPAM": {"Config": [{"Subnet": "fd76:189:ac:53::/64"}]}},
        ):
            with patch.object(release, "command", return_value=json.dumps([altered])):
                with self.assertRaisesRegex(RuntimeError, "GPT02_READER_IPV6_NETWORK_UNTRUSTED"):
                    release.verify_gpt02_reader_ipv6_network()


class OwnerPagePreservationTests(unittest.TestCase):
    def test_owner_page_is_preserved_as_public_static_without_secrets(self):
        with tempfile.TemporaryDirectory() as base:
            source = Path(base) / "owner-template.html"
            destination = Path(base) / "public"
            destination.mkdir()
            source.write_bytes(b"<html>Terbitkan sebagai Owner custody-attestation" + b"_" * 1024 + b"</html>")
            meta = SimpleNamespace(st_mode=stat.S_IFREG | 0o600,st_uid=0,st_gid=0,st_size=source.stat().st_size)
            with patch.object(release,"GPT02_OWNER_PAGE_SOURCE",source),patch.object(Path,"lstat",return_value=meta):
                release.preserve_gpt02_worker_approval_ui(destination)
            output=destination / "gpt02-worker-attestation.html"
            self.assertEqual(source.read_bytes(),output.read_bytes())
            self.assertEqual(output.stat().st_mode & 0o777,0o644)


class SyntheticEnvironmentTests(unittest.TestCase):
    def test_real_environment_guard_returns_the_feature_values_without_printing_them(self):
        # A synthetic env file only; never touch the deployment's real env file.
        values = {
            **public_configuration(), "SUPABASE_DATABASE_URL_DEV": "synthetic-database-reference",
            "SUPABASE_SERVICE_ROLE_KEY_DEV": "synthetic-service-value", "SESSION_SECRET": "synthetic-session-value",
        }
        with tempfile.TemporaryDirectory() as directory:
            env = Path(directory) / "synthetic.env"
            env.write_text("\n".join(key + "=" + value for key, value in values.items()))
            stdout, stderr = io.StringIO(), io.StringIO()
            with patch.object(release, "ENV", env), contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
                self.assertEqual(release.env_guard(), values)
            self.assertEqual(stdout.getvalue() + stderr.getvalue(), "")


if __name__ == "__main__":
    unittest.main()
