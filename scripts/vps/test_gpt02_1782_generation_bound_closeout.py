#!/usr/bin/env python3
"""Generation-bound closeout fixtures. No live Nginx, systemd or credentials."""
import contextlib
from io import StringIO
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock, patch
import tempfile
import unittest
import subprocess
import os

import gpt02_1782_failclosed_boot_precheck as boot
import gpt02_owner_ledger_nginx_restore_guard as primary
import gpt02_1782_close_only_fallback as fallback

GID = "aacfa951-289b-4a21-8a4b-76c104b40410"
SHA = "d" * 64
CLOSED = b"# synthetic GPT02 closed configuration\n"
OPEN = b"# synthetic GPT02 approved opened configuration\n"


def fixture_context(snapshot_path, data=CLOSED, coordination="MATCH"):
    return SimpleNamespace(
        generation_id=GID, context_sha256=SHA,
        snapshot_bytes=CLOSED, snapshot_path=snapshot_path,
        coordination=coordination,
        document={"sourceHashes":{"fallback":"a"*64}}
    )


@unittest.skipUnless(os.geteuid()==0, "root-owned fixture under /var/lib")
class BootGenerationTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="gpt02-generation-", dir="/var/lib")
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.snapshot = self.root / "closed-vhost.conf"
        self.snapshot.write_bytes(CLOSED)
        self.active = self.root / "nginx.test.conf"
        self.active.write_bytes(CLOSED)
        self.ctx = fixture_context(self.snapshot)
        self.mod = SimpleNamespace(
            resolve_active=lambda **kwargs: self.ctx,
            read_root_file=self.read_record,
            expected_opened=lambda ctx: OPEN,
        )

    def read_record(self, path, *, limit):
        p=Path(path);s=p.stat()
        return SimpleNamespace(data=p.read_bytes(), identity=(s.st_dev,s.st_ino))

    def gate(self):
        return contextlib.ExitStack()

    def test_closed_generation_is_noop(self):
        with patch.object(boot, "verify_context_sources"),\
             patch.object(boot, "canonical_closed", return_value=True),\
             patch.object(boot.os, "replace", side_effect=AssertionError("NO_MUTATION")):
            status, code = boot.guarded_generation(self.mod, self.ctx, active=self.active)
        self.assertEqual((status,code),("PASS_GENERATION_GATE_CLOSED",0))
        self.assertEqual(self.active.read_bytes(),CLOSED)

    def test_other_active_generation_refuses_without_mutation(self):
        self.mod.resolve_active=lambda **kwargs: None
        with patch.object(boot, "verify_context_sources"),\
             patch.object(boot, "canonical_closed", return_value=True),\
             patch.object(boot.os, "replace", side_effect=AssertionError("NO_MUTATION")):
            status, code = boot.guarded_generation(self.mod,self.ctx,active=self.active)
        self.assertEqual((status,code),("BLOCK_GENERATION_COORDINATION",2))
        self.assertEqual(self.active.read_bytes(),CLOSED)

    def test_unrecognized_active_bytes_block(self):
        self.active.write_bytes(b"an unrelated vhost")
        with patch.object(boot,"verify_context_sources"),\
             patch.object(boot,"canonical_closed",return_value=True),\
             patch.object(boot.os,"replace",side_effect=AssertionError("NO_MUTATION")):
            status,code=boot.guarded_generation(self.mod,self.ctx,active=self.active)
        self.assertEqual((status,code),("BLOCK_GENERATION_ACTIVE_MISMATCH",2))

    def test_exact_opened_vhost_restores_closed_bytes(self):
        self.active.write_bytes(OPEN)
        with patch.object(boot,"verify_context_sources"),\
             patch.object(boot,"canonical_closed",return_value=True):
            status,code=boot.guarded_generation(self.mod,self.ctx,active=self.active)
        self.assertEqual((status,code),("PASS_GENERATION_GATE_RESTORED",0))
        self.assertEqual(self.active.read_bytes(),CLOSED)

    def test_snapshot_swap_is_refused(self):
        self.snapshot.write_bytes(b"tampered snapshot")
        with patch.object(boot,"verify_context_sources"),\
             patch.object(boot,"canonical_closed",return_value=True),\
             patch.object(boot.os,"replace",side_effect=AssertionError("NO_MUTATION")):
            status,code=boot.guarded_generation(self.mod,self.ctx,active=self.active)
        self.assertEqual((status,code),("BLOCK_GENERATION_SNAPSHOT_CHANGED",2))

    def test_runtime_corrupt_pointer_never_uses_legacy(self):
        fake=SimpleNamespace(resolve_active=MagicMock(side_effect=RuntimeError("corrupt")))
        with patch.object(boot,"load_attempt_context",return_value=fake),\
             patch.object(boot,"guarded",side_effect=AssertionError("LEGACY_UNSAFE")):
            status,code=boot.guarded_runtime()
        self.assertEqual((status,code),("BLOCK_GENERATION_CONTEXT_UNVERIFIED",2))


