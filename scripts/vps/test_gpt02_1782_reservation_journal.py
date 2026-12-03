"""Adversarial staged-only reservation tests; no runtime paths mutated."""
import copy
from pathlib import Path
import tempfile
import unittest

from gpt02_1782_reservation_journal import (
    JournalRejected, stage_offline_reservation,
)
from gpt02_1782_reservation_preflight import validate_intent_consistency
from test_gpt02_1782_reservation_preflight import fixture, NOW
import gpt02_1782_attempt_context as context


class JournalTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="gpt02-staged-")
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.root.chmod(0o700)
        self.intent, self.doc = fixture()
        self.match = validate_intent_consistency(self.intent, self.doc, observed_ms=NOW)

    def test_staged_evidence_is_not_authorization(self):
        report = stage_offline_reservation(self.root, self.doc, self.match)
        self.assertEqual(report.state, "STAGED_OFFLINE_ONLY")
        self.assertFalse(report.execution_permitted)
        self.assertFalse(report.reader_e2e_verified)
        self.assertEqual(len(list(self.root.iterdir())), 2)

    def test_same_intent_never_reused(self):
        stage_offline_reservation(self.root, self.doc, self.match)
        with self.assertRaisesRegex(JournalRejected, "INTENT_ALREADY_CONSUMED"):
            stage_offline_reservation(self.root, self.doc, self.match)

    def test_interruption_is_not_retryable(self):
        for stage in ["after_fence", "after_context", "after_snapshot"]:
            with self.subTest(stage=stage), tempfile.TemporaryDirectory(prefix="gpt02-staged-") as directory:
                p = Path(directory)
                p.chmod(0o700)
                with self.assertRaisesRegex(JournalRejected, "INJECTED_INTERRUPTION"):
                    stage_offline_reservation(p, self.doc, self.match, simulate_failure_at=stage)
                with self.assertRaises(JournalRejected):
                    stage_offline_reservation(p, self.doc, self.match)

    def test_refuses_live_registry(self):
        with self.assertRaises(JournalRejected):
            stage_offline_reservation(context.ROOT, self.doc, self.match)

    def test_refuses_unrelated_and_symlink_test_root(self):
        with tempfile.TemporaryDirectory(prefix="unrelated-") as directory:
            p = Path(directory)
            p.chmod(0o700)
            with self.assertRaises(JournalRejected):
                stage_offline_reservation(p, self.doc, self.match)
            link = self.root / "gpt02-staged-link"
            link.symlink_to(p, target_is_directory=True)
            with self.assertRaises(JournalRejected):
                stage_offline_reservation(link, self.doc, self.match)

    def test_rejects_injected_authority(self):
        from dataclasses import replace
        with self.assertRaises(JournalRejected):
            stage_offline_reservation(self.root, self.doc,
                                      replace(self.match, execution_permitted=True))

    def test_rejects_modified_context(self):
        changed = copy.deepcopy(self.doc)
        changed["workerAttestationSha256"] = "f"*64
        with self.assertRaises(JournalRejected):
            stage_offline_reservation(self.root, changed, self.match)


if __name__ == "__main__":
    unittest.main()
