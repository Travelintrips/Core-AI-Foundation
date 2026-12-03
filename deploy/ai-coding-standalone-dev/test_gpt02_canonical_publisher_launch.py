import base64
import hashlib
import importlib.util
import json
import unittest
from pathlib import Path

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

    def test_no_state_or_certificate_provisioning_in_launcher(self):
        code = Path(module.__file__).read_text()
        for forbidden in ("mkdir(", "openssl", "systemd-creds", "ALTER ROLE", "systemctl", "docker build", "docker pull"):
            self.assertNotIn(forbidden, code)


if __name__ == "__main__":
    unittest.main()
