#!/usr/bin/env python3
"""Issue1947 Stage-2 deterministic late-create reconciliation QA ONLY.

Stdlib-only; fake daemon, disposable SQLite journal, no Docker/HTTP/Supabase.
Not a production implementation, migration, approval or deployment gate.
"""
from __future__ import annotations
import sqlite3
import tempfile
import unittest
from pathlib import Path


class DaemonUncertain(Exception):
    pass


class FakeDaemon:
    """Models only the contract we would *require* from an authoritative adapter."""

    def __init__(self):
        self.objects = {}
        self.pending = set()
        self.available = True
        self.authoritative = True
        self.remove_fails = False
        self.removed = []

    def _ready(self):
        if not self.available:
            raise DaemonUncertain("DAEMON_UNAVAILABLE")

    def begin(self, name):
        self._ready()
        self.pending.add(name)

    def finish(self, name, cid, label):
        self._ready()
        assert name in self.pending
        self.pending.remove(name)
        self.objects[name] = {"name": name, "cid": cid, "label": label}

    def fail(self, name):
        self.pending.discard(name)

    def inspect(self, name):
        self._ready()
        item = self.objects.get(name)
        return dict(item) if item else None

    def is_quiescent(self, name):
        self._ready()
        if not self.authoritative:
            raise DaemonUncertain("PENDING_STATE_NOT_AUTHORITATIVE")
        return name not in self.pending

    def remove_exact(self, name, cid):
        self._ready()
        if self.remove_fails:
            raise DaemonUncertain("REMOVE_UNAVAILABLE")
        item = self.objects.get(name)
        if item and item["cid"] == cid:
            del self.objects[name]
            self.removed.append((name, cid))
            return True
        raise DaemonUncertain("CID_CHANGED_DURING_CLEANUP")


class Journal:
    def __init__(self, path):
        self.path = path
        with sqlite3.connect(path) as con:
            con.execute("""CREATE TABLE IF NOT EXISTS intentions (
                op TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE,
                label TEXT NOT NULL, cid TEXT, status TEXT NOT NULL
            )""")

    def begin(self, op):
        if not op.isalnum() or len(op) > 64:
            raise ValueError("INVALID_OPERATION")
        name = "qa1947-" + op
        label = "qa1947/" + op
        with sqlite3.connect(self.path) as con:
            con.execute("INSERT INTO intentions VALUES (?,?,?,?,?)",
                        (op, name, label, None, "PENDING"))
        return name, label

    def get(self, op):
        with sqlite3.connect(self.path) as con:
            result = con.execute(
                "SELECT name,label,cid,status FROM intentions WHERE op=?",
                (op,)).fetchone()
        return result

    def bind_cid(self, op, cid):
        if not cid.startswith("sha256:") or len(cid) < 12:
            raise ValueError("BAD_CID")
        with sqlite3.connect(self.path) as con:
            updated = con.execute(
                "UPDATE intentions SET cid=? WHERE op=? AND status='PENDING'",
                (cid, op)).rowcount
        if updated != 1:
            raise ValueError("BIND_NOT_PENDING")

    def close(self, op):
        with sqlite3.connect(self.path) as con:
            con.execute(
                "UPDATE intentions SET status='CLOSED' WHERE op=? AND status='PENDING'",
                (op,))


def reconcile(journal, daemon, op):
    record = journal.get(op)
    if record is None:
        return "DENY_MISSING_JOURNAL"
    name, label, expected_cid, status = record
    if status == "CLOSED":
        return "ALREADY_CLOSED"
    if status != "PENDING" or name != "qa1947-" + op or label != "qa1947/" + op:
        return "DENY_UNTRUSTED_RECORD"
    try:
        observed = daemon.inspect(name)
        if observed is not None:
            if (observed["name"] != name or observed["label"] != label
                    or (expected_cid is not None and expected_cid != observed["cid"])):
                return "DENY_IDENTITY_MISMATCH"
            daemon.remove_exact(name, observed["cid"])
        # Absence is NOT enough: an async create may complete later.
        if not daemon.is_quiescent(name):
            return "CLEANUP_UNCERTAIN"
        if daemon.inspect(name) is not None:
            return "CLEANUP_UNCERTAIN"
        journal.close(op)
        return "CLOSED_VERIFIED"
    except DaemonUncertain:
        return "CLEANUP_UNCERTAIN"


