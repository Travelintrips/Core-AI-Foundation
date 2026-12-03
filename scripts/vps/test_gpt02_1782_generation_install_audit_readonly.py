"""Candidate generation source audit. Tests only; no runtime unit mutations."""
from __future__ import annotations

from hashlib import sha256
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import gpt02_1782_generation_install_audit_readonly as audit


class SourceFamilySchemaTests(unittest.TestCase):
    def test_fixed_exact_core_family_and_source_hashes(self):
        self.assertEqual({x.key for x in audit.COMPONENTS}, {
            "context","boot","primary","readiness","fallback","negative","budget",
            "nativeObservation","fallbackService","fallbackTimer"})
        self.assertEqual(len(audit.COMPONENTS),10)
        self.assertTrue(all(x.location.is_absolute() for x in audit.COMPONENTS))
        self.assertTrue(all(x.location.parts[1] in {"usr","etc"} for x in audit.COMPONENTS))
        self.assertTrue(all(x.mode == 0o700 for x in audit.COMPONENTS[:8]))
        self.assertTrue(all(x.mode == 0o644 for x in audit.COMPONENTS[8:]))
        self.assertEqual(len({x.location for x in audit.COMPONENTS}),10)
        self.assertTrue(all(len(x.digest)==64 for x in audit.COMPONENTS))

    def test_reviewed_source_bytes_match_all_ten_runtime_pins(self):
        """Pin values must refer to actual source bytes, not just valid-looking SHA."""
        root = Path(__file__).resolve().parents[2]
        source = {
            "context": "scripts/vps/gpt02_1782_attempt_context.py",
            "boot": "scripts/vps/gpt02_1782_failclosed_boot_precheck.py",
            "primary": "scripts/vps/gpt02_owner_ledger_nginx_restore_guard.py",
            "readiness": "scripts/vps/gpt02_owner_ledger_fresh_readiness_readonly.py",
            "fallback": "scripts/vps/gpt02_1782_close_only_fallback.py",
            "negative": "scripts/vps/gpt02_1782_negative_window_v10_readonly.py",
            "budget": "scripts/vps/gpt02_1782_primary_timer_budget_readonly.py",
            "nativeObservation": "scripts/vps/gpt02_1782_native_custodian_observation_readonly.py",
            "fallbackService": "deploy/ai-coding-standalone-dev/gpt02-1782-close-only-fallback@.service",
            "fallbackTimer": "deploy/ai-coding-standalone-dev/gpt02-1782-close-only-fallback@.timer",
        }
        self.assertEqual(set(source), {c.key for c in audit.COMPONENTS})
        for component in audit.COMPONENTS:
            with self.subTest(component=component.key):
                file = root / source[component.key]
                self.assertTrue(file.is_file(), f"missing reviewed source: {component.key}")
                self.assertEqual(
                    sha256(file.read_bytes()).hexdigest(), component.digest,
                    f"reviewed source hash drift: {component.key}",
                )

    def test_transitive_closeout_source_hash_chain(self):
        """Boot, primary restore and secondary closer must pin the same bundle."""
        import re
        root = Path(__file__).resolve().parents[2]
        pins = {c.key: c.digest for c in audit.COMPONENTS}
        sources = {
            "boot": root / "scripts/vps/gpt02_1782_failclosed_boot_precheck.py",
            "primary": root / "scripts/vps/gpt02_owner_ledger_nginx_restore_guard.py",
            "fallback": root / "scripts/vps/gpt02_1782_close_only_fallback.py",
        }
        expected = (
            ("boot", "CONTEXT_SOURCE_SHA256", "context"),
            ("primary", "BOOT_SOURCE_SHA256", "boot"),
            ("fallback", "GUARD_SHA", "primary"),
        )
        for consumer, symbol, provider in expected:
            with self.subTest(consumer=consumer, provider=provider):
                data = sources[consumer].read_text(encoding="utf-8")
                matches = re.findall(
                    r"(?m)^" + symbol + r'\s*=\s*"([0-9a-f]{64})"', data
                )
                self.assertEqual(matches, [pins[provider]])

    def test_fallback_instance_units_are_close_only_and_uninstalled(self):
        """Static checks only; timer timing alone cannot prove live recovery."""
        root = Path(__file__).resolve().parents[2]
        directory = root / "deploy/ai-coding-standalone-dev"
        service = (directory / "gpt02-1782-close-only-fallback@.service").read_text()
        timer = (directory / "gpt02-1782-close-only-fallback@.timer").read_text()
        self.assertIn(
            "ExecStart=/usr/bin/python3 /usr/local/sbin/gpt02_1782_close_only_fallback.py --close-only --generation %i",
            service,
        )
        for item in ("Type=oneshot", "User=root", "NoNewPrivileges=yes",
                     "ProtectSystem=strict", "UMask=0077"):
            self.assertIn(item, service)
        for item in ("OnActiveSec=25s", "AccuracySec=1s",
                     "RandomizedDelaySec=0",
                     "Unit=gpt02-1782-close-only-fallback@%i.service",
                     "Persistent=false"):
            self.assertIn(item, timer)
        self.assertNotIn("[Install]", service)
        self.assertNotIn("[Install]", timer)

    def test_dependency_gap_is_exact_and_never_admits_installation(self):
        from gpt02_1782_attempt_context import SOURCE_HASH_KEYS, PREDECESSOR_HASH_KEYS
        covered = {component.key for component in audit.COMPONENTS}
        self.assertEqual(set(audit.uncovered_dependency_keys()),
                         SOURCE_HASH_KEYS - covered)
        self.assertEqual(set(audit.unverified_predecessor_keys()),
                         PREDECESSOR_HASH_KEYS)
        self.assertEqual(set(audit.uncovered_dependency_keys()), {
            "wrapper", "loader", "mountGate", "custodianUnit",
            "readerLoaderUnit", "custodianBundle", "custodianDropIn"})
        with patch.object(audit.os, "geteuid", return_value=0), \\
             patch.object(audit.os, "getegid", return_value=0), \\
             patch.object(audit, "_check_one", return_value="MATCHED"):
            result = audit.audit_installed_generation_family()
        self.assertEqual(result.status, "CORE_SOURCE_FAMILY_MATCHED_NOT_AUTHORITY")
        self.assertEqual(result.uncovered_dependencies, audit.uncovered_dependency_keys())
        self.assertEqual(result.unverified_predecessors, audit.unverified_predecessor_keys())
        self.assertFalse(result.all_generation_dependencies_verified)
        self.assertFalse(result.reserve_permitted)

    def test_non_root_identity_denied_without_reading_files(self):
        with patch.object(audit.os,"geteuid",return_value=1000), \
             patch.object(audit,"_check_one",side_effect=AssertionError("NO_FILES")):
            result=audit.audit_installed_generation_family()
        self.assertEqual(result.status,"ROOT_ONLY")
        self.assertFalse(result.reserve_permitted)
        self.assertFalse(result.reader_opening_permitted)

    def test_no_authority_even_when_all_exact_files_are_present(self):
        with patch.object(audit.os,"geteuid",return_value=0), \
             patch.object(audit.os,"getegid",return_value=0), \
             patch.object(audit,"_check_one",return_value="MATCHED") as check:
            result=audit.audit_installed_generation_family()
        self.assertEqual(result.status,"CORE_SOURCE_FAMILY_MATCHED_NOT_AUTHORITY")
        self.assertEqual(len(result.matched),10)
        self.assertEqual(check.call_count,10)
        for field in ("full_issuer_custody_verified",
                      "all_generation_dependencies_verified",
                      "real_owner_authorized","reserve_permitted",
                      "reader_opening_permitted","reader_e2e_verified",
                      "job_checkpoint_changed"):
            self.assertFalse(getattr(result,field))

    def test_unknown_missing_and_changed_keys_are_kept_distinct(self):
        mapping={"context":"MISSING","boot":"MISMATCHED",
                 "primary":"MATCHED"}
        with patch.object(audit.os,"geteuid",return_value=0), \
             patch.object(audit.os,"getegid",return_value=0), \
             patch.object(audit,"_check_one",
                          side_effect=lambda item:mapping.get(item.key,"MATCHED")):
            result=audit.audit_installed_generation_family()
        self.assertEqual(result.status,"CORE_SOURCE_FAMILY_INCOMPLETE")
        self.assertEqual(result.missing,("context",))
        self.assertEqual(result.mismatched,("boot",))
        self.assertIn("primary",result.matched)
        self.assertFalse(result.reserve_permitted)


