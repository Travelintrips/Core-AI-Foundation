"""Disposable SQLite reservation fixture, not an operational custody ledger.

The real broker must use its separately authorized durable ledger. These
tests use only generated public grant metadata, never credential input.
"""
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import sqlite3
import tempfile
import unittest

def init(path):
    with sqlite3.connect(path) as c:
        c.execute("CREATE TABLE reservations (nonce TEXT PRIMARY KEY, run_id TEXT UNIQUE NOT NULL, digest TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('RESERVED','FAILED','CONSUMED')))")

def reserve_fixture(path, nonce, run_id, digest):
    # A committed reservation is a permanent tombstone, not a retry token.
    with sqlite3.connect(path, timeout=5) as c:
        c.execute("BEGIN IMMEDIATE")
        try:
            c.execute("INSERT INTO reservations VALUES (?,?,?,'RESERVED')",(nonce,run_id,digest))
        except sqlite3.IntegrityError:
            return False
        return True

class ReservationFixtureTest(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory(prefix="cst-custody-qa-")
        self.addCleanup(self.tmp.cleanup)
        self.db=Path(self.tmp.name)/"dummy.sqlite"
        init(self.db)

    def reserve(self, nonce="a"*32, run_id="123", digest="b"*64):
        return reserve_fixture(self.db,nonce,run_id,digest)

    def test_concurrent_reservation_only_one_wins(self):
        with ThreadPoolExecutor(max_workers=8) as pool:
            results=list(pool.map(lambda _: self.reserve(),range(8)))
        self.assertEqual(results.count(True),1)
        with sqlite3.connect(self.db) as c:
            self.assertEqual(c.execute("SELECT COUNT(*) FROM reservations").fetchone()[0],1)

    def test_restart_after_reservation_never_reopens_nonce(self):
        self.assertTrue(self.reserve())
        # Simulate caller loss after commit; reopen the persistent fixture.
        self.assertFalse(self.reserve())
        with sqlite3.connect(self.db) as c:
            self.assertEqual(c.execute("SELECT state FROM reservations").fetchone()[0],"RESERVED")

    def test_nonce_or_run_id_rebinding_rejected(self):
        self.assertTrue(self.reserve())
        self.assertFalse(self.reserve(run_id="124"))
        self.assertFalse(self.reserve(nonce="c"*32,digest="d"*64))

    def test_failed_and_consumed_are_permanent(self):
        self.assertTrue(self.reserve())
        self.assertTrue(self.reserve(nonce="c"*32,run_id="124"))
        with sqlite3.connect(self.db) as c:
            c.execute("UPDATE reservations SET state='FAILED' WHERE run_id='123'")
            c.execute("UPDATE reservations SET state='CONSUMED' WHERE run_id='124'")
        self.assertFalse(self.reserve())
        self.assertFalse(self.reserve(nonce="c"*32,run_id="124"))

if __name__=="__main__":
    unittest.main()
