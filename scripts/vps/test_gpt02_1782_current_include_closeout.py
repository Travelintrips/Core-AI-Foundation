#!/usr/bin/env python3
"""Offline PR280/281 compatibility: real file IO only in disposable fixtures.

No host service, live config, credential, network or database is touched.
Production pins are asserted separately; fixture-only globals model public bytes.
"""
from __future__ import annotations

from contextlib import contextmanager, ExitStack
import ast
import copy
import hashlib
import os
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import gpt02_1782_failclosed_boot_precheck as boot
import gpt02_owner_ledger_nginx_restore_guard as restore
import gpt02_1782_close_only_fallback as fallback
from test_gpt02_1782_failclosed_boot_precheck import CLOSED as BASE

SOURCE = Path(__file__).with_name("gpt02_1782_failclosed_boot_precheck.py")
PR1920_BASELINE = SOURCE.parent / "fixtures/gpt02_1782_boot_window_83adf6d6.py.txt"
CORE_WINDOW_SHA = "83adf6d6cb94eab7598b9d885614b8eeaebd35d2f7e019e447ec85a10a8e08a7"
HUB283_SHA = "f94d66b244957372062a3de21f4e672b9725d9f628cc2d8ea38722c80c9bc051"
HUB281_SHA = "a1c5d978e7dd73175141c0ab9dd9d7406ad65393b20ffc7d1182e502d043d899"
HISTORICAL_PATH = Path("/etc/nginx/dev-ai-task.gpt02-1782-guard-backup.conf")
WINDOW_PATH = Path("/etc/nginx/dev-ai-task.gpt02-1782-window-backup.conf")
SNIPPET = b"# public synthetic B00104 snippet; never an installed route\n"
HISTORICAL = BASE + boot.PR254_PASSIVE_SYNC_BLOCK + boot.PR254_SOURCE_EVENT_BLOCK
CLOSED = HISTORICAL.replace(
    b"    server_name dev-ai-task.cstlogistic.co.id;\n",
    b"    server_name dev-ai-task.cstlogistic.co.id;\n\n" + boot.B00104_INCLUDE + b"\n", 1,
)

FAILED_SNIPPET = b"# public synthetic B00105 snippet; never an installed route\n"
FAILED_CLOSED = CLOSED.replace(
    boot.B00104_INCLUDE + b"\n",
    boot.B00104_INCLUDE + b"\n" + boot.B00105_INCLUDE + b"\n", 1,
)



@contextmanager
def root_fixture_metadata():
    """Model root uid/gid only; file modes, hashes, links and races remain real."""
    stat_real, fstat_real = os.stat, os.fstat

    def as_root(value):
        fields = {name: getattr(value, name) for name in dir(value) if name.startswith("st_")}
        fields.update(st_uid=0, st_gid=0)
        return SimpleNamespace(**fields)

    with patch.object(os, "stat", side_effect=lambda *a, **k: as_root(stat_real(*a, **k))), \
         patch.object(os, "fstat", side_effect=lambda *a, **k: as_root(fstat_real(*a, **k))):
        yield


