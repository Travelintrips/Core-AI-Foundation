"""Root-owned temporary filesystem fixtures; no real services or credentials."""
from pathlib import Path
import os
import tempfile
import unittest
from unittest.mock import patch

import gpt02_1782_attempt_context as context
from gpt02_1782_disposable_registry import reserve_disposable, ReservationBlocked
from gpt02_1782_disposable_retirement import retire_disposable, PHASES
from test_gpt02_1782_attempt_context import CLOSED, document, GID, OTHER


@unittest.skipUnless(os.geteuid() == 0 and os.getegid() == 0,
                     "root-owned disposable filesystem required")
class RetirementTests(unittest.TestCase):
    def setUp(self):
        t = tempfile.TemporaryDirectory(prefix=".test-gpt02-reserve-", dir="/var/lib")
        self.addCleanup(t.cleanup)
        self.root = Path(t.name)
        self.root.chmod(0o700)
        (self.root / "generations").mkdir(mode=0o700)
        (self.root / "used-intents").mkdir(mode=0o700)
        for name, value in (
            ("ROOT", self.root),
            ("CLOSED_SHA256", context.digest(CLOSED)),
            ("CLOSED_BYTES", len(CLOSED)),
        ):
            p = patch.object(context, name, value)
            p.start()
            self.addCleanup(p.stop)
        self.doc = document()
        self.reserved = reserve_disposable(self.root, self.doc, CLOSED)

    def retire(self, *, inject=""):
        return retire_disposable(self.root, GID, self.reserved.context_sha256,
                                 "e" * 64, closed_at_ms=100000, inject_at=inject)

    def test_complete_closeout_yields_idle_but_never_e2e(self):
        self.assertEqual(context.resolve_active().generation_id, GID)
        result = self.retire()
        self.assertEqual(result.state, "TERMINAL_CLOSED_DISPOSABLE_ONLY")
        self.assertFalse(result.actual_closeout_verified)
        self.assertFalse(result.reader_e2e_verified)
        self.assertFalse(result.reserve_permitted)
        self.assertIsNone(context.resolve_active())
        self.assertEqual(context.inspect_registry()["state"], "IDLE_CLOSED_UNVERIFIED")
        self.assertTrue((self.root / "used-intents" / (GID + ".json")).is_file())

    def test_retired_id_cannot_replay(self):
        self.retire()
        with self.assertRaises(ReservationBlocked):
            self.retire()
        with self.assertRaises(ReservationBlocked):
            reserve_disposable(self.root, self.doc, CLOSED)

    def test_crash_at_every_boundary_stays_nonreplayable(self):
        for phase in sorted(PHASES - {""}):
            with self.subTest(phase=phase):
                with tempfile.TemporaryDirectory(prefix=".test-gpt02-reserve-",
                                                 dir="/var/lib") as directory:
                    root = Path(directory)
                    root.chmod(0o700)
                    (root / "generations").mkdir(mode=0o700)
                    (root / "used-intents").mkdir(mode=0o700)
                    with patch.object(context, "ROOT", root):
                        record = reserve_disposable(root, self.doc, CLOSED)
                        with self.assertRaisesRegex(ReservationBlocked, "INJECTED_CLOSE_INTERRUPTION"):
                            retire_disposable(root, GID, record.context_sha256,
                                              "e"*64, closed_at_ms=100000, inject_at=phase)
                        with self.assertRaises(ReservationBlocked):
                            retire_disposable(root, GID, record.context_sha256,
                                              "e"*64, closed_at_ms=100000)
                        with self.assertRaises(ReservationBlocked):
                            reserve_disposable(root, self.doc, CLOSED)
                        if phase == "after_active":
                            self.assertIsNone(context.resolve_active())
                        else:
                            self.assertEqual(context.inspect_registry()["state"], "UNRESOLVED")
                        self.assertTrue((root / "used-intents" / (GID + ".json")).is_file())

    def test_second_generation_uses_new_intent_while_preserving_both_fences(self):
        self.retire()
        second = document(gid=OTHER)
        second["canonicalNonce"] = "E" * 43
        second["canonicalClaimId"] = "55555555-5555-4555-8555-555555555555"
        result = reserve_disposable(self.root, second, CLOSED)
        self.assertEqual(result.generation_id, OTHER)
        self.assertEqual(context.resolve_active().generation_id, OTHER)
        second_terminal = retire_disposable(
            self.root, OTHER, result.context_sha256, "f" * 64,
            closed_at_ms=200000)
        self.assertFalse(second_terminal.reader_e2e_verified)
        self.assertIsNone(context.resolve_active())
        self.assertEqual(len(list((self.root / "generations").iterdir())), 2)
        self.assertEqual(set(p.name for p in (self.root / "used-intents").iterdir()),
                         {GID + ".json", OTHER + ".json"})
        for item in (self.doc, second):
            with self.assertRaises(ReservationBlocked):
                reserve_disposable(self.root, item, CLOSED)

    def test_corrupt_retired_history_blocks_a_fresh_generation(self):
        self.retire()
        original = self.root / "generations" / GID / "terminal.json"
        original.write_bytes(b'{"schema":"invalid"}')
        second = document(gid=OTHER)
        with self.assertRaises(ReservationBlocked):
            reserve_disposable(self.root, second, CLOSED)
        self.assertFalse((self.root / "used-intents" / (OTHER+".json")).exists())

    def test_missing_historic_fence_blocks_new_intent(self):
        self.retire()
        (self.root / "used-intents" / (GID + ".json")).unlink()
        with self.assertRaises(ReservationBlocked):
            reserve_disposable(self.root, document(gid=OTHER), CLOSED)

    def test_invalid_inputs_do_not_mutate(self):
        for digest, moment in ((True, 100000), ("invalid", 100000),
                               ("e"*64, True), ("e"*64, 0)):
            with self.subTest(digest=digest, moment=moment):
                with self.assertRaises(ReservationBlocked):
                    retire_disposable(self.root, GID, self.reserved.context_sha256,
                                      digest, closed_at_ms=moment)
        self.assertTrue((self.root / "active.json").is_file())
        self.assertFalse((self.root / "generations" / GID / "terminal.json").exists())

    def test_bad_active_pointer_denies_before_terminal(self):
        (self.root / "active.json").write_bytes(b'{"unknown":true}')
        with self.assertRaises(ReservationBlocked):
            self.retire()
        self.assertFalse((self.root / "generations" / GID / "terminal.json").exists())

    def test_other_generation_denies(self):
        with self.assertRaises(ReservationBlocked):
            retire_disposable(self.root, "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
                              self.reserved.context_sha256,
                              "e"*64, closed_at_ms=100000)
        self.assertFalse((self.root / "generations" / GID / "terminal.json").exists())

    def test_live_root_is_hard_forbidden(self):
        with self.assertRaises(ReservationBlocked):
            retire_disposable(Path("/var/lib/gpt02-1782-reader-attempts-dev"),
                              GID, self.reserved.context_sha256,
                              "e"*64, closed_at_ms=100000)


if __name__ == "__main__":
    unittest.main()
