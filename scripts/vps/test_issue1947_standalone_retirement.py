"""Regression checks for the retired #1947 standalone DEV prototypes."""
from pathlib import Path
import subprocess
import unittest

import dev_source_only_release_gate as gate


ROOT = Path(__file__).resolve().parents[2]
API = "artifacts/api-server/src/"


class StandaloneRetirementTest(unittest.TestCase):
    def test_shared_api_has_no_prototype_mount(self):
        app = (ROOT / API / "app.ts").read_text(encoding="utf-8")
        for marker in (
            "createEngineeringOwnerOtpRouter",
            "/api/engineering-owner-review",
            "/api/engineering-stage2-p1-review",
            "engineering-owner-otp",
            "engineering-stage2-design",
            "engineering-stage2-policy-b",
            "engineeringPhase0Cutover",
        ):
            with self.subTest(marker=marker):
                self.assertNotIn(marker, app)

    def test_retired_sources_are_absent(self):
        paths = subprocess.check_output(
            ["git", "ls-files", "-z"], cwd=ROOT, text=True,
        ).split("\0")
        retired = sorted(path for path in paths if path and (
            gate.is_held_owner_otp_path(path)
            or gate.is_held_stage2_review_path(path)
            or path.startswith((
                API + "engineering-stage2-policy-b-",
                API + "routes/engineering-stage2-policy-b-",
                API + "services/engineeringPhase0CutoverExistingPorts.",
                API + "services/engineeringPhase0CutoverOptional.",
            ))
        ))
        self.assertEqual(retired, [])

    def test_reintroducing_either_prototype_still_blocks_a_mixed_release(self):
        cases = (
            ("routes/engineering-owner-otp-http.ts",
             "ISSUE1947_OWNER_OTP_RELEASE_AUTH_UNVERIFIED"),
            ("services/engineeringStage2ReviewAttestation.ts",
             "ISSUE1947_STAGE2_REVIEW_RELEASE_AUTH_UNVERIFIED"),
        )
        for path, reason in cases:
            with self.subTest(path=path):
                result = gate._classify_files([
                    {"filename": API + "app.ts", "status": "modified"},
                    {"filename": API + path, "status": "added"},
                ])
                self.assertEqual(result["decision"], "BLOCK_UNVERIFIED")
                self.assertEqual(result["reason"], reason)
                self.assertFalse(result["prod_permitted"])
                self.assertFalse(result["worker_dispatch_permitted"])
                self.assertFalse(result["changes_made"])


if __name__ == "__main__":
    unittest.main()