class CurrentIncludeCloseoutTests(unittest.TestCase):
    CLOSED_BYTES = CLOSED

    def setUp(self):
        self.closed = self.CLOSED_BYTES
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.active = self.root / "active.conf"
        self.backup = self.root / "window-backup.conf"
        self.historical = self.root / "historical-backup.conf"
        self.snippet = self.root / "snippet.conf"
        self.failed_snippet = self.root / "failed-snippet.conf"
        self.active.write_bytes(self.closed)
        self.active.chmod(0o600)
        self.historical.write_bytes(HISTORICAL)
        self.historical.chmod(0o600)
        self.snippet.write_bytes(SNIPPET)
        self.snippet.chmod(0o644)
        self.failed_snippet.write_bytes(FAILED_SNIPPET)
        self.failed_snippet.chmod(0o644)
        self.historical_before = (self.historical.stat().st_ino, self.historical.read_bytes())

        stack = ExitStack()
        self.addCleanup(stack.close)
        values = {
            "B00104_CLOSED_SHA256": hashlib.sha256(CLOSED).hexdigest(),
            "B00104_SNIPPET_SHA256": hashlib.sha256(SNIPPET).hexdigest(),
            "B00104_SNIPPET_SIZE": len(SNIPPET),
            "B00105_CLOSED_SHA256": hashlib.sha256(FAILED_CLOSED).hexdigest(),
            "B00105_SNIPPET_SHA256": hashlib.sha256(FAILED_SNIPPET).hexdigest(),
            "B00105_SNIPPET_SIZE": len(FAILED_SNIPPET),
            "PR254_CLOSED_SNAPSHOTS": frozenset((hashlib.sha256(HISTORICAL).hexdigest(),)),
        }
        stack.enter_context(patch.dict(boot.__dict__, values))
        stack.enter_context(patch.dict(restore.canonical_closed.__globals__, values))
        stack.enter_context(patch.object(restore.canonical_closed, "__defaults__", (self.snippet, self.failed_snippet)))
        stack.enter_context(patch.object(boot.canonical_closed, "__defaults__", (self.snippet, self.failed_snippet)))
        stack.enter_context(patch.object(boot.guarded, "__defaults__",
                                        (boot.ACTIVE, boot.BACKUP, self.snippet, self.failed_snippet)))
        stack.enter_context(root_fixture_metadata())

    def assert_historical_unchanged(self):
        self.assertEqual((self.historical.stat().st_ino, self.historical.read_bytes()),
                         self.historical_before)

    def prepare(self):
        self.assertEqual(restore.prepare(self.active, self.backup),
                         hashlib.sha256(self.closed).hexdigest())
        self.assertEqual(self.backup.read_bytes(), self.closed)
        self.assertEqual(self.backup.stat().st_mode & 0o777, 0o600)
        self.assert_historical_unchanged()

    def opened(self):
        return restore.permitted_closed_to_open(self.active.read_bytes(), self.backup.read_bytes())

    def test_fresh_window_snapshot_preserves_include_and_historical_backup(self):
        self.prepare()
        self.assertEqual(self.backup.read_bytes().count(boot.B00104_INCLUDE), 1)
        with self.assertRaisesRegex(restore.GuardError, "BACKUP_EXISTS"):
            restore.prepare(self.active, self.backup)
        self.assert_historical_unchanged()

    def test_historical_path_is_never_a_prepare_or_restore_target(self):
        with self.assertRaisesRegex(restore.GuardError, "HISTORICAL_BACKUP_IMMUTABLE"):
            restore.prepare(self.active, HISTORICAL_PATH)
        with self.assertRaisesRegex(restore.GuardError, "HISTORICAL_BACKUP_NOT_WINDOW_BASELINE"):
            restore.restore(self.active, HISTORICAL_PATH, [], [])
        self.assert_historical_unchanged()

    def test_exact_open_bytes_are_reversible_without_other_changes(self):
        self.prepare()
        opened = self.opened()
        self.assertEqual(opened, self.closed.replace(boot.GATE, boot.COMMENT, 1))
        self.assertEqual(restore.permitted_open_to_closed(opened), self.closed)
        self.assertEqual(opened.count(boot.B00104_INCLUDE), 1)
        self.assertEqual(self.active.read_bytes(), self.closed)  # pure helper never opens

    def test_open_requires_the_fresh_exact_snapshot(self):
        for baseline in (HISTORICAL, self.closed + b"\n# drift"):
            with self.subTest(baseline=hashlib.sha256(baseline).hexdigest()):
                with self.assertRaisesRegex(restore.GuardError, "WINDOW_BASELINE_MISMATCH"):
                    restore.permitted_closed_to_open(self.closed, baseline)

    def test_primary_close_preserves_current_include_and_root0600(self):
        self.prepare()
        self.active.write_bytes(self.opened())
        with patch.object(restore, "run_maintenance") as maintenance, \
             patch.object(restore, "verify_public_gate_closed") as public:
            outcome = restore.restore(self.active, self.backup, ["fixture-test"], ["fixture-reload"])
        self.assertEqual(outcome, "RESTORED_GATE_CLOSED_VERIFIED")
        maintenance.assert_called_once()
        public.assert_called_once()
        self.assertEqual(self.active.read_bytes(), self.closed)
        self.assertEqual(self.active.stat().st_mode & 0o777, 0o600)
        self.assert_historical_unchanged()

    def test_primary_refuses_old_snapshot_even_if_both_are_canonical(self):
        self.backup.write_bytes(HISTORICAL)
        self.backup.chmod(0o600)
        for active in (self.closed, self.closed.replace(boot.GATE, boot.COMMENT, 1)):
            self.active.write_bytes(active)
            with patch.object(restore, "run_maintenance") as maintenance:
                with self.assertRaisesRegex(restore.GuardError, "WINDOW_BASELINE_MISMATCH"):
                    restore.restore(self.active, self.backup, [], [])
                maintenance.assert_not_called()
            self.assertEqual(self.active.read_bytes(), active)

    def test_primary_refuses_include_removed_after_window_was_prepared(self):
        self.prepare()
        for active in (HISTORICAL, HISTORICAL.replace(boot.GATE, boot.COMMENT, 1)):
            self.active.write_bytes(active)
            with patch.object(restore, "run_maintenance") as maintenance:
                with self.assertRaisesRegex(restore.GuardError, "WINDOW_BASELINE_MISMATCH"):
                    restore.restore(self.active, self.backup, [], [])
                maintenance.assert_not_called()
            self.assertEqual(self.active.read_bytes(), active)
            self.assertEqual(self.backup.read_bytes(), self.closed)
        self.assert_historical_unchanged()

    def test_boot_refuses_closed_downgrade_when_fresh_snapshot_binds_include(self):
        self.prepare()
        self.active.write_bytes(HISTORICAL)
        self.assertEqual(boot.guarded(self.active, self.backup, self.snippet),
                         ("BLOCK_WINDOW_BASELINE_MISMATCH", 2))
        self.assertEqual(self.active.read_bytes(), HISTORICAL)
        self.assertEqual(self.backup.read_bytes(), self.closed)
        self.assert_historical_unchanged()

    def test_boot_refuses_closed_current_vhost_with_old_snapshot(self):
        self.backup.write_bytes(HISTORICAL)
        self.backup.chmod(0o600)
        self.assertEqual(boot.guarded(self.active, self.backup, self.snippet),
                         ("BLOCK_WINDOW_BASELINE_MISMATCH", 2))
        self.assertEqual(self.active.read_bytes(), self.closed)

    def test_boot_accepts_equal_closed_window_snapshot_without_rewrite(self):
        self.prepare()
        inode = self.active.stat().st_ino
        self.assertEqual(boot.guarded(self.active, self.backup, self.snippet),
                         ("PASS_GATE_CLOSED", 0))
        self.assertEqual(self.active.stat().st_ino, inode)
        self.assertEqual(self.active.read_bytes(), self.closed)
        self.assert_historical_unchanged()

    def test_boot_restores_exact_current_snapshot_before_nginx_can_start(self):
        self.prepare()
        self.active.write_bytes(self.opened())
        self.assertEqual(boot.guarded(self.active, self.backup, self.snippet),
                         ("PASS_RESTORED_GATE", 0))
        self.assertEqual(self.active.read_bytes(), self.closed)
        self.assertEqual(self.active.stat().st_mode & 0o777, 0o600)
        self.assert_historical_unchanged()

    def test_boot_refuses_open_with_old_or_missing_window_snapshot(self):
        opened = self.closed.replace(boot.GATE, boot.COMMENT, 1)
        self.active.write_bytes(opened)
        self.assertEqual(boot.guarded(self.active, self.backup, self.snippet),
                         ("BLOCK_MISSING_BACKUP", 2))
        self.backup.write_bytes(HISTORICAL)
        self.backup.chmod(0o600)
        self.assertEqual(boot.guarded(self.active, self.backup, self.snippet),
                         ("BLOCK_UNEXPECTED_ACTIVE_CHANGE", 2))
        self.assertEqual(self.active.read_bytes(), opened)
        self.assert_historical_unchanged()

    def test_secondary_agrees_with_primary_and_reboot_exact_snapshot(self):
        self.prepare()
        guard = {"checked": restore.checked,
                 "permitted_open_to_closed": restore.permitted_open_to_closed}
        self.assertEqual(fallback.recovery_plan(guard, self.opened(), self.closed),
                         "OPEN_SITE_RESTORE_APPROVED_GUARD")
        with self.assertRaisesRegex(fallback.RecoveryBlocked, "BACKUP_DOES_NOT_MATCH"):
            fallback.recovery_plan(guard, self.opened(), HISTORICAL)

    def test_fallback_accepts_only_explicit_safe_active_modes(self):
        for mode in (0o600, 0o644):
            self.active.chmod(mode)
            self.assertEqual(fallback.read_root_file(self.active, (0o600, 0o644), 200_000), self.closed)
        for mode in (0o640, 0o660, 0o666, 0o777):
            self.active.chmod(mode)
            with self.assertRaises(fallback.RecoveryBlocked):
                fallback.read_root_file(self.active, (0o600, 0o644), 200_000)

    def test_modified_or_missing_snippet_prevents_all_admission_and_open(self):
        for data in (SNIPPET + b"\n# change", b"X" * len(SNIPPET)):
            self.snippet.write_bytes(data)
            self.assertFalse(boot.canonical_closed(self.closed, self.snippet))
            self.assertFalse(restore.checked(self.closed))
            with self.assertRaises(restore.GuardError):
                restore.permitted_closed_to_open(self.closed, self.closed)
        self.snippet.unlink()
        self.assertFalse(boot.canonical_closed(self.closed, self.snippet))

    def test_snippet_symlink_hardlink_fifo_and_writable_metadata_are_refused(self):
        self.snippet.chmod(0o666)
        self.assertFalse(boot.canonical_closed(self.closed, self.snippet))
        self.snippet.chmod(0o644)
        hardlink = self.root / "hardlink"
        os.link(self.snippet, hardlink)
        self.assertFalse(boot.canonical_closed(self.closed, self.snippet))
        hardlink.unlink()
        target = self.root / "target"
        self.snippet.rename(target)
        self.snippet.symlink_to(target)
        self.assertFalse(boot.canonical_closed(self.closed, self.snippet))
        self.snippet.unlink()
        os.mkfifo(self.snippet, 0o600)
        self.assertFalse(boot.canonical_closed(self.closed, self.snippet))

    def test_unknown_edit_or_duplicate_gate_never_normalizes_to_allowed_vhost(self):
        for data in (self.closed + b"\n# unrelated drift", self.closed + boot.GATE,
                     self.closed.replace(boot.B00104_INCLUDE, b"# include removed"),
                     self.closed.replace(b"18082", b"18083")):
            self.assertFalse(boot.canonical_closed(data, self.snippet))
            self.assertFalse(restore.checked(data))


