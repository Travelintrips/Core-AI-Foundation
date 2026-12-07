"""Offline synthetic tests for Stage2 P1 reviewer custody handoff, no live keys."""
from __future__ import annotations
from datetime import datetime, timedelta, timezone
import hashlib
import io
import stat
from types import SimpleNamespace
import importlib.util
import json
from pathlib import Path
import subprocess
import sys
import unittest
from unittest import mock

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

HERE = Path(__file__).resolve().parent
SOURCE = HERE / "stage2_reviewer_custody.py"
SPEC = importlib.util.spec_from_file_location("stage2_reviewer_custody", SOURCE)
assert SPEC and SPEC.loader
signer = importlib.util.module_from_spec(SPEC)
sys.modules[SPEC.name] = signer
SPEC.loader.exec_module(signer)

NOW = datetime(2026, 12, 6, 12, 0, 0, tzinfo=timezone.utc)
RUN = "reviewer-run-20261206"


def exact_report() -> bytes:
    return ("\n".join([
        "REVIEWER_VERDICT=APPROVED",
        "REVIEWER_RUN_ID=" + RUN,
        "SOURCE_SHA=" + signer.SOURCE_SHA,
        "DESIGN_SHA256=" + signer.DESIGN_SHA256,
        "REVIEW_PURPOSE=" + signer.PURPOSE,
        "REVIEWER_PRINCIPAL=" + signer.REVIEWER_PRINCIPAL,
        "REVIEW_SAFETY=NO_GO_LIVE_UNTIL_OWNER_DESIGN_OTP",
    ]) + "\n").encode("utf-8")


def candidate() -> tuple[dict[str, object], dict[str, object], bytes]:
    key = Ed25519PrivateKey.generate()  # EPHEMERAL TEST ONLY, never saved
    report = exact_report()
    packet = signer.sign_review_report(key, report, RUN, NOW)
    a = packet["attestation"]
    trust = {
        "spkiSha256": a["pinnedPublicKeySha256"],
        "principal": signer.REVIEWER_PRINCIPAL,
        "revoked": False,
    }
    return packet, trust, report