class PrimaryGenerationTests(unittest.TestCase):
    def test_arm_requires_native_pinned_location(self):
        ctx=fixture_context(Path("/var/lib/synthetic-only"))
        module=SimpleNamespace(generation_id=lambda x:x,context_digest=lambda x:x)
        with patch.object(primary,"attempt_context",return_value=module),\
             patch.object(primary,"_generation_active",return_value=ctx),\
             patch.object(primary.subprocess,"run",side_effect=AssertionError("NO_TIMER")):
            with self.assertRaisesRegex(primary.GuardError,"GENERATION_NATIVE_GUARD_REQUIRED"):
                primary.arm_generation(GID,SHA)

    def test_retired_generation_refuses_before_close_side_effects(self):
        with patch.object(primary,"attempt_context",return_value=object()),\
             patch.object(primary,"_generation_bound",
                          side_effect=primary.GuardError("GENERATION_ALREADY_RETIRED")),\
             patch.object(primary,"atomic_root_write",side_effect=AssertionError("NO_WRITE")),\
             patch.object(primary,"run_maintenance",side_effect=AssertionError("NO_RELOAD")):
            with self.assertRaisesRegex(primary.GuardError,"GENERATION_ALREADY_RETIRED"):
                primary.restore_generation(GID,SHA)

    def test_generation_timer_is_bound_and_hardened_without_real_start(self):
        ctx=fixture_context(Path("/var/lib/synthetic-only"))
        unit="gpt02-1782-owner-ledger-restore-"+GID
        module=SimpleNamespace(generation_id=lambda x:x,context_digest=lambda x:x,
            read_root_file=lambda path,limit:SimpleNamespace(data=CLOSED))
        calls=[]
        def fake_run(argv, **kwargs):
            calls.append(argv)
            if argv[0]=="systemctl":
                return subprocess.CompletedProcess(argv,0,stdout=b"not-found\n")
            if argv[0]=="systemd-run":
                return subprocess.CompletedProcess(argv,0)
            raise AssertionError("UNEXPECTED_SUBPROCESS")
        with patch.object(primary,"attempt_context",return_value=module),\
             patch.object(primary,"_generation_active",return_value=ctx),\
             patch.object(primary,"LIVE_RESTORE",Path(primary.__file__).absolute()),\
             patch.object(primary,"trusted_script",return_value=True),\
             patch.object(primary,"_generation_arm_fence") as fence,\
             patch.object(primary,"verify_armed_timer_properties") as timer_check,\
             patch.object(primary.subprocess,"run",side_effect=fake_run):
            status=primary.arm_generation(GID,SHA)
        self.assertEqual(status,"GENERATION_WATCHDOG_ARMED_SOURCE_VERIFIED")
        self.assertEqual(len(calls),3)
        self.assertEqual([call[0] for call in calls],["systemctl","systemctl","systemd-run"])
        scheduled=calls[2]
        self.assertIn("--unit="+unit,scheduled)
        self.assertIn("--on-active=30s",scheduled)
        for prop in ("NoNewPrivileges=yes","ProtectSystem=strict",
                     "ReadWritePaths=/etc/nginx","PrivateTmp=yes","ProtectHome=yes",
                     "RestrictNamespaces=yes","MemoryMax=64M","TasksMax=12"):
            self.assertIn("--property="+prop,scheduled)
        self.assertEqual(scheduled[-7:],[
            "/usr/bin/python3",str(Path(primary.__file__).absolute()),
            "--restore","--generation",GID,"--context-sha",SHA])
        fence.assert_called_once()
        timer_check.assert_called_once_with(unit)

    def test_previous_fence_blocks_second_timer_request(self):
        ctx=fixture_context(Path("/var/lib/synthetic-only"))
        module=SimpleNamespace(generation_id=lambda x:x,context_digest=lambda x:x,
            read_root_file=lambda path,limit:SimpleNamespace(data=CLOSED))
        calls=[]
        def fake_run(argv, **kwargs):
            calls.append(argv)
            return subprocess.CompletedProcess(argv,0,stdout=b"not-found\n")
        with patch.object(primary,"attempt_context",return_value=module),\
             patch.object(primary,"_generation_active",return_value=ctx),\
             patch.object(primary,"LIVE_RESTORE",Path(primary.__file__).absolute()),\
             patch.object(primary,"trusted_script",return_value=True),\
             patch.object(primary,"_generation_arm_fence",
                          side_effect=primary.GuardError("GENERATION_PRIMARY_ALREADY_ATTEMPTED")),\
             patch.object(primary.subprocess,"run",side_effect=fake_run):
            with self.assertRaisesRegex(primary.GuardError,"GENERATION_PRIMARY_ALREADY_ATTEMPTED"):
                primary.arm_generation(GID,SHA)
        self.assertEqual([c[0] for c in calls],["systemctl","systemctl"])

    def test_legacy_arm_disallowed_in_live_runtime(self):
        with patch.object(primary,"_LIVE_RUNTIME",True),\
             patch.object(primary.sys,"argv",["restore.py","--arm"]),\
             patch.object(primary.os,"geteuid",return_value=0),\
             patch.object(primary.os,"getegid",return_value=0),\
             patch.object(primary,"arm",side_effect=AssertionError("NO_ARM")),\
             patch.object(primary,"attempt_context",return_value=SimpleNamespace(
                 resolve_active=lambda **kwargs: None)):
            with contextlib.redirect_stdout(StringIO()),contextlib.redirect_stderr(StringIO()):
                status=primary.main()
        self.assertEqual(status,1)

    def test_original_close_only_still_possible_if_idle(self):
        with patch.object(primary,"_LIVE_RUNTIME",True),\
             patch.object(primary.sys,"argv",["restore.py","--restore"]),\
             patch.object(primary.os,"geteuid",return_value=0),\
             patch.object(primary.os,"getegid",return_value=0),\
             patch.object(primary,"attempt_context",return_value=SimpleNamespace(
                 resolve_active=lambda **kwargs: None)),\
             patch.object(primary,"restore_serialized",return_value="CLOSED") as verified_mock,\
             patch.object(primary,"arm",side_effect=AssertionError("NO_ARM")),\
             patch.object(primary,"run_maintenance",side_effect=AssertionError("NO_MAINTENANCE")),\
             patch.object(primary.subprocess,"run",side_effect=AssertionError("NO_PROCESS")):
            with contextlib.redirect_stdout(StringIO()):
                status=primary.main()
        self.assertEqual(status,0)
        verified_mock.assert_called_once()