class FailedIncludeCloseoutTests(CurrentIncludeCloseoutTests):
    """Run the same real-file closeout matrix against the two-include baseline."""
    CLOSED_BYTES = FAILED_CLOSED

    def test_b005_fresh_snapshot_and_open_bytes_keep_both_exact_includes(self):
        self.prepare()
        for data in (self.backup.read_bytes(), self.opened()):
            self.assertEqual(data.count(boot.B00104_INCLUDE), 1)
            self.assertEqual(data.count(boot.B00105_INCLUDE), 1)
        self.assert_historical_unchanged()

    def test_b005_requires_both_independently_pinned_snippets(self):
        self.assertTrue(restore.checked(self.closed))
        for path, expected in ((self.snippet, SNIPPET), (self.failed_snippet, FAILED_SNIPPET)):
            with self.subTest(snippet=path.name):
                for bad in (expected + b"# drift\n", b"X" * len(expected)):
                    path.write_bytes(bad)
                    self.assertFalse(boot.canonical_closed(self.closed))
                    self.assertFalse(restore.checked(self.closed))
                    with self.assertRaises(restore.GuardError):
                        restore.permitted_closed_to_open(self.closed, self.closed)
                path.unlink()
                self.assertFalse(boot.canonical_closed(self.closed))
                path.write_bytes(expected)
                path.chmod(0o644)
        self.assertTrue(restore.checked(self.closed))

    def test_b004_remains_admitted_without_b005_snippet(self):
        self.failed_snippet.unlink()
        self.assertFalse(boot.canonical_closed(self.closed))
        self.assertFalse(restore.checked(self.closed))
        self.assertTrue(boot.canonical_closed(CLOSED))
        self.assertTrue(restore.checked(CLOSED))

    def test_b004_b005_cross_snapshots_refused_in_both_directions(self):
        guard = {"checked": restore.checked,
                 "permitted_open_to_closed": restore.permitted_open_to_closed}
        for active_closed, snapshot in ((CLOSED, FAILED_CLOSED), (FAILED_CLOSED, CLOSED)):
            for opened in (False, True):
                with self.subTest(active=hashlib.sha256(active_closed).hexdigest(), opened=opened):
                    active = active_closed.replace(boot.GATE, boot.COMMENT, 1) if opened else active_closed
                    self.active.write_bytes(active)
                    self.backup.write_bytes(snapshot)
                    self.backup.chmod(0o600)
                    with patch.object(restore, "run_maintenance") as maintenance:
                        with self.assertRaisesRegex(restore.GuardError, "WINDOW_BASELINE_MISMATCH"):
                            restore.restore(self.active, self.backup, [], [])
                        maintenance.assert_not_called()
                    verdict, code = boot.guarded(self.active, self.backup)
                    self.assertEqual(code, 2)
                    self.assertIn(verdict, ("BLOCK_WINDOW_BASELINE_MISMATCH", "BLOCK_UNEXPECTED_ACTIVE_CHANGE"))
                    with self.assertRaises(fallback.RecoveryBlocked):
                        fallback.recovery_plan(guard, active, snapshot)
                    self.assertEqual(self.active.read_bytes(), active)
                    self.assertEqual(self.backup.read_bytes(), snapshot)
                    self.assert_historical_unchanged()

    def test_b005_metadata_symlink_hardlink_fifo_are_rejected(self):
        self.failed_snippet.chmod(0o666)
        self.assertFalse(boot.canonical_closed(self.closed))
        self.failed_snippet.chmod(0o644)
        hardlink = self.root / "failed-hardlink"
        os.link(self.failed_snippet, hardlink)
        self.assertFalse(boot.canonical_closed(self.closed))
        hardlink.unlink()
        target = self.root / "failed-target"
        self.failed_snippet.rename(target)
        self.failed_snippet.symlink_to(target)
        self.assertFalse(boot.canonical_closed(self.closed))
        self.failed_snippet.unlink()
        os.mkfifo(self.failed_snippet, 0o600)
        self.assertFalse(boot.canonical_closed(self.closed))

    def test_b005_include_removal_duplication_relocation_and_unknown_edits_fail(self):
        for changed in (
            self.closed.replace(boot.B00104_INCLUDE, b"# removed B004"),
            self.closed.replace(boot.B00105_INCLUDE, b"# removed B005"),
            self.closed.replace(boot.B00105_INCLUDE, boot.B00105_INCLUDE * 2),
            self.closed.replace(boot.B00105_INCLUDE + b"\n", b"") + boot.B00105_INCLUDE + b"\n",
            self.closed + b"\n    include /unreviewed.conf;\n",
        ):
            self.assertFalse(boot.canonical_closed(changed))
            self.assertFalse(restore.checked(changed))
            with self.assertRaises(restore.GuardError):
                restore.permitted_closed_to_open(changed, self.closed)


