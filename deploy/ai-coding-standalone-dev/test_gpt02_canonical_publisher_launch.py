import base64
import contextlib
import io
import hashlib
import importlib.util
import json
import unittest
from pathlib import Path
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("canonical_launch", Path(__file__).with_name("gpt02-canonical-publisher-launch.py"))
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


def configuration():
    env = {"APP_ENV": "development", "NODE_ENV": "development", "GPT02_CANONICAL_PUBLISHER_LAUNCH_ENABLED": "true",
           "GPT02_CANONICAL_PUBLISHER_IMAGE_ID": "sha256:" + "a" * 64}
    for i, purpose in enumerate(("ATTESTOR", "ISSUER")):
        der = bytes.fromhex("302a300506032b6570032100") + bytes([i + 1]) * 32
        env[f"GPT02_DEV_CUSTODY_{purpose}_PUBLIC_KEY_SPKI_B64"] = base64.b64encode(der).decode()
        env[f"GPT02_DEV_CUSTODY_{purpose}_PUBLIC_KEY_SPKI_SHA256"] = hashlib.sha256(der).hexdigest()
    return env


class CanonicalLauncherTests(unittest.TestCase):
    def inspect(self, *args):
        if args[0] == "image":
            return configuration()["GPT02_CANONICAL_PUBLISHER_IMAGE_ID"]
        return json.dumps([{"Name": module.NETWORK, "Driver": "bridge", "IPAM": {"Config": [{"Gateway": module.GATEWAY}]}}])

    def test_default_denies_before_any_inspection(self):
        for env in ({}, {**configuration(), "GPT02_CANONICAL_PUBLISHER_LAUNCH_ENABLED": "false"},
                    {**configuration(), "APP_ENV": "production"}):
            with self.assertRaisesRegex(RuntimeError, "CANONICAL_DISABLED"):
                module.build_command(env, inspect=lambda *a: self.fail("unexpected runtime inspection"), inspect_path=lambda *a, **k: self.fail("unexpected path read"))

    def test_separate_container_immutable_runtime_and_restricted_mounts(self):
        paths = []
        command = module.build_command(configuration(), inspect=self.inspect, inspect_path=lambda p, **k: paths.append(str(p)))
        self.assertIn("--pull=never", command)
        self.assertIn(module.NAME, command)
        self.assertIn("172.20.0.1:18893:18893", command)
        self.assertNotIn("172.20.0.1:18892:18892", command)
        self.assertIn("--read-only", command)
        self.assertEqual(command[command.index("--cap-drop") + 1], "ALL")
        mounts = [command[i + 1] for i, item in enumerate(command) if item == "--mount"]
        self.assertIn(f"type=bind,source={module.CUSTODY_DIR / 'issuer-receipt.json'},target={module.CUSTODY_DIR / 'issuer-receipt.json'},readonly", mounts)
        joined = " ".join(command)
        for forbidden in ("docker.sock", "reader.json", "private-key.pkcs8", "consumer-state", "worker-attestor", "--privileged", "--pid=host", "--network=host", "--env-file"):
            self.assertNotIn(forbidden, joined)
        self.assertIn(str(module.TLS_DIR / "server-key.pem"), paths)
        self.assertIn(str(module.CUSTODY_DIR / "issuer-receipt.json"), paths)
        self.assertNotIn("TOKEN", joined)

    def test_only_pinned_existing_image(self):
        with self.assertRaisesRegex(RuntimeError, "CANONICAL_IMAGE_NOT_PINNED"):
            module.build_command({**configuration(), "GPT02_CANONICAL_PUBLISHER_IMAGE_ID": "node:latest"})
        with self.assertRaisesRegex(RuntimeError, "CANONICAL_IMAGE_NOT_PRESENT"):
            module.build_command(configuration(), inspect=lambda *a: "sha256:" + "b" * 64)

    def test_wrong_network_or_bridge_rejected(self):
        for network in ([], [{"Name": "other", "Driver": "bridge", "IPAM": {"Config": [{"Gateway": module.GATEWAY}]}}]):
            with self.assertRaisesRegex(RuntimeError, "CANONICAL_NETWORK_NOT_PINNED"):
                module.build_command(configuration(), inspect=lambda *a: self.inspect(*a) if a[0] == "image" else json.dumps(network))

    def test_both_complete_pins_and_separate_purposes(self):
        env = configuration()
        del env["GPT02_DEV_CUSTODY_ISSUER_PUBLIC_KEY_SPKI_B64"]
        with self.assertRaisesRegex(RuntimeError, "CANONICAL_TRUST_INVALID"):
            module.public_config(env)
        env = configuration()
        for suffix in ("B64", "SHA256"):
            env[f"GPT02_DEV_CUSTODY_ISSUER_PUBLIC_KEY_SPKI_{suffix}"] = env[f"GPT02_DEV_CUSTODY_ATTESTOR_PUBLIC_KEY_SPKI_{suffix}"]
        with self.assertRaisesRegex(RuntimeError, "CANONICAL_TRUST_INVALID"):
            module.public_config(env)

    def test_systemd_view_changes_only_metadata_inspection_not_docker_mounts(self):
        host_paths = []
        alias_paths = []
        host = module.build_command(configuration(), inspect=self.inspect,
                                    inspect_path=lambda p, **k: host_paths.append(p))
        sandbox = module.build_command(configuration(), inspect=self.inspect,
                                       inspect_path=lambda p, **k: alias_paths.append(p),
                                       systemd_public_custody_view=True)
        self.assertEqual(sandbox, host)
        self.assertIn(module.CUSTODY_DIR, host_paths)
        self.assertIn(module.CUSTODY_DIR / "issuer-receipt.json", host_paths)
        self.assertIn(module.SYSTEMD_PUBLIC_CUSTODY_VIEW, alias_paths)
        self.assertIn(module.SYSTEMD_PUBLIC_CUSTODY_VIEW / "issuer-receipt.json", alias_paths)
        self.assertNotIn(module.CUSTODY_DIR, alias_paths)
        self.assertNotIn(module.CUSTODY_DIR / "issuer-receipt.json", alias_paths)
        self.assertNotIn(str(module.SYSTEMD_PUBLIC_CUSTODY_VIEW), " ".join(sandbox))

    def test_unsafe_or_missing_systemd_view_has_no_host_path_fallback(self):
        paths = []

        def inspect_path(path, **kwargs):
            paths.append(path)
            if path == module.SYSTEMD_PUBLIC_CUSTODY_VIEW:
                raise RuntimeError("CANONICAL_PATH_UNSAFE")

        with self.assertRaisesRegex(RuntimeError, "CANONICAL_PATH_UNSAFE"):
            module.build_command(configuration(), inspect=self.inspect, inspect_path=inspect_path,
                                 systemd_public_custody_view=True)
        self.assertNotIn(module.CUSTODY_DIR, paths)
        self.assertNotIn(module.CUSTODY_DIR / "issuer-receipt.json", paths)

    def test_cli_accepts_only_default_or_exact_fixed_view_switch(self):
        self.assertFalse(module.parse_arguments([]))
        self.assertTrue(module.parse_arguments(["--systemd-public-custody-view"]))
        for argv in (["--unknown"], ["--systemd-public-custody-view=/tmp/other"],
                     ["--systemd-public-custody-view", "/tmp/other"],
                     ["--systemd-public-custody-view", "--systemd-public-custody-view"]):
            with self.subTest(argv=argv), patch.object(module, "public_config") as config, \
                    patch.object(module.os, "geteuid") as uid, patch.object(module.os, "getegid") as gid, \
                    patch.object(module, "build_command") as build, patch.object(module.os, "execve") as execute:
                output = io.StringIO()
                with contextlib.redirect_stdout(output):
                    self.assertEqual(module.main(argv), 78)
                self.assertEqual(output.getvalue().strip(), "CANONICAL_ARGUMENTS_INVALID")
                for mock in (config, uid, gid, build, execute):
                    mock.assert_not_called()

    def test_systemd_view_selection_requires_a_boolean_before_native_inspection(self):
        for value in ("true", 1, None):
            with self.assertRaisesRegex(RuntimeError, "CANONICAL_ARGUMENTS_INVALID"):
                module.build_command(configuration(),
                                     inspect=lambda *a: self.fail("unexpected native inspection"),
                                     inspect_path=lambda *a, **k: self.fail("unexpected path read"),
                                     systemd_public_custody_view=value)

    def test_service_exposes_only_exact_public_alias_and_preserves_hardening(self):
        unit = Path(module.__file__).with_name("gpt02-canonical-worker-publisher.service").read_text()
        section = None
        service = {}
        for line in unit.splitlines():
            line = line.strip()
            if line.startswith("["):
                section = line
            elif section == "[Service]" and line and not line.startswith("#"):
                key, value = line.split("=", 1)
                service.setdefault(key, []).append(value)
        self.assertEqual(service["BindReadOnlyPaths"],
                         ["/run/credentials/gpt02-reader-custody:/run/gpt02-canonical-public-custody"])
        self.assertNotIn("BindPaths", service)
        self.assertNotIn("ReadWritePaths", service)
        self.assertEqual(service["ExecStart"],
                         ["/usr/bin/python3 -B /usr/local/libexec/cst-dev/gpt02-canonical-publisher-launch.py --systemd-public-custody-view"])
        for key, value in (("User", "root"), ("Group", "root"), ("Restart", "no"),
                           ("NoNewPrivileges", "yes"), ("ProtectHome", "yes"),
                           ("ProtectSystem", "strict"), ("PrivateTmp", "yes"),
                           ("PrivateDevices", "yes"), ("ProtectKernelTunables", "yes"),
                           ("ProtectKernelModules", "yes"), ("ProtectControlGroups", "yes"),
                           ("RestrictSUIDSGID", "yes"), ("LockPersonality", "yes")):
            self.assertEqual(service[key], [value])
        self.assertNotIn("[Install]", unit)

    def test_no_state_or_certificate_provisioning_in_launcher(self):
        code = Path(module.__file__).read_text()
        for forbidden in ("mkdir(", "openssl", "systemd-creds", "ALTER ROLE", "systemctl", "docker build", "docker pull"):
            self.assertNotIn(forbidden, code)


if __name__ == "__main__":
    unittest.main()