class FallbackGenerationTests(unittest.TestCase):
    def test_legacy_close_refuses_current_generation(self):
        with patch.object(fallback,"pinned_guard",return_value={
            "attempt_context":lambda:SimpleNamespace(resolve_active=lambda **kwargs:object())}):
            with self.assertRaisesRegex(fallback.RecoveryBlocked,"GENERATION_BOUND_CLOSE_REQUIRED"):
                fallback._require_legacy_idle()

    def test_already_closed_vhost_never_restarts_timer(self):
        ctx=fixture_context(Path("/tmp/test"),coordination="MATCH")
        verify=MagicMock()
        chain=[(dict(verify_public_gate_closed=verify),None,ctx,CLOSED)]*4
        with patch.object(fallback,"generation_evidence",side_effect=chain),\
             patch.object(fallback.subprocess,"run",side_effect=AssertionError("NO_SUBPROCESS")):
            result=fallback.close_generation(GID)
        self.assertEqual(result["recovery"],"GENERATION_CLOSED_503_VERIFIED")
        self.assertFalse(result["existing_guard_invoked"])
        self.assertFalse(result["readerE2eVerified"])

    def test_pointer_unresolved_is_reported_not_pass(self):
        ctx=fixture_context(Path("/tmp/test"),coordination="UNRESOLVED")
        chain=[(dict(verify_public_gate_closed=lambda:None),None,ctx,CLOSED)]*4
        with patch.object(fallback,"generation_evidence",side_effect=chain),\
             patch.object(fallback.subprocess,"run",side_effect=AssertionError("NO_SUBPROCESS")):
            result=fallback.close_generation(GID)
        self.assertEqual(result["recovery"],"CLOSED_POINTER_UNRESOLVED")
        self.assertEqual(result["coordination"],"UNRESOLVED")

    def test_other_generation_is_never_reselected(self):
        ctx=fixture_context(Path("/tmp/test"))
        with patch.object(fallback,"generation_evidence",side_effect=[
            (dict(verify_public_gate_closed=lambda:None),None,ctx,CLOSED),
            fallback.RecoveryBlocked("OTHER_GENERATION_ACTIVE"),
        ]),patch.object(fallback.subprocess,"run",side_effect=AssertionError("NO_SUBPROCESS")):
            with self.assertRaisesRegex(fallback.RecoveryBlocked,"OTHER_GENERATION_ACTIVE"):
                fallback.close_generation(GID)