class PR488ReconciledCloseoutTests(unittest.TestCase):
    """Exercise the exact PR488-derived vhost through boot, primary and generation guards."""
    CLOSED_BYTES = (SOURCE.parent / "fixtures/gpt02-pr488-closed-candidate.conf").read_bytes()

    prepare = CurrentIncludeCloseoutTests.prepare
    opened = CurrentIncludeCloseoutTests.opened
    assert_historical_unchanged = CurrentIncludeCloseoutTests.assert_historical_unchanged

    def setUp(self):
        CurrentIncludeCloseoutTests.setUp(self)
        self.snippet.write_bytes((SOURCE.parent / "fixtures/gpt02-pr488-b00104-snippet.conf").read_bytes())
        self.failed_snippet.write_bytes((SOURCE.parent / "fixtures/gpt02-pr488-b00105-snippet.conf").read_bytes())
        self.snippet.chmod(0o644)
        self.failed_snippet.chmod(0o644)
        self.snippet_pins = ExitStack()
        self.addCleanup(self.snippet_pins.close)
        # Exact copies of the live root-owned snippets retain their production byte pins.
        actual_pins = {
            "B00104_SNIPPET_SHA256": "dbdd62263288ad8e7738924a7f8097cf43910ed1e9e7657de70a9fc88c9fd6e7",
            "B00104_SNIPPET_SIZE": 3268,
            "B00105_SNIPPET_SHA256": "f79c2640e992f44dc94d3860232ed8d8943a968f5e3eb2d3d6185a9bf92b4f95",
            "B00105_SNIPPET_SIZE": 3348,
        }
        self.snippet_pins.enter_context(patch.dict(boot.__dict__, actual_pins))
        self.snippet_pins.enter_context(patch.dict(restore.canonical_closed.__globals__, {
            **actual_pins,
            "pinned_b00104_snippet": boot.pinned_b00104_snippet,
            "pinned_b00105_snippet": boot.pinned_b00105_snippet,
        }))

    def test_actual_pinned_snippet_fixture_bytes_and_root_metadata_are_required(self):
        self.assertEqual(self.snippet.stat().st_size, 3268)
        self.assertEqual(hashlib.sha256(self.snippet.read_bytes()).hexdigest(),
                         "dbdd62263288ad8e7738924a7f8097cf43910ed1e9e7657de70a9fc88c9fd6e7")
        self.assertEqual(self.failed_snippet.stat().st_size, 3348)
        self.assertEqual(hashlib.sha256(self.failed_snippet.read_bytes()).hexdigest(),
                         "f79c2640e992f44dc94d3860232ed8d8943a968f5e3eb2d3d6185a9bf92b4f95")
        self.assertTrue(boot.pinned_b00104_snippet(self.snippet))
        self.assertTrue(boot.pinned_b00105_snippet(self.failed_snippet))
        self.snippet.write_bytes(self.snippet.read_bytes() + b"# drift\n")
        self.assertFalse(boot.canonical_closed(self.closed, self.snippet, self.failed_snippet))
        self.snippet.write_bytes((SOURCE.parent / "fixtures/gpt02-pr488-b00104-snippet.conf").read_bytes())
        self.snippet.chmod(0o666)
        self.assertFalse(boot.canonical_closed(self.closed, self.snippet, self.failed_snippet))

    def test_exact_fixture_digest_and_all_closed_route_invariants(self):
        self.assertEqual(len(self.closed), 51641)
        self.assertEqual(hashlib.sha256(self.closed).hexdigest(),
                         boot.PR488_RECONCILED_CLOSED_SHA256)
        self.assertEqual(self.closed.count(boot.B00104_INCLUDE), 1)
        self.assertEqual(self.closed.count(boot.B00105_INCLUDE), 1)
        self.assertEqual(self.closed.count(boot.B00106_SUCCESSOR_OTP_INCLUDE), 0)
        self.assertEqual(self.closed.count(boot.PR254_PASSIVE_SYNC_BLOCK), 1)
        self.assertEqual(self.closed.count(boot.PR254_SOURCE_EVENT_BLOCK), 1)
        self.assertTrue(restore.checked(self.closed))

    def test_boot_accepts_exact_matching_backup_and_restores_only_exact_open_variant(self):
        self.prepare()
        self.assertEqual(boot.guarded(self.active, self.backup, self.snippet, self.failed_snippet),
                         ("PASS_GATE_CLOSED", 0))
        opened = self.opened()
        self.active.write_bytes(opened)
        self.assertEqual(boot.guarded(self.active, self.backup, self.snippet, self.failed_snippet),
                         ("PASS_RESTORED_GATE", 0))
        self.assertEqual(self.active.read_bytes(), self.closed)
        self.assertEqual(self.backup.read_bytes(), self.closed)
        self.assert_historical_unchanged()

    def test_primary_restore_of_exact_candidate_runs_readback_and_public_503_check(self):
        self.prepare()
        self.active.write_bytes(self.opened())
        with patch.object(restore, "run_maintenance") as maintenance, \
             patch.object(restore, "verify_public_gate_closed") as public:
            result = restore.restore(self.active, self.backup, ["fixture-test"], ["fixture-reload"])
        self.assertEqual(result, "RESTORED_GATE_CLOSED_VERIFIED")
        maintenance.assert_called_once()
        public.assert_called_once()
        self.assertEqual(self.active.read_bytes(), self.closed)
        self.assertEqual(self.backup.read_bytes(), self.closed)
        self.assertEqual(self.active.stat().st_mode & 0o777, 0o600)

    def test_actual_candidate_rejects_older_canonical_window_backup_in_all_closeout_paths(self):
        self.prepare()
        older = HISTORICAL
        self.assertTrue(restore.checked(older))
        opened = self.opened()
        guard = {"checked": restore.checked,
                 "permitted_open_to_closed": restore.permitted_open_to_closed}
        for active_bytes in (self.closed, opened):
            with self.subTest(active=hashlib.sha256(active_bytes).hexdigest()):
                self.active.write_bytes(active_bytes)
                self.backup.write_bytes(older)
                self.backup.chmod(0o600)
                with patch.object(restore, "run_maintenance") as maintenance:
                    with self.assertRaisesRegex(restore.GuardError, "WINDOW_BASELINE_MISMATCH"):
                        restore.restore(self.active, self.backup, [], [])
                    maintenance.assert_not_called()
                verdict, code = boot.guarded(self.active, self.backup, self.snippet, self.failed_snippet)
                self.assertEqual(code, 2)
                self.assertIn(verdict, ("BLOCK_WINDOW_BASELINE_MISMATCH", "BLOCK_UNEXPECTED_ACTIVE_CHANGE"))
                with self.assertRaises(fallback.RecoveryBlocked):
                    fallback.recovery_plan(guard, active_bytes, older)
                self.assertEqual(self.active.read_bytes(), active_bytes)
                self.assertEqual(self.backup.read_bytes(), older)

    def test_fallback_plan_binds_open_candidate_to_its_exact_current_snapshot(self):
        self.prepare()
        guard = {"checked": restore.checked,
                 "permitted_open_to_closed": restore.permitted_open_to_closed}
        opened = self.opened()
        self.assertEqual(fallback.recovery_plan(guard, opened, self.closed),
                         "OPEN_SITE_RESTORE_APPROVED_GUARD")
        with self.assertRaises(fallback.RecoveryBlocked):
            fallback.recovery_plan(guard, opened, HISTORICAL)

    def test_generation_bound_boot_closes_only_exact_candidate_snapshot(self):
        self.prepare()
        context = SimpleNamespace(
            coordination="MATCH", generation_id="pr488-candidate-generation",
            context_sha256="a" * 64, snapshot_path=self.backup,
            snapshot_bytes=self.closed,
        )

        class Module:
            @staticmethod
            def read_root_file(path, limit):
                path = Path(path)
                st = path.stat()
                return SimpleNamespace(data=path.read_bytes(), identity=(st.st_dev, st.st_ino))

            @staticmethod
            def resolve_active(purpose):
                return context

            @staticmethod
            def expected_opened(value):
                return value.snapshot_bytes.replace(boot.GATE, boot.COMMENT, 1)

        with patch.object(boot, "verify_context_sources"):
            self.assertEqual(boot.guarded_generation(
                Module, context, self.active, self.snippet, self.failed_snippet),
                ("PASS_GENERATION_GATE_CLOSED", 0))
            self.active.write_bytes(self.opened())
            self.assertEqual(boot.guarded_generation(
                Module, context, self.active, self.snippet, self.failed_snippet),
                ("PASS_GENERATION_GATE_RESTORED", 0))
        self.assertEqual(self.active.read_bytes(), self.closed)
        self.assertEqual(self.backup.read_bytes(), self.closed)

    def test_generation_bound_boot_refuses_an_older_canonical_snapshot(self):
        self.backup.write_bytes(HISTORICAL)
        self.backup.chmod(0o600)
        context = SimpleNamespace(
            coordination="MATCH", generation_id="old-generation",
            context_sha256="b" * 64, snapshot_path=self.backup,
            snapshot_bytes=HISTORICAL,
        )

        class Module:
            @staticmethod
            def read_root_file(path, limit):
                path = Path(path)
                st = path.stat()
                return SimpleNamespace(data=path.read_bytes(), identity=(st.st_dev, st.st_ino))

            @staticmethod
            def resolve_active(purpose):
                return context

            @staticmethod
            def expected_opened(value):
                return value.snapshot_bytes.replace(boot.GATE, boot.COMMENT, 1)

        before = self.active.read_bytes()
        with patch.object(boot, "verify_context_sources"):
            self.assertEqual(boot.guarded_generation(
                Module, context, self.active, self.snippet, self.failed_snippet),
                ("BLOCK_GENERATION_ACTIVE_MISMATCH", 2))
        self.assertEqual(self.active.read_bytes(), before)

    def test_exact_public_503_predicate_is_preserved_for_candidate_closeout(self):
        valid = restore.subprocess.CompletedProcess(
            args=["curl"], returncode=0,
            stdout=(b"HTTP/1.1 503 Service Unavailable\r\n"
                    b"Cache-Control: no-store\r\n"
                    b"Content-Type: application/json\r\n\r\n"
                    b'{"error":"GPT02_LEDGER_READER_NOT_PROVISIONED"}'))
        wrong_body = restore.subprocess.CompletedProcess(
            args=["curl"], returncode=0,
            stdout=(b"HTTP/1.1 503 Service Unavailable\r\n"
                    b"Cache-Control: no-store\r\n"
                    b"Content-Type: application/json\r\n\r\n{}"))
        self.assertTrue(restore._public_gate_response_closed(valid))
        self.assertFalse(restore._public_gate_response_closed(wrong_body))