class SignerContractTests(unittest.TestCase):
    def test_verified_synthetic_signature_is_math_not_owner_approval(self):
        packet, trust, report = candidate()
        self.assertTrue(signer.verify_review_candidate(packet, report, trust, NOW))
        self.assertFalse(packet["authority"]["independentReviewerIdentityVerified"])
        self.assertFalse(packet["authority"]["ownerDesignApprovalRecorded"])
        self.assertFalse(packet["authority"]["implementationAuthorized"])
        self.assertFalse(packet["authority"]["liveDeploymentPermitted"])

    def test_claim_without_separate_owner_trust_is_never_accepted(self):
        packet, trust, report = candidate()
        self.assertFalse(signer.verify_review_candidate(packet, report, None, NOW))
        self.assertFalse(signer.verify_review_candidate(packet, report, packet["attestation"], NOW))
        self.assertFalse(signer.verify_review_candidate(packet, report, {
            "spkiSha256": trust["spkiSha256"],
            "principal": signer.REVIEWER_PRINCIPAL,
            "revoked": True,
        }, NOW))

    def test_report_modification_denied_even_with_valid_signature(self):
        packet, trust, report = candidate()
        changed = report.replace(b"REVIEW_SAFETY=", b"REVIEW_OVERRIDE=")
        self.assertFalse(signer.verify_review_candidate(packet, changed, trust, NOW))

    def test_scope_tampering_denied(self):
        packet, trust, report = candidate()
        for field, other in (
            ("sourceSha", "f" * 40),
            ("manifestSha256", "f" * 64),
            ("environment", "production"),
            ("project", "not-cst-dev"),
            ("reviewId", "issue1947-other"),
            ("reviewerVerdict", "REVISE"),
        ):
            with self.subTest(field=field):
                clone = json.loads(json.dumps(packet))
                clone["evidence"][field] = other
                self.assertFalse(signer.verify_review_candidate(clone, report, trust, NOW))

    def test_identity_binding_denies_wrong_principal_and_different_key(self):
        packet, trust, report = candidate()
        self.assertFalse(signer.verify_review_candidate(
            packet, report, {**trust, "principal": "other-reviewer"}, NOW,
        ))
        other = Ed25519PrivateKey.generate()
        _, fp = signer._spki(other)
        self.assertFalse(signer.verify_review_candidate(
            packet, report, {**trust, "spkiSha256": fp}, NOW,
        ))
        x = json.loads(json.dumps(packet))
        x["attestation"]["reviewerPrincipal"] = "other-reviewer"
        self.assertFalse(signer.verify_review_candidate(x, report, trust, NOW))

    def test_expiry_replay_and_future_clock_denied(self):
        packet, trust, report = candidate()
        self.assertFalse(signer.verify_review_candidate(
            packet, report, trust, NOW + timedelta(hours=25),
        ))
        self.assertFalse(signer.verify_review_candidate(
            packet, report, trust, NOW - timedelta(minutes=10),
        ))
        x = json.loads(json.dumps(packet))
        x["attestation"]["expiresAtUtc"] = "2026-12-07T12:00:01.000Z"
        self.assertFalse(signer.verify_review_candidate(x, report, trust, NOW))

    def test_only_canonical_report_approval_accepted_to_sign(self):
        key = Ed25519PrivateKey.generate()
        with self.assertRaises(signer.Refuse):
            signer.sign_review_report(key, b"REVIEWER_VERDICT=PASS_ADVISORY_SOURCE_ONLY\n", RUN, NOW)
        with self.assertRaises(signer.Refuse):
            signer.sign_review_report(key, exact_report().replace(
                b"REVIEWER_VERDICT=APPROVED", b"REVIEWER_VERDICT=REVISE",
            ), RUN, NOW)
        with self.assertRaises(signer.Refuse):
            signer.sign_review_report(key, exact_report().replace(
                signer.PURPOSE.encode(), b"HUB_REVIEWER_FINAL_ACK",
            ), RUN, NOW)
        with self.assertRaises(signer.Refuse):
            signer.sign_review_report(key, exact_report(), "bad", NOW)

    def test_report_rejects_duplicate_or_conflicting_fields(self):
        key = Ed25519PrivateKey.generate()
        bad_extra_lines = (
            "REVIEWER_VERDICT=REJECTED",
            "REVIEWER_VERDICT=BLOCKED",
            "REVIEWER_VERDICT=APPROVED",
            "SOURCE_SHA=" + "f" * 40,
            "SOURCE_SHA=" + signer.SOURCE_SHA,
            "REVIEWER_RUN_ID=other-run-id-1234",
        )
        for extra in bad_extra_lines:
            with self.subTest(extra=extra):
                with self.assertRaises(signer.Refuse):
                    signer.sign_review_report(
                        key, exact_report() + (extra + "\n").encode(), RUN, NOW,
                    )

    def test_packet_rejects_unsigned_authority_and_schema_changes(self):
        packet, trust, report = candidate()
        for flag in (
            "independentReviewerIdentityVerified",
            "ownerDesignApprovalRecorded",
            "implementationAuthorized",
            "liveDeploymentPermitted",
        ):
            with self.subTest(flag=flag):
                changed = json.loads(json.dumps(packet))
                changed["authority"][flag] = True
                self.assertFalse(
                    signer.verify_review_candidate(changed, report, trust, NOW)
                )
        for section, key, value in (
            ("authority", "sourceApproved", True),
            ("evidence", "reviewerOwnerApproved", True),
            ("attestation", "deploymentPermitted", True),
        ):
            with self.subTest(section=section, key=key):
                changed = json.loads(json.dumps(packet))
                changed[section][key] = value
                self.assertFalse(
                    signer.verify_review_candidate(changed, report, trust, NOW)
                )
        changed = json.loads(json.dumps(packet))
        del changed["authority"]["ownerDesignApprovalRecorded"]
        self.assertFalse(signer.verify_review_candidate(changed, report, trust, NOW))
        self.assertFalse(signer.verify_review_candidate([], report, trust, NOW))

    def test_canonical_typescript_v2_json_array_matches_python_bytes(self):
        e = {**signer.EVIDENCE_TEMPLATE,
             "reviewerReportSha256": "a" * 64,
             "reviewerRunId": RUN,
             "reviewerVerdict": "APPROVED"}
        claim = {
            "reviewerPrincipal": signer.REVIEWER_PRINCIPAL,
            "reviewedAtUtc": "2026-12-06T12:00:00.000Z",
            "expiresAtUtc": "2026-12-07T12:00:00.000Z",
        }
        expected = json.dumps([
            "CST_DEV_STAGE2_P1_INDEPENDENT_TECH_REVIEW_V2",
            signer.PURPOSE, signer.REVIEW_ID, signer.PROJECT, "development",
            signer.SOURCE_SHA, signer.DESIGN_SHA256,
            "a" * 64, RUN, "APPROVED",
            signer.REVIEWER_PRINCIPAL,
            "2026-12-06T12:00:00.000Z", "2026-12-07T12:00:00.000Z",
        ], separators=(",", ":")).encode()
        self.assertEqual(signer._signing_bytes(e, claim), expected)

    def test_canonical_signature_detects_algorithm_and_payload_mismatch(self):
        packet, trust, report = candidate()
        x = json.loads(json.dumps(packet))
        x["attestation"]["signatureBase64url"] = "_invalid"
        self.assertFalse(signer.verify_review_candidate(x, report, trust, NOW))
        x = json.loads(json.dumps(packet))
        x["attestation"]["signatureBase64url"] += "="
        self.assertFalse(signer.verify_review_candidate(x, report, trust, NOW))

    def test_private_key_ops_cannot_run_under_engineer_identity(self):
        with mock.patch.object(signer.os, "name", "nt"):
            with self.assertRaisesRegex(signer.Refuse, "SEPARATE_LINUX"):
                signer._reviewer_uid()
            with self.assertRaisesRegex(signer.Refuse, "SEPARATE_LINUX"):
                signer._custody_dir()

    def test_private_key_directory_is_separate_from_existing_onejob(self):
        self.assertNotIn("cst-onejob", str(signer.PRIVATE_KEY_FILE))
        self.assertNotIn("gpt02", str(signer.PRIVATE_KEY_FILE))
        self.assertEqual(signer.REVIEWER_OS_USER, "cst-stage2-reviewer")
        self.assertEqual(signer.REVIEWER_PRINCIPAL, signer.REVIEWER_OS_USER)
        self.assertNotEqual(signer.PURPOSE, "HUB_REVIEWER_FINAL_ACK")

    def test_root_owned_trust_file_not_derived_from_signer_request(self):
        self.assertNotEqual(signer.OWNER_TRUST_FILE.parent, signer.DATA_DIR)
        self.assertNotIn("attestation", str(signer.OWNER_TRUST_FILE))
        self.assertNotIn("publicKey", str(signer.OWNER_TRUST_FILE))

    def test_untrusted_invalid_utc_timestamps_fail_closed(self):
        key = Ed25519PrivateKey.generate()
        report = exact_report()
        at = NOW
        packet = signer.sign_review_report(key, report, RUN, at)
        trust = {
            "spkiSha256": packet["attestation"]["pinnedPublicKeySha256"],
            "principal": signer.REVIEWER_PRINCIPAL, "revoked": False,
        }
        for bad in ("2026-12-06T12:00:00Z", "2026-13-06T12:00:00.000Z",
                    "2026-12-06T12:00:00.000+00:00", "garbage"):
            with self.subTest(bad=bad):
                x = json.loads(json.dumps(packet))
                x["attestation"]["reviewedAtUtc"] = bad
                self.assertFalse(signer.verify_review_candidate(x, report, trust, NOW))

    def test_signer_rejects_report_file_supplied_from_executor_workspace(self):
        # Even if a cryptographically valid review exists, only the
        # independent reviewer-owned fixed-path report is signable.
        with mock.patch.object(signer, "_custody_dir", return_value=1001):
            with self.assertRaisesRegex(
                signer.Refuse, "REVIEW_REPORT_OUTSIDE_REVIEWER_CUSTODY"
            ):
                signer._read_reviewer_owned_report(
                    "/tmp/engineer-authored-approval.md", RUN,
                )

    def test_root_trust_metadata_denies_untrusted_parent_and_file(self):
        good_dir = SimpleNamespace(
            st_mode=stat.S_IFDIR | 0o755, st_uid=0, st_nlink=2, st_size=4096,
        )
        good_file = SimpleNamespace(
            st_mode=stat.S_IFREG | 0o644, st_uid=0, st_nlink=1, st_size=128,
        )
        signer._check_owner_trust_fd(good_dir, directory=True)
        signer._check_owner_trust_fd(good_file, directory=False)
        bad_directories = [
            SimpleNamespace(st_mode=stat.S_IFDIR | 0o775, st_uid=0,
                            st_nlink=2, st_size=4096),
            SimpleNamespace(st_mode=stat.S_IFDIR | 0o777, st_uid=0,
                            st_nlink=2, st_size=4096),
            SimpleNamespace(st_mode=stat.S_IFDIR | 0o755, st_uid=1000,
                            st_nlink=2, st_size=4096),
            SimpleNamespace(st_mode=stat.S_IFLNK | 0o755, st_uid=0,
                            st_nlink=1, st_size=128),
        ]
        for item in bad_directories:
            with self.subTest(mode=item.st_mode, owner=item.st_uid):
                with self.assertRaises(signer.Refuse):
                    signer._check_owner_trust_fd(item, directory=True)
        bad_files = [
            SimpleNamespace(st_mode=stat.S_IFREG | 0o666, st_uid=0,
                            st_nlink=1, st_size=128),
            SimpleNamespace(st_mode=stat.S_IFREG | 0o644, st_uid=1000,
                            st_nlink=1, st_size=128),
            SimpleNamespace(st_mode=stat.S_IFREG | 0o644, st_uid=0,
                            st_nlink=2, st_size=128),
            SimpleNamespace(st_mode=stat.S_IFREG | 0o644, st_uid=0,
                            st_nlink=1, st_size=4097),
            SimpleNamespace(st_mode=stat.S_IFLNK | 0o644, st_uid=0,
                            st_nlink=1, st_size=128),
        ]
        for item in bad_files:
            with self.subTest(mode=item.st_mode, owner=item.st_uid,
                              links=item.st_nlink, size=item.st_size):
                with self.assertRaises(signer.Refuse):
                    signer._check_owner_trust_fd(item, directory=False)

    def test_owner_trust_fd_walk_uses_no_follow_and_same_verified_inode(self):
        trust = {"spkiSha256": "a" * 64, "principal": signer.REVIEWER_PRINCIPAL,
                 "revoked": True}
        payload = json.dumps(trust).encode("utf-8")
        stat_dir = SimpleNamespace(
            st_mode=stat.S_IFDIR | 0o755, st_uid=0, st_nlink=2, st_size=4096,
        )
        stat_file = SimpleNamespace(
            st_mode=stat.S_IFREG | 0o644, st_uid=0, st_nlink=1,
            st_size=len(payload),
        )
        fstats = {11: stat_dir, 12: stat_dir, 13: stat_dir, 14: stat_file}
        calls = []
        closed = []
        def open_fake(name, flags, **kwargs):
            fd = 11 + len(calls)
            calls.append((name, flags, kwargs, fd))
            return fd
        with (
            mock.patch.object(signer.os, "name", "posix"),
            mock.patch.object(signer.os, "O_NOFOLLOW", 0x20000, create=True),
            mock.patch.object(signer.os, "O_DIRECTORY", 0x10000, create=True),
            mock.patch.object(signer.os, "open", side_effect=open_fake),
            mock.patch.object(signer.os, "fstat", side_effect=lambda fd: fstats[fd]),
            mock.patch.object(signer.os, "fdopen",
                              side_effect=lambda *_a, **_kw: io.BytesIO(payload)),
            mock.patch.object(signer.os, "close",
                              side_effect=lambda fd: closed.append(fd)),
            mock.patch.object(signer.OWNER_TRUST_FILE.__class__, "read_text",
                              side_effect=AssertionError("PATH_REOPEN_FORBIDDEN")),
        ):
            actual = signer._load_separate_owner_trust()
        self.assertEqual(actual, trust)
        self.assertEqual([c[0] for c in calls],
                         ["/", "etc", "cst-stage2-reviewer-1947",
                          "trusted-reviewer.json"])
        self.assertEqual([c[2].get("dir_fd") for c in calls],
                         [None, 11, 12, 13])
        self.assertTrue(all(flags & 0x20000 for _n, flags, _kw, _fd in calls))
        self.assertEqual(closed, [14, 13, 12, 11])

    def test_owner_trust_parent_symlink_or_writable_prevents_file_open(self):
        status = SimpleNamespace(st_mode=stat.S_IFDIR | 0o755,
                                 st_uid=0, st_nlink=2, st_size=4096)
        for bad in (
            SimpleNamespace(st_mode=stat.S_IFLNK | 0o777,
                            st_uid=0, st_nlink=1, st_size=128),
            SimpleNamespace(st_mode=stat.S_IFDIR | 0o777,
                            st_uid=0, st_nlink=2, st_size=4096),
        ):
            with self.subTest(bad=bad.st_mode):
                opened = []
                def fake_open(name, *_a, **_kw):
                    fd = 11 + len(opened)
                    opened.append(name)
                    return fd
                def fake_fstat(fd):
                    return status if fd == 11 else bad
                with (
                    mock.patch.object(signer.os, "name", "posix"),
                    mock.patch.object(signer.os, "O_NOFOLLOW", 0x20000,
                                      create=True),
                    mock.patch.object(signer.os, "O_DIRECTORY", 0x10000,
                                      create=True),
                    mock.patch.object(signer.os, "open", side_effect=fake_open),
                    mock.patch.object(signer.os, "fstat",
                                      side_effect=fake_fstat),
                    mock.patch.object(signer.os, "close"),
                ):
                    with self.assertRaises(signer.Refuse):
                        signer._load_separate_owner_trust()
                self.assertEqual(opened, ["/", "etc"])

    def test_cli_without_real_key_custody_fails_closed(self):
        # On Windows the executable cannot sign or create a real reviewer key.
        if sys.platform != "win32":
            self.skipTest("Windows DELL test; Linux must use restricted OS reviewer UID")
        cmd = subprocess.run(
            [sys.executable, str(SOURCE), "sign", "--report", "not-a-file", "--run-id", RUN],
            capture_output=True, text=True, timeout=10,
        )
        self.assertEqual(cmd.returncode, 3)
        self.assertIn("NO_GO_REVIEWER_SIGNER_MUST_RUN_UNDER_SEPARATE_LINUX_OS_IDENTITY",
                      cmd.stderr)
        self.assertNotIn("PRIVATE KEY", cmd.stdout)


if __name__ == "__main__":
    unittest.main()
