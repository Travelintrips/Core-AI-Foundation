#!/usr/bin/env python3
"""Root-only disposable filesystem tests; never touch live registry."""
import hashlib
import os
from pathlib import Path
import tempfile
from concurrent.futures import ThreadPoolExecutor
import unittest
from unittest.mock import patch

import gpt02_1782_attempt_context as context
from gpt02_1782_disposable_registry import (
    reserve_disposable, ReservationBlocked, PHASES, _root_fd,
)
from test_gpt02_1782_attempt_context import CLOSED, document, GID


@unittest.skipUnless(os.geteuid() == 0 and os.getegid() == 0,
                     "Protected inode tests require disposable root runner")
class RegistryTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory(prefix=".test-gpt02-reserve-",
                                           dir="/var/lib")
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.root.chmod(0o700)
        (self.root / "generations").mkdir(mode=0o700)
        (self.root / "used-intents").mkdir(mode=0o700)
        p = patch.object(context, "CLOSED_SHA256", hashlib.sha256(CLOSED).hexdigest())
        p.start();self.addCleanup(p.stop)
        p = patch.object(context, "CLOSED_BYTES", len(CLOSED))
        p.start();self.addCleanup(p.stop)
        p = patch.object(context, "ROOT", self.root)
        p.start();self.addCleanup(p.stop)
        self.doc = document()

    def test_complete_layout_is_readable_by_real_generation_resolver(self):
        before = context.inspect_registry()
        self.assertEqual(before["state"], "IDLE_CLOSED_UNVERIFIED")
        result = reserve_disposable(self.root,self.doc,CLOSED)
        self.assertFalse(result.execution_permitted)
        self.assertFalse(result.reader_e2e_verified)
        observed = context.resolve_active(purpose="boot")
        self.assertEqual(observed.generation_id,GID)
        self.assertEqual(observed.context_sha256,result.context_sha256)
        self.assertEqual(observed.snapshot_bytes,CLOSED)
        self.assertEqual(observed.coordination,"MATCH")
        self.assertEqual(context.resolve_fenced_bound(GID).coordination,"MATCH")

    def test_fence_prevents_replay_even_after_complete(self):
        reserve_disposable(self.root,self.doc,CLOSED)
        with self.assertRaises(ReservationBlocked):
            reserve_disposable(self.root,self.doc,CLOSED)

    def test_every_crash_requires_reconciliation_not_retry(self):
        for phase in sorted(PHASES - {""}):
            with self.subTest(phase=phase):
                with tempfile.TemporaryDirectory(prefix=".test-gpt02-reserve-",
                                                 dir="/var/lib") as directory:
                    root=Path(directory)
                    root.chmod(0o700)
                    (root/"generations").mkdir(mode=0o700)
                    (root/"used-intents").mkdir(mode=0o700)
                    with patch.object(context,"ROOT",root):
                        with self.assertRaisesRegex(ReservationBlocked, "INJECTED_CRASH"):
                            reserve_disposable(root,self.doc,CLOSED,inject_at=phase)
                        with self.assertRaises(ReservationBlocked):
                            reserve_disposable(root,self.doc,CLOSED)
                        if phase == "after_fence":
                            self.assertEqual(
                                context.inspect_registry()["state"],"UNRESOLVED")
                        elif phase != "after_active":
                            self.assertNotEqual(
                                context.inspect_registry()["state"],"GENERATION_RESERVED")

    def test_two_parallel_writers_only_one_succeeds(self):
        def call(_):
            try:
                return reserve_disposable(self.root,self.doc,CLOSED).state
            except ReservationBlocked:
                return "BLOCKED"
        with ThreadPoolExecutor(max_workers=2) as pool:
            results=list(pool.map(call,(1,2)))
        self.assertEqual(results.count("DISPOSABLE_LAYOUT_COMPLETE_ONLY"),1)
        self.assertEqual(results.count("BLOCKED"),1)

    def test_refuses_unknown_files_and_corrupt_registry(self):
        (self.root/"active.json").write_bytes(b"untrusted")
        with self.assertRaises(ReservationBlocked):
            reserve_disposable(self.root,self.doc,CLOSED)

    def test_symlink_is_never_followed(self):
        (self.root/"generations").rmdir()
        (self.root/"generations").symlink_to("/var/lib",target_is_directory=True)
        with self.assertRaises((ReservationBlocked, OSError, context.ContextError)):
            reserve_disposable(self.root,self.doc,CLOSED)

    def test_invalid_snapshot_never_consumes_intent(self):
        with self.assertRaisesRegex(ReservationBlocked,"SNAPSHOT_PIN_MISMATCH"):
            reserve_disposable(self.root,self.doc,CLOSED+b"tampered")
        self.assertEqual(os.listdir(self.root/"used-intents"),[])

    def test_live_registry_path_forbidden_even_if_context_root_is_overridden(self):
        with patch.object(context,"ROOT",Path("/var/lib/gpt02-1782-reader-attempts-dev")):
            with self.assertRaisesRegex(ReservationBlocked,"LIVE_REGISTRY_NOT_ALLOWED"):
                _root_fd(context.ROOT)

    def test_untrusted_generation_identity_refused(self):
        bad=dict(self.doc)
        bad["generationId"]="../other"
        with self.assertRaises(ReservationBlocked):
            reserve_disposable(self.root,bad,CLOSED)
        self.assertEqual(os.listdir(self.root/"used-intents"),[])


if __name__ == "__main__":
    unittest.main()