class ReviewedSourceBoundaryTests(unittest.TestCase):
    def test_upstream_hub281_admission_unchanged_except_window_backup_binding(self):
        source = PR1920_BASELINE.read_text()
        self.assertEqual(hashlib.sha256(source.encode()).hexdigest(), CORE_WINDOW_SHA)
        added = (
            "# Keep the historical PR254 backup immutable. A bounded window snapshots the\n"
            "# CURRENT reviewed closed vhost here, including the independently approved PR280 include.\n"
            'BACKUP = Path("/etc/nginx/dev-ai-task.gpt02-1782-window-backup.conf")'
        )
        self.assertEqual(source.count(added), 1)
        original = source.replace(
            added, 'BACKUP = Path("/etc/nginx/dev-ai-task.gpt02-1782-guard-backup.conf")', 1)
        closed_probe = (
            "    active_closed = canonical_closed(data, snippet)\n"
            "    if active_closed and not os.path.lexists(backup):\n"
            '        return "PASS_GATE_CLOSED", 0\n'
        )
        self.assertEqual(original.count(closed_probe), 1)
        original = original.replace(closed_probe,
            "    if canonical_closed(data, snippet):\n"
            '        return "PASS_GATE_CLOSED", 0\n', 1)
        closed_binding = (
            "    if active_closed:\n"
            "        # A window snapshot binds both directions: never silently boot an older\n"
            "        # closed snapshot that dropped the independently approved current include.\n"
            "        if ((B00104_INCLUDE in data or B00104_INCLUDE in original) and\n"
            "                data != original):\n"
            '            return "BLOCK_WINDOW_BASELINE_MISMATCH", 2\n'
            '        return "PASS_GATE_CLOSED", 0\n'
        )
        self.assertEqual(original.count(closed_binding), 1)
        original = original.replace(closed_binding, "", 1)
        self.assertEqual(hashlib.sha256(original.encode()).hexdigest(), HUB281_SHA)

    def test_current_source_is_exact_hub283_and_preserves_prior_window_policy(self):
        current = SOURCE.read_text()
        prior = PR1920_BASELINE.read_text()
        # The new generation functions are appended. Reconstruct the exact
        # previously reviewed Hub283 body to ensure no original boot policy
        # was altered, rather than comparing the entire extended module.
        marker = "\n# Fixed, source-pinned read-only generation resolver."
        self.assertEqual(current.count(marker), 1)
        original, _, tail = current.partition(marker)
        self.assertEqual(tail.count('\nif __name__ == "__main__":'), 1)
        old_entrypoint = '\nif __name__ == "__main__":' + tail.split(
            '\nif __name__ == "__main__":', 1)[1]
        self.assertEqual(old_entrypoint.count("state, code = guarded_runtime()"), 1)
        reconstructed = (
            original + old_entrypoint.replace(
                "state, code = guarded_runtime()", "state, code = guarded()", 1)
        ).replace("import fcntl\n", "").replace("import types\n", "")
        self.assertEqual(hashlib.sha256(reconstructed.encode()).hexdigest(), HUB283_SHA)
        self.assertEqual(hashlib.sha256(prior.encode()).hexdigest(), CORE_WINDOW_SHA)
        def function(source, name):
            return copy.deepcopy(next(n for n in ast.parse(source).body
                                      if isinstance(n, ast.FunctionDef) and n.name == name))
        old_guard = function(prior, "guarded")
        new_guard = function(current, "guarded")
        self.assertEqual(new_guard.args.args[-1].arg, "failed_snippet")
        new_guard.args.args.pop()
        new_guard.args.defaults.pop()
        for node in ast.walk(new_guard):
            if isinstance(node, ast.Call) and isinstance(node.func, ast.Name) and node.func.id == "canonical_closed":
                self.assertEqual(ast.dump(node.args[-1]), "Name(id='failed_snippet', ctx=Load())")
                node.args.pop()
        self.assertEqual(ast.dump(new_guard), ast.dump(old_guard))

        old_snippet = function(prior, "pinned_b00104_snippet")
        new_snippet = function(current, "_pinned_snippet")
        self.assertEqual([a.arg for a in new_snippet.args.args],
                         ["path", "expected_size", "expected_sha256"])
        new_snippet.name = "pinned_b00104_snippet"
        new_snippet.args.args = new_snippet.args.args[:1]
        for node in ast.walk(new_snippet):
            if isinstance(node, ast.Name):
                node.id = {"expected_size": "B00104_SNIPPET_SIZE",
                           "expected_sha256": "B00104_SNIPPET_SHA256"}.get(node.id, node.id)
        self.assertEqual(ast.dump(new_snippet), ast.dump(old_snippet))

        old_admission = function(prior, "canonical_closed")
        new_admission = function(current, "canonical_closed")
        new_admission.args.args.pop()
        new_admission.args.defaults.pop()
        new_admission.body[0] = old_admission.body[0]  # explanatory docstring only
        pr488_additions = [n for n in new_admission.body if isinstance(n, ast.If)
                           and any(isinstance(x, ast.Name) and x.id == "PR488_RECONCILED_CLOSED_SHA256"
                                   for x in ast.walk(n.test))]
        self.assertEqual(len(pr488_additions), 1)
        new_admission.body.remove(pr488_additions[0])
        additions = [n for n in new_admission.body if isinstance(n, ast.If)
                     and any(isinstance(x, ast.Name) and x.id == "B00105_CLOSED_SHA256"
                             for x in ast.walk(n.test))]
        self.assertEqual(len(additions), 1)
        new_admission.body.remove(additions[0])
        self.assertEqual(ast.dump(new_admission), ast.dump(old_admission))

    def test_all_closeout_paths_share_fresh_backup_and_preserve_historical_path(self):
        self.assertEqual(boot.BACKUP, WINDOW_PATH)
        self.assertEqual(restore.BACKUP, WINDOW_PATH)
        self.assertEqual(fallback.BACKUP, WINDOW_PATH)
        self.assertEqual(restore.HISTORICAL_BACKUP, HISTORICAL_PATH)
        self.assertNotEqual(WINDOW_PATH, HISTORICAL_PATH)

    def test_production_b005_pair_is_exact_reviewed_hub282_input(self):
        self.assertEqual(boot.B00105_CLOSED_SHA256,
                         "65279449b8db413e3ff2f23c33290a87d4d47077235cdf1375cf119ed98e3e1c")
        self.assertEqual(boot.B00105_SNIPPET_SHA256,
                         "f79c2640e992f44dc94d3860232ed8d8943a968f5e3eb2d3d6185a9bf92b4f95")
        self.assertEqual(boot.B00105_SNIPPET_SIZE, 3348)

    def test_production_pair_is_exact_and_different_inputs_are_not_caller_pins(self):
        self.assertEqual(boot.B00104_CLOSED_SHA256,
                         "bdefed9bf4f35c6dc12a5c1bcb0d51dc7960c22fa02f843603fef6396a97ba60")
        self.assertEqual(boot.B00104_SNIPPET_SHA256,
                         "dbdd62263288ad8e7738924a7f8097cf43910ed1e9e7657de70a9fc88c9fd6e7")
        self.assertEqual(boot.B00104_SNIPPET_SIZE, 3268)
        self.assertEqual(restore.BOOT_SOURCE_SHA256, hashlib.sha256(SOURCE.read_bytes()).hexdigest())


