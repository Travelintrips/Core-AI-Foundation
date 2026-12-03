#!/usr/bin/env python3
"""Offline GPT02 boot-after-restart semantics. Only TEMPORARY fixture files.

These tests model a boot/start sequence by calling the EXISTING pinned pure
precheck on synthetic file paths; they do NOT restart the VPS or Nginx.
"""
import hashlib
import importlib.util
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

SRC=Path(__file__).with_name("gpt02_1782_failclosed_boot_precheck.py")
spec=importlib.util.spec_from_file_location("gpt02_boot_recovery_fixture",SRC)
boot=importlib.util.module_from_spec(spec)
spec.loader.exec_module(boot)

CLOSED=b"server {\nlocation ^~ /api/gpt02-owner-ledger/ {\n"+boot.GATE+b"\n}\n}\n"
OPEN=CLOSED.replace(boot.GATE,boot.COMMENT,1)


class BootRestartFixtureTests(unittest.TestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        root=Path(self.temp.name)
        self.active=root/"dev-ai-task.cstlogistic.co.id"
        self.backup=root/"gpt02-approved-backup.conf"
        self.active.write_bytes(CLOSED)
        self.allowed=patch.object(boot,"canonical_closed",
                                  side_effect=lambda data,*_args:data==CLOSED)
        self.allowed.start()
        self.addCleanup(self.allowed.stop)

    def guarded_with_synthetic_backup_owner(self, owner_uid=0):
        """Model only backup st_uid on a non-root runner; all bytes/modes real.

        CI is not root, and the unchanged production boot guard intentionally
        rejects non-root backups. A fixture must model a root-owned sealed
        backup to reach the later exact-byte restoration checks.
        """
        actual_stat=Path.stat
        def synthetic_stat(path,*args,**kw):
            info=actual_stat(path,*args,**kw)
            if path==self.backup:
                fields=list(info)
                fields[4]=owner_uid
                fields[5]=0
                return os.stat_result(fields)
            return info
        with patch.object(Path,"stat",synthetic_stat):
            return boot.guarded(self.active,self.backup)

    def test_prior_reviewed_boot_source_is_preserved_with_only_generation_additions(self):
        source = SRC.read_text()
        marker = "\n# Fixed, source-pinned read-only generation resolver."
        self.assertEqual(source.count(marker), 1)
        old_body, _, extended = source.partition(marker)
        self.assertEqual(extended.count('\nif __name__ == "__main__":'), 1)
        entry = '\nif __name__ == "__main__":' + extended.split(
            '\nif __name__ == "__main__":', 1)[1]
        self.assertEqual(entry.count("state, code = guarded_runtime()"), 1)
        old_source = (old_body + entry.replace(
            "state, code = guarded_runtime()", "state, code = guarded()", 1)
        ).replace("import fcntl\n", "").replace("import types\n", "")
        self.assertEqual(
            hashlib.sha256(old_source.encode()).hexdigest(),
            "c1b854f64e35f6024316c280ddaa115a7bdfd48e7a392da0cf34f786b8dd852a",
        )

    def test_boot_with_closed_gate_and_no_backup_passes_without_write(self):
        before=self.active.stat()
        result,code=boot.guarded(self.active,self.backup)
        self.assertEqual((result,code),("PASS_GATE_CLOSED",0))
        self.assertEqual(self.active.read_bytes(),CLOSED)
        self.assertEqual(self.active.stat().st_ino,before.st_ino)

    def test_start_after_open_with_exact_0600_backup_restores_fixture(self):
        self.backup.write_bytes(CLOSED)
        self.backup.chmod(0o600)
        self.active.write_bytes(OPEN)
        result,code=self.guarded_with_synthetic_backup_owner()
        self.assertEqual((result,code),("PASS_RESTORED_GATE",0))
        self.assertEqual(self.active.read_bytes(),CLOSED)
        self.assertEqual(self.backup.read_bytes(),CLOSED)

    def test_start_after_open_without_rollback_backup_is_blocked(self):
        self.active.write_bytes(OPEN)
        result,code=boot.guarded(self.active,self.backup)
        self.assertEqual((result,code),("BLOCK_MISSING_BACKUP",2))
        self.assertEqual(self.active.read_bytes(),OPEN)

    def test_start_after_unrecognized_nginx_change_is_blocked(self):
        self.active.write_bytes(OPEN+b"\n# unknown deployment")
        self.backup.write_bytes(CLOSED)
        self.backup.chmod(0o600)
        result,code=self.guarded_with_synthetic_backup_owner()
        self.assertEqual((result,code),("BLOCK_UNEXPECTED_ACTIVE_CHANGE",2))
        self.assertEqual(self.active.read_bytes(),OPEN+b"\n# unknown deployment")

    def test_start_with_untrusted_backup_mode_is_blocked(self):
        self.active.write_bytes(OPEN)
        self.backup.write_bytes(CLOSED)
        self.backup.chmod(0o644)
        result,code=self.guarded_with_synthetic_backup_owner()
        self.assertEqual((result,code),("BLOCK_UNTRUSTED_BACKUP",2))
        self.assertEqual(self.active.read_bytes(),OPEN)

    def test_start_with_invalid_backup_bytes_is_blocked(self):
        self.active.write_bytes(OPEN)
        self.backup.write_bytes(CLOSED+b"\n# drift")
        self.backup.chmod(0o600)
        result,code=self.guarded_with_synthetic_backup_owner()
        self.assertEqual((result,code),("BLOCK_INVALID_BASELINE",2))
        self.assertEqual(self.active.read_bytes(),OPEN)

    def test_nonroot_backup_is_refused_even_if_0600_and_bytes_match(self):
        self.active.write_bytes(OPEN)
        self.backup.write_bytes(CLOSED)
        self.backup.chmod(0o600)
        result,code=self.guarded_with_synthetic_backup_owner(owner_uid=1001)
        self.assertEqual((result,code),("BLOCK_UNTRUSTED_BACKUP",2))
        self.assertEqual(self.active.read_bytes(),OPEN)

    def test_start_with_backup_symlink_is_blocked(self):
        underlying=Path(self.temp.name)/"underlying"
        underlying.write_bytes(CLOSED)
        underlying.chmod(0o600)
        self.backup.symlink_to(underlying)
        self.active.write_bytes(OPEN)
        result,code=boot.guarded(self.active,self.backup)
        self.assertEqual((result,code),("BLOCK_MISSING_BACKUP",2))
        self.assertEqual(self.active.read_bytes(),OPEN)

    def test_start_with_active_symlink_is_blocked(self):
        target=Path(self.temp.name)/"target"
        target.write_bytes(CLOSED)
        self.active.unlink()
        self.active.symlink_to(target)
        result,code=boot.guarded(self.active,self.backup)
        self.assertEqual((result,code),("BLOCK_ACTIVE_NOT_REGULAR",2))
        self.assertEqual(target.read_bytes(),CLOSED)

    def test_start_with_double_opening_comment_refuses_restore(self):
        self.active.write_bytes(OPEN+b"\n"+boot.COMMENT)
        self.backup.write_bytes(CLOSED)
        self.backup.chmod(0o600)
        result,code=self.guarded_with_synthetic_backup_owner()
        self.assertEqual((result,code),("BLOCK_UNEXPECTED_ACTIVE_CHANGE",2))

    def test_primary_and_secondary_are_independent_source_units(self):
        primary=Path(__file__).with_name("gpt02_owner_ledger_nginx_restore_guard.py")
        secondary=Path(__file__).with_name("gpt02_1782_close_only_fallback.py")
        a=primary.read_text()
        b=secondary.read_text()
        self.assertIn('unit = "gpt02-1782-owner-ledger-restore"',a)
        self.assertIn('BACKUP = Path("/etc/nginx/dev-ai-task.gpt02-1782-window-backup.conf")',b)
        self.assertIn('"--active", str(ACTIVE)',b)
        self.assertNotIn('"--arm",',b)
        # Not an actual multi-timer race test or live boot proof.

    def test_secondary_timer_is_nonpersistent_and_too_late_for_primary_90s_cap(self):
        source=(Path(__file__).parents[2]/
                "deploy/ai-coding-standalone-dev/gpt02-1782-close-only-fallback.timer")
        text=source.read_text()
        self.assertIn("OnActiveSec=110s",text)
        self.assertIn("Persistent=false",text)
        self.assertNotIn("\n[Install]",text)
        # The secondary fallback is NEVER accepted as the primary deadline.

    def test_synthetic_boot_fixture_is_not_live_systemd_validation(self):
        self.assertEqual(boot.ACTIVE,Path("/etc/nginx/sites-enabled/dev-ai-task.cstlogistic.co.id"))
        self.assertNotEqual(self.active,boot.ACTIVE)
        self.assertFalse((Path(self.temp.name)/"systemd_service_started").exists())


if __name__=="__main__":
    unittest.main()