class LifecycleTests(unittest.TestCase):
    def setUp(self):
        self.scratch = tempfile.TemporaryDirectory(prefix="issue1947-late-create-")
        self.addCleanup(self.scratch.cleanup)
        self.dbpath = str(Path(self.scratch.name) / "journal.sqlite")
        self.store = Journal(self.dbpath)
        self.daemon = FakeDaemon()

    def register(self, op="a1"):
        name, label = self.store.begin(op)
        return name, label

    def create(self, op="a1", cid="sha256:aaaaaaaaaaaaa"):
        name, label = self.register(op)
        self.daemon.begin(name)
        self.daemon.finish(name, cid, label)
        return name, label, cid

    def test_01_durable_intent_precedes_any_daemon_create(self):
        name, label = self.register()
        self.assertEqual(self.store.get("a1"), (name, label, None, "PENDING"))
        self.assertEqual(self.daemon.objects, {})

    def test_02_pending_create_no_container_does_not_close(self):
        name, _ = self.register()
        self.daemon.begin(name)
        self.assertEqual(reconcile(self.store, self.daemon, "a1"), "CLEANUP_UNCERTAIN")
        self.assertEqual(self.store.get("a1")[3], "PENDING")

    def test_03_late_create_followed_by_scoped_cleanup(self):
        name, label = self.register()
        self.daemon.begin(name)
        self.assertEqual(reconcile(self.store, self.daemon, "a1"), "CLEANUP_UNCERTAIN")
        self.daemon.finish(name, "sha256:aaaaaaaaaaaaa", label)
        self.assertEqual(reconcile(self.store, self.daemon, "a1"), "CLOSED_VERIFIED")
        self.assertFalse(self.daemon.objects)

    def test_04_creation_failure_can_close_only_after_quiescence(self):
        name, _ = self.register()
        self.daemon.begin(name)
        self.assertEqual(reconcile(self.store, self.daemon, "a1"), "CLEANUP_UNCERTAIN")
        self.daemon.fail(name)
        self.assertEqual(reconcile(self.store, self.daemon, "a1"), "CLOSED_VERIFIED")

    def test_05_daemon_unavailable_keeps_intent_pending(self):
        self.register()
        self.daemon.available = False
        self.assertEqual(reconcile(self.store, self.daemon, "a1"), "CLEANUP_UNCERTAIN")
        self.assertEqual(self.store.get("a1")[3], "PENDING")

    def test_06_non_authoritative_daemon_keeps_intent_pending(self):
        self.register()
        self.daemon.authoritative = False
        self.assertEqual(reconcile(self.store, self.daemon, "a1"), "CLEANUP_UNCERTAIN")

    def test_07_wrong_label_no_effect(self):
        name, _, _ = self.create()
        self.daemon.objects[name]["label"] = "other-owner"
        self.assertEqual(reconcile(self.store, self.daemon, "a1"), "DENY_IDENTITY_MISMATCH")
        self.assertIn(name, self.daemon.objects)

    def test_08_wrong_cid_no_effect(self):
        name, _, _ = self.create()
        self.store.bind_cid("a1", "sha256:bbbbbbbbbbbbb")
        self.assertEqual(reconcile(self.store, self.daemon, "a1"), "DENY_IDENTITY_MISMATCH")
        self.assertIn(name, self.daemon.objects)

    def test_09_missing_cid_exact_name_and_label_cleanup(self):
        self.create()
        self.assertIsNone(self.store.get("a1")[2])
        self.assertEqual(reconcile(self.store, self.daemon, "a1"), "CLOSED_VERIFIED")

    def test_10_two_jobs_are_isolated(self):
        a, _, _ = self.create("a1", "sha256:aaaaaaaaaaaaa")
        b, _, _ = self.create("b2", "sha256:bbbbbbbbbbbbb")
        self.assertEqual(reconcile(self.store, self.daemon, "a1"), "CLOSED_VERIFIED")
        self.assertNotIn(a, self.daemon.objects)
        self.assertIn(b, self.daemon.objects)
        self.assertEqual(reconcile(self.store, self.daemon, "b2"), "CLOSED_VERIFIED")

    def test_11_reconciliation_is_idempotent(self):
        self.create()
        self.assertEqual(reconcile(self.store, self.daemon, "a1"), "CLOSED_VERIFIED")
        self.assertEqual(reconcile(self.store, self.daemon, "a1"), "ALREADY_CLOSED")
        self.assertEqual(len(self.daemon.removed), 1)

    def test_12_journal_survives_process_restart(self):
        self.create()
        restarted_store = Journal(self.dbpath)
        self.assertEqual(reconcile(restarted_store, self.daemon, "a1"), "CLOSED_VERIFIED")
        self.assertEqual(self.store.get("a1")[3], "CLOSED")

    def test_13_remove_failure_is_not_hidden(self):
        name, _, _ = self.create()
        self.daemon.remove_fails = True
        self.assertEqual(reconcile(self.store, self.daemon, "a1"), "CLEANUP_UNCERTAIN")
        self.assertIn(name, self.daemon.objects)

    def test_14_reconcile_after_remove_before_close(self):
        self.create()
        self.daemon.objects.clear()  # simulates crash after exact removal
        self.assertEqual(reconcile(self.store, self.daemon, "a1"), "CLOSED_VERIFIED")

    def test_15_unknown_operation_cannot_remove(self):
        self.create()
        self.assertEqual(reconcile(self.store, self.daemon, "unknown"), "DENY_MISSING_JOURNAL")
        self.assertEqual(len(self.daemon.objects), 1)

    def test_16_duplicate_operation_does_not_override_record(self):
        self.register()
        with self.assertRaises(sqlite3.IntegrityError):
            self.register()
        self.assertEqual(self.store.get("a1")[3], "PENDING")

    def test_17_stale_cid_cannot_be_rebound_after_close(self):
        self.create()
        reconcile(self.store, self.daemon, "a1")
        with self.assertRaises(ValueError):
            self.store.bind_cid("a1", "sha256:ccccccccccccc")

    def test_18_pending_after_object_removed_does_not_close(self):
        name, label = self.register()
        self.daemon.begin(name)
        self.daemon.objects[name] = {
            "name": name, "cid": "sha256:aaaaaaaaaaaaa", "label": label}
        self.assertEqual(reconcile(self.store, self.daemon, "a1"), "CLEANUP_UNCERTAIN")
        self.assertEqual(self.store.get("a1")[3], "PENDING")
        # Even a second create must be detected and cleaned.
        self.daemon.finish(name, "sha256:bbbbbbbbbbbbb", label)
        self.assertEqual(reconcile(self.store, self.daemon, "a1"), "CLOSED_VERIFIED")

    def test_19_corrupt_journal_identity_denied(self):
        self.register()
        with sqlite3.connect(self.dbpath) as con:
            con.execute("UPDATE intentions SET label=? WHERE op='a1'", ("wrong",))
        self.assertEqual(reconcile(self.store, self.daemon, "a1"), "DENY_UNTRUSTED_RECORD")

    def test_20_unknown_terminal_state_denied(self):
        self.register()
        with sqlite3.connect(self.dbpath) as con:
            con.execute("UPDATE intentions SET status=? WHERE op='a1'", ("DONE_FAKE",))
        self.assertEqual(reconcile(self.store, self.daemon, "a1"), "DENY_UNTRUSTED_RECORD")


if __name__ == "__main__":
    unittest.main(verbosity=2)