class CloseoutWorkflowTriggerTests(unittest.TestCase):
    ROOT = Path(__file__).resolve().parents[2]

    def test_fallback_workflow_tracks_boot_restore_and_exact_candidate_fixture(self):
        source = (self.ROOT / ".github/workflows/gpt02-1782-close-only-fallback-dev.yml").read_text()
        for path in (
            "scripts/vps/gpt02_1782_failclosed_boot_precheck.py",
            "scripts/vps/gpt02_owner_ledger_nginx_restore_guard.py",
            "scripts/vps/fixtures/gpt02-pr488-closed-candidate.conf",
            "scripts/vps/fixtures/gpt02-pr488-b00104-snippet.conf",
            "scripts/vps/fixtures/gpt02-pr488-b00105-snippet.conf",
        ):
            self.assertEqual(source.count("- '" + path + "'"), 2, path)

    def test_closed_pin_workflow_tracks_candidate_and_both_exact_snippet_fixtures(self):
        source = (self.ROOT / ".github/workflows/gpt02-1782-nginx-closed-pin-dev.yml").read_text()
        for path in (
            "scripts/vps/fixtures/gpt02-pr488-closed-candidate.conf",
            "scripts/vps/fixtures/gpt02-pr488-b00104-snippet.conf",
            "scripts/vps/fixtures/gpt02-pr488-b00105-snippet.conf",
            "scripts/vps/test_gpt02_1782_current_include_closeout.py",
        ):
            self.assertEqual(source.count("- '" + path + "'"), 2, path)

    def test_negative_window_workflow_tracks_boot_restore_and_readiness_dependencies(self):
        source = (self.ROOT / ".github/workflows/gpt02-1782-v10-negative-window-readonly.yml").read_text()
        for path in (
            "scripts/vps/gpt02_1782_failclosed_boot_precheck.py",
            "scripts/vps/gpt02_owner_ledger_nginx_restore_guard.py",
            "scripts/vps/gpt02_owner_ledger_fresh_readiness_readonly.py",
            "scripts/vps/fixtures/gpt02-pr488-closed-candidate.conf",
            "scripts/vps/fixtures/gpt02-pr488-b00104-snippet.conf",
            "scripts/vps/fixtures/gpt02-pr488-b00105-snippet.conf",
        ):
            self.assertEqual(source.count("- '" + path + "'"), 2, path)


if __name__ == "__main__":
    unittest.main()
