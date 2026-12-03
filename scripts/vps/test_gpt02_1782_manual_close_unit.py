"""Source-only CST-DEV manual close-only service boundary.

The generation-bound primary and secondary timers are separate reviewed
sources. This candidate is not installed, enabled, or wired to any timer.
"""
from pathlib import Path
import unittest

UNIT = (
    Path(__file__).resolve().parents[2]
    / "deploy/ai-coding-standalone-dev"
    / "gpt02-1782-reader-attempt-close@.service"
)
EXEC = (
    "ExecStart=/usr/bin/python3 "
    "/usr/local/sbin/gpt02_1782_reader_attempt.py close --generation %i"
)


class ManualCloseUnitSourceTests(unittest.TestCase):
    def test_exact_dormant_service_invocation(self):
        raw = UNIT.read_text(encoding="utf-8")
        directives = [
            line.strip() for line in raw.splitlines()
            if line.strip() and not line.lstrip().startswith("#")
        ]
        self.assertIn("[Unit]", directives)
        self.assertIn("[Service]", directives)
        self.assertNotIn("[Install]", directives)
        self.assertNotIn("[Timer]", directives)
        self.assertIn("Type=oneshot", directives)
        self.assertIn("User=root", directives)
        self.assertIn("Group=root", directives)
        self.assertIn("Environment=GPT02_CLOSE_ONLY_RECOVERY_ENABLED=true", directives)
        self.assertEqual([v for v in directives if v.startswith("ExecStart=")], [EXEC])
        self.assertFalse(any(v.startswith(("ExecStartPre=", "ExecStartPost=",
                                           "ExecStop=", "ExecReload="))
                             for v in directives))
        self.assertFalse(any(v.startswith(("Wants=", "Requires=", "WantedBy=",
                                           "RequiredBy=", "OnActiveSec="))
                             for v in directives))

    def test_minimal_close_only_sandbox(self):
        lines = UNIT.read_text(encoding="utf-8").splitlines()
        directives = {
            line.strip() for line in lines
            if line.strip() and not line.lstrip().startswith("#")
        }
        for mandatory in (
            "NoNewPrivileges=yes",
            "ProtectSystem=strict",
            "ProtectHome=yes",
            "ReadWritePaths=/etc/nginx",
            "PrivateDevices=yes",
            "PrivateTmp=yes",
            "RestrictNamespaces=yes",
            "RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6",
            "TimeoutStartSec=85s",
            "UMask=0077",
            "MemoryMax=96M",
        ):
            self.assertIn(mandatory, directives)
        self.assertFalse(any(
            token in "\n".join(directives) for token in
            ("ALTER ROLE", "CREATE ROLE", "nginx -s reload",
             "systemctl enable", "systemctl start", "systemd-run",
             "reader-attempt-open", "reserve --", "run-once", "retire-closed")
        ))


if __name__ == "__main__":
    unittest.main()
