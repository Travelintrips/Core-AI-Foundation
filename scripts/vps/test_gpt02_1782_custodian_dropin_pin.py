"""Read-only test of captured CST-DEV custodian systemd drop-in source.

This is *not* an installer, a live approval, or evidence that a reader is open.
"""
from __future__ import annotations

import hashlib
from pathlib import Path
import unittest

ROOT = Path(__file__).resolve().parents[2]
SOURCE = (
    ROOT / "deploy/ai-coding-standalone-dev"
    / "gpt02-reader-custodian.service.d"
    / "10-readonly-reader-namespace-bind.conf"
)
OBSERVED_VPS_SHA256 = "983692e127cd546ec901204cd1277205ce5b3f80d18548e7b5fffc38c34fae72"
EXPECTED_DIRECTIVES = (
    "BindReadOnlyPaths=/run/credentials/gpt02-owner-ledger-reader:"
    "/run/credentials/gpt02-owner-ledger-reader",
    "BindPaths=/run/credentials/gpt02-reader-custody:"
    "/run/credentials/gpt02-reader-custody",
)


class EffectiveCustodianDropinSourceTests(unittest.TestCase):
    def test_source_bytes_identical_to_observed_effective_vps_dropin(self):
        self.assertTrue(SOURCE.is_file())
        data = SOURCE.read_bytes()
        self.assertEqual(len(data), 420)
        self.assertEqual(hashlib.sha256(data).hexdigest(), OBSERVED_VPS_SHA256)

    def test_only_exact_reader_ro_and_custody_rw_directives(self):
        lines = SOURCE.read_text(encoding="utf-8").splitlines()
        self.assertEqual(lines[0], "[Service]")
        directives = tuple(
            line for line in lines[1:]
            if line and not line.lstrip().startswith("#")
        )
        self.assertEqual(directives, EXPECTED_DIRECTIVES)
        # No timer, privilege escalation, command, issuer or activation intent.
        self.assertNotIn("[Install]", lines)
        self.assertFalse(any(line.startswith("Exec") for line in directives))
        self.assertFalse(any(line.startswith("LoadCredential") for line in directives))


if __name__ == "__main__":
    unittest.main()