@unittest.skipUnless(os.geteuid()==0 and os.getegid()==0,
                     "root-only filesystem fixture, disposable")
class RootFileProtectionTests(unittest.TestCase):
    def setUp(self):
        temp=tempfile.TemporaryDirectory(prefix="gpt02-source-audit-")
        self.addCleanup(temp.cleanup)
        self.root=Path(temp.name)

    def item(self, name="script", mode=0o700, content=b"safe-synthetic-script"):
        path=self.root/name
        path.write_bytes(content)
        path.chmod(mode)
        return audit.Component("test",path,sha256(content).hexdigest(),mode)

    def test_root_regular_file_exact_sha_and_mode(self):
        for mode in (0o600,0o644,0o700):
            with self.subTest(mode=mode):
                item=self.item(name=f"src-{mode}",mode=mode)
                self.assertEqual(audit._check_one(item),"MATCHED")

    def test_mutated_sha_or_mode_is_denied(self):
        item=self.item()
        self.assertEqual(audit._check_one(item),"MATCHED")
        item.location.write_bytes(b"tampered")
        self.assertEqual(audit._check_one(item),"MISMATCHED")
        item.location.write_bytes(b"safe-synthetic-script")
        item.location.chmod(0o755)
        self.assertEqual(audit._check_one(item),"MISMATCHED")

    def test_symlink_and_hardlink_fail_closed(self):
        item=self.item()
        linked=self.root/"linked"
        linked.symlink_to(item.location)
        self.assertEqual(audit._check_one(
            audit.Component("test",linked,item.digest,item.mode)),"MISMATCHED")
        extra=self.root/"extra"
        os.link(item.location,extra)
        self.assertEqual(audit._check_one(item),"MISMATCHED")

    def test_fifo_and_missing_path_do_not_block(self):
        missing=audit.Component("missing",self.root/"absent","a"*64,0o700)
        self.assertEqual(audit._check_one(missing),"MISSING")
        fifo=self.root/"fifo"
        os.mkfifo(fifo)
        self.assertEqual(audit._check_one(
            audit.Component("fifo",fifo,"a"*64,0o700)),"MISMATCHED")

    def test_directory_rejected_without_read_or_action(self):
        d=self.root/"directory"
        d.mkdir()
        self.assertEqual(audit._check_one(
            audit.Component("directory",d,"a"*64,0o700)),"MISMATCHED")


if __name__ == "__main__":
    unittest.main()