class NativeServiceSourceContractTests(unittest.TestCase):
    def test_per_generation_fallback_units_have_no_autostart_or_authority(self):
        root=Path(__file__).resolve().parents[2]
        base=root / "deploy/ai-coding-standalone-dev"
        unit=(base / "gpt02-1782-close-only-fallback@.service").read_text()
        timer=(base / "gpt02-1782-close-only-fallback@.timer").read_text()
        self.assertEqual(unit.count("ExecStart="),1)
        self.assertIn("ExecStart=/usr/bin/python3 /usr/local/sbin/gpt02_1782_close_only_fallback.py --close-only --generation %i",unit)
        self.assertIn("NoNewPrivileges=yes",unit)
        self.assertIn("ProtectSystem=strict",unit)
        self.assertIn("ReadWritePaths=/etc/nginx",unit)
        self.assertIn("ProtectHome=yes",unit)
        self.assertIn("RestrictNamespaces=yes",unit)
        self.assertNotIn("[Install]",unit)
        self.assertNotIn("Wants=nginx.service",unit)
        self.assertNotIn("Requires=nginx.service",unit)
        self.assertNotIn("systemd-run",unit)
        self.assertIn("OnActiveSec=25s",timer)
        self.assertIn("TimeoutStartSec=55s",unit)
        self.assertIn("TimeoutStopSec=5s",unit)
        self.assertIn("AccuracySec=1s",timer)
        self.assertIn("RandomizedDelaySec=0",timer)
        self.assertIn("Persistent=false",timer)
        self.assertNotIn("[Install]",timer)
        self.assertIn("Unit=gpt02-1782-close-only-fallback@%i.service",timer)


if __name__ == "__main__":
    unittest.main()
