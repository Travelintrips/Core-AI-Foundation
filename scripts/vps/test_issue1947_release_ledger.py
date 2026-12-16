"""Run the candidate's projection SELECTs locally. PG17 CI covers DDL and access control."""
import json
import sqlite3
import unittest
from pathlib import Path

from test_issue1947_release_provider import ProviderFixture
from test_issue1947_release_receipts import OWNER, STAGE, digest


class LedgerProjectionTests(ProviderFixture, unittest.TestCase):
    def setUp(self):
        super().setUp()
        self.db = sqlite3.connect(":memory:")
        self.addCleanup(self.db.close)
        self.db.create_function("fixture_now", 0, self.clock)
        self.reader = None
        self.db.create_function("fixture_user", 0, lambda: self.reader)
        self.db.executescript("""
            CREATE TABLE receipts (
                receipt_sha256 TEXT PRIMARY KEY, payload BLOB, channel TEXT, receipt_id TEXT,
                issued_at INTEGER, expires_at INTEGER, stage2_receipt_sha256 TEXT,
                release_scope TEXT, issuer TEXT
            );
            CREATE TABLE terminal_events (receipt_sha256 TEXT, event_kind TEXT);
        """)
        sql = Path(__file__).with_name("issue1947_release_ledger_candidate.sql").read_text()
        for name in ("eligible", "stage2_receipts", "owner_receipts"):
            begin, end = f"-- begin {name}\n", f"-- end {name}"
            self.assertEqual(sql.count(begin), 1)
            self.assertEqual(sql.count(end), 1)
            query = sql.split(begin)[1].split(end)[0]
            query = query.replace("cst_dev_release_1947_store.", "").replace("cst_dev_release_1947.", "")
            query = query.replace("EXTRACT(EPOCH FROM statement_timestamp())", "fixture_now()")
            query = query.replace("CURRENT_USER", "fixture_user()")
            self.db.execute(f"CREATE VIEW {name} AS " + query)

    def insert(self, kind):
        raw = self.data[kind]
        doc = json.loads(raw)
        self.db.execute("INSERT INTO receipts VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)", (
            digest(raw), raw, "stage2" if kind == STAGE else "owner", doc["receipt_id"],
            doc["issued_at"], doc["expires_at"], doc.get("stage2_receipt_sha256"),
            json.dumps(doc["release"], sort_keys=True), doc["issuer"]))

    def pair(self, **changes):
        self.bind_packet(**changes)
        self.insert(STAGE)
        self.insert(OWNER)
        self.db.commit()

    def check_views(self, *, stage, owner):
        for view, kind, expected in (("stage2_receipts", STAGE, stage), ("owner_receipts", OWNER, owner)):
            self.reader = "fixture_ledger_stage" if kind == STAGE else "fixture_ledger_owner"
            rows = self.db.execute(f"SELECT * FROM {view}")
            self.assertEqual([c[0] for c in rows.description], ["receipt_sha256", "payload", "state"])
            raw = self.data[kind]
            want = [(digest(raw), raw, "CURRENT_UNSPENT")] if expected else []
            self.assertEqual(rows.fetchall(), want, view)
            self.reader = "fixture_ledger_owner" if kind == STAGE else "fixture_ledger_stage"
            self.assertEqual(self.db.execute(f"SELECT * FROM {view}").fetchall(), [], view)

    def test_issuance_inclusive_and_expiry_exclusive(self):
        self.pair(owner={"expires_at": 1350})
        for now, stage, owner in ((929, False, False), (930, True, False), (950, True, True),
                                  (1349, True, True), (1350, True, False), (1400, False, False)):
            with self.subTest(now=now):
                self.clock.return_value = now
                self.check_views(stage=stage, owner=owner)

    def test_stage_expiry_hides_unexpired_owner(self):
        self.pair(stage={"expires_at": 1300})
        self.clock.return_value = 1300
        self.check_views(stage=False, owner=False)

    def test_terminal_events_are_scoped_and_invalidate_dependents(self):
        self.pair()
        for kind in (STAGE, OWNER):
            for event in ("SPENT", "REVOKED"):
                with self.subTest(kind=kind, event=event):
                    self.db.execute("INSERT INTO terminal_events VALUES (?, ?)",
                                    (digest(self.data[kind]), event))
                    self.check_views(stage=kind == OWNER, owner=False)
                    self.db.rollback()

    def test_new_review_cannot_reactivate_a_revoked_pair(self):
        self.pair()
        self.db.execute("INSERT INTO terminal_events VALUES (?, 'REVOKED')",
                        (digest(self.data[STAGE]),))
        self.bind_packet(stage={"receipt_id": "c"*32})
        self.insert(STAGE)
        self.check_views(stage=True, owner=False)

    def test_owner_must_name_the_exact_stage_receipt(self):
        self.pair(owner={"stage2_receipt_sha256": "f"*64})
        self.check_views(stage=True, owner=False)

    def test_owner_cannot_precede_review(self):
        self.pair(owner={"issued_at": 929})
        self.check_views(stage=True, owner=False)

    def test_same_issuer_is_insufficient(self):
        self.pair(owner={"issuer": "STAGE-channel"})
        self.check_views(stage=True, owner=False)

    def test_different_bundle_is_another_release(self):
        self.pair(owner={"release": self.release | {"bundle_sha256": "f"*64}})
        self.check_views(stage=True, owner=False)
