#!/usr/bin/env python3
"""Offline PR280/281 compatibility: real file IO only in disposable fixtures.

No host service, live config, credential, network or database is touched.
Production pins are asserted separately; fixture-only globals model public bytes.
"""
from __future__ import annotations

from contextlib import contextmanager, ExitStack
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
HUB281_SHA = "a1c5d978e7dd73175141c0ab9dd9d7406ad65393b20ffc7d1182e502d043d899"
HISTORICAL_PATH = Path("/etc/nginx/dev-ai-task.gpt02-1782-guard-backup.conf")
WINDOW_PATH = Path("/etc/nginx/dev-ai-task.gpt02-1782-window-backup.conf")
SNIPPET = b"# public synthetic B00104 snippet; never an installed route\n"
HISTORICAL = BASE + boot.PR254_PASSIVE_SYNC_BLOCK + boot.PR254_SOURCE_EVENT_BLOCK
CLOSED = HISTORICAL.replace(
    b"    server_name dev-ai-task.cstlogistic.co.id;\n",
    b"    server_name dev-ai-task.cstlogistic.co.id;\n\n" + boot.B00104_INCLUDE + b"\n", 1,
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
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.active = self.root / "active.conf"
        self.backup = self.root / "window-backup.conf"
        self.historical = self.root / "historical-backup.conf"
        self.snippet = self.root / "snippet.conf"
        self.active.write_bytes(CLOSED)
        self.active.chmod(0o600)
        self.historical.write_bytes(HISTORICAL)
        self.historical.chmod(0o600)
        self.snippet.write_bytes(SNIPPET)
        self.snippet.chmod(0o644)
        self.historical_before = (self.historical.stat().st_ino, self.historical.read_bytes())

        stack = ExitStack()
        self.addCleanup(stack.close)
        values = {
            "B00104_CLOSED_SHA256": hashlib.sha256(CLOSED).hexdigest(),
            "B00104_SNIPPET_SHA256": hashlib.sha256(SNIPPET).hexdigest(),
            "B00104_SNIPPET_SIZE": len(SNIPPET),
            "PR254_CLOSED_SNAPSHOTS": frozenset((hashlib.sha256(HISTORICAL).hexdigest(),)),
        }
        stack.enter_context(patch.dict(boot.__dict__, values))
        stack.enter_context(patch.dict(restore.canonical_closed.__globals__, values))
        stack.enter_context(patch.object(restore.canonical_closed, "__defaults__", (self.snippet,)))
        stack.enter_context(root_fixture_metadata())

    def assert_historical_unchanged(self):
        self.assertEqual((self.historical.stat().st_ino, self.historical.read_bytes()),
                         self.historical_before)

    def prepare(self):
        self.assertEqual(restore.prepare(self.active, self.backup),
                         hashlib.sha256(CLOSED).hexdigest())
        self.assertEqual(self.backup.read_bytes(), CLOSED)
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
        self.assertEqual(opened, CLOSED.replace(boot.GATE, boot.COMMENT, 1))
        self.assertEqual(restore.permitted_open_to_closed(opened), CLOSED)
        self.assertEqual(opened.count(boot.B00104_INCLUDE), 1)
        self.assertEqual(self.active.read_bytes(), CLOSED)  # pure helper never opens

    def test_open_requires_the_fresh_exact_snapshot(self):
        for baseline in (HISTORICAL, CLOSED + b"\n# drift"):
            with self.subTest(baseline=hashlib.sha256(baseline).hexdigest()):
                with self.assertRaisesRegex(restore.GuardError, "WINDOW_BASELINE_MISMATCH"):
                    restore.permitted_closed_to_open(CLOSED, baseline)

    def test_primary_close_preserves_current_include_and_root0600(self):
        self.prepare()
        self.active.write_bytes(self.opened())
        with patch.object(restore, "run_maintenance") as maintenance, \
             patch.object(restore, "verify_public_gate_closed") as public:
            outcome = restore.restore(self.active, self.backup, ["fixture-test"], ["fixture-reload"])
        self.assertEqual(outcome, "RESTORED_GATE_CLOSED_VERIFIED")
        maintenance.assert_called_once()
        public.assert_called_once()
        self.assertEqual(self.active.read_bytes(), CLOSED)
        self.assertEqual(self.active.stat().st_mode & 0o777, 0o600)
        self.assert_historical_unchanged()

    def test_primary_refuses_old_snapshot_even_if_both_are_canonical(self):
        self.backup.write_bytes(HISTORICAL)
        self.backup.chmod(0o600)
        for active in (CLOSED, CLOSED.replace(boot.GATE, boot.COMMENT, 1)):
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
            self.assertEqual(self.backup.read_bytes(), CLOSED)
        self.assert_historical_unchanged()

    def test_boot_refuses_closed_downgrade_when_fresh_snapshot_binds_include(self):
        self.prepare()
        self.active.write_bytes(HISTORICAL)
        self.assertEqual(boot.guarded(self.active, self.backup, self.snippet),
                         ("BLOCK_WINDOW_BASELINE_MISMATCH", 2))
        self.assertEqual(self.active.read_bytes(), HISTORICAL)
        self.assertEqual(self.backup.read_bytes(), CLOSED)
        self.assert_historical_unchanged()

    def test_boot_refuses_closed_current_vhost_with_old_snapshot(self):
        self.backup.write_bytes(HISTORICAL)
        self.backup.chmod(0o600)
        self.assertEqual(boot.guarded(self.active, self.backup, self.snippet),
                         ("BLOCK_WINDOW_BASELINE_MISMATCH", 2))
        self.assertEqual(self.active.read_bytes(), CLOSED)

    def test_boot_accepts_equal_closed_window_snapshot_without_rewrite(self):
        self.prepare()
        inode = self.active.stat().st_ino
        self.assertEqual(boot.guarded(self.active, self.backup, self.snippet),
                         ("PASS_GATE_CLOSED", 0))
        self.assertEqual(self.active.stat().st_ino, inode)
        self.assertEqual(self.active.read_bytes(), CLOSED)
        self.assert_historical_unchanged()

    def test_boot_restores_exact_current_snapshot_before_nginx_can_start(self):
        self.prepare()
        self.active.write_bytes(self.opened())
        self.assertEqual(boot.guarded(self.active, self.backup, self.snippet),
                         ("PASS_RESTORED_GATE", 0))
        self.assertEqual(self.active.read_bytes(), CLOSED)
        self.assertEqual(self.active.stat().st_mode & 0o777, 0o600)
        self.assert_historical_unchanged()

    def test_boot_refuses_open_with_old_or_missing_window_snapshot(self):
        opened = CLOSED.replace(boot.GATE, boot.COMMENT, 1)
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
        self.assertEqual(fallback.recovery_plan(guard, self.opened(), CLOSED),
                         "OPEN_SITE_RESTORE_APPROVED_GUARD")
        with self.assertRaisesRegex(fallback.RecoveryBlocked, "BACKUP_DOES_NOT_MATCH"):
            fallback.recovery_plan(guard, self.opened(), HISTORICAL)

    def test_fallback_accepts_only_explicit_safe_active_modes(self):
        for mode in (0o600, 0o644):
            self.active.chmod(mode)
            self.assertEqual(fallback.read_root_file(self.active, (0o600, 0o644), 200_000), CLOSED)
        for mode in (0o640, 0o660, 0o666, 0o777):
            self.active.chmod(mode)
            with self.assertRaises(fallback.RecoveryBlocked):
                fallback.read_root_file(self.active, (0o600, 0o644), 200_000)

    def test_modified_or_missing_snippet_prevents_all_admission_and_open(self):
        for data in (SNIPPET + b"\n# change", b"X" * len(SNIPPET)):
            self.snippet.write_bytes(data)
            self.assertFalse(boot.canonical_closed(CLOSED, self.snippet))
            self.assertFalse(restore.checked(CLOSED))
            with self.assertRaises(restore.GuardError):
                restore.permitted_closed_to_open(CLOSED, CLOSED)
        self.snippet.unlink()
        self.assertFalse(boot.canonical_closed(CLOSED, self.snippet))

    def test_snippet_symlink_hardlink_fifo_and_writable_metadata_are_refused(self):
        self.snippet.chmod(0o666)
        self.assertFalse(boot.canonical_closed(CLOSED, self.snippet))
        self.snippet.chmod(0o644)
        hardlink = self.root / "hardlink"
        os.link(self.snippet, hardlink)
        self.assertFalse(boot.canonical_closed(CLOSED, self.snippet))
        hardlink.unlink()
        target = self.root / "target"
        self.snippet.rename(target)
        self.snippet.symlink_to(target)
        self.assertFalse(boot.canonical_closed(CLOSED, self.snippet))
        self.snippet.unlink()
        os.mkfifo(self.snippet, 0o600)
        self.assertFalse(boot.canonical_closed(CLOSED, self.snippet))

    def test_unknown_edit_or_duplicate_gate_never_normalizes_to_allowed_vhost(self):
        for data in (CLOSED + b"\n# unrelated drift", CLOSED + boot.GATE,
                     CLOSED.replace(boot.B00104_INCLUDE, b"# include removed"),
                     CLOSED.replace(b"18082", b"18083")):
            self.assertFalse(boot.canonical_closed(data, self.snippet))
            self.assertFalse(restore.checked(data))


class ReviewedSourceBoundaryTests(unittest.TestCase):
    def test_upstream_hub281_admission_unchanged_except_window_backup_binding(self):
        source = SOURCE.read_text()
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

    def test_all_closeout_paths_share_fresh_backup_and_preserve_historical_path(self):
        self.assertEqual(boot.BACKUP, WINDOW_PATH)
        self.assertEqual(restore.BACKUP, WINDOW_PATH)
        self.assertEqual(fallback.BACKUP, WINDOW_PATH)
        self.assertEqual(restore.HISTORICAL_BACKUP, HISTORICAL_PATH)
        self.assertNotEqual(WINDOW_PATH, HISTORICAL_PATH)

    def test_production_pair_is_exact_and_different_inputs_are_not_caller_pins(self):
        self.assertEqual(boot.B00104_CLOSED_SHA256,
                         "bdefed9bf4f35c6dc12a5c1bcb0d51dc7960c22fa02f843603fef6396a97ba60")
        self.assertEqual(boot.B00104_SNIPPET_SHA256,
                         "dbdd62263288ad8e7738924a7f8097cf43910ed1e9e7657de70a9fc88c9fd6e7")
        self.assertEqual(boot.B00104_SNIPPET_SIZE, 3268)
        self.assertEqual(restore.BOOT_SOURCE_SHA256, hashlib.sha256(SOURCE.read_bytes()).hexdigest())


if __name__ == "__main__":
    unittest.main()
