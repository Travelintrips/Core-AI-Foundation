"""Isolated release gate integration; no network, keys or real receipts."""
import base64
import contextlib
import io
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import sys
import unittest
from unittest.mock import patch

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat
from dev_source_only_release_gate import main
from issue1947_dev_release_authorization import KIND, REPOSITORY

BASE = "1"*40
HEAD = "2"*40
RECEIPT = "a"*64


class IntegratedHoldTests(unittest.TestCase):
    def setUp(self):
        self.temp = TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        compare = {
            "base_commit":{"sha":BASE}, "merge_base_commit":{"sha":BASE},
            "commits":[{"sha":HEAD}], "status":"ahead", "ahead_by":1,
            "behind_by":0, "total_commits":1,
            "files":[{"filename":"artifacts/api-server/src/engineering-owner-otp-runtime.ts",
                      "status":"modified"}]}
        self.compare_file = self.root/"compare.json"
        self.compare_file.write_text(json.dumps(compare))
        self.key = Ed25519PrivateKey.generate()
        self.pubfile = self.root/"public.bin"
        self.pubfile.write_bytes(self.key.public_key().public_bytes(
            Encoding.Raw, PublicFormat.Raw))
        self.grantfile = self.root/"grant.json"
        self.sigfile = self.root/"grant.sig"

    def run_gate(self, grant_args=()):
        args = ["gate", "--baseline-sha", BASE, "--target-sha", HEAD,
                "--compare-json-file", str(self.compare_file), *grant_args]
        output = io.StringIO()
        with patch.object(sys,"argv",args), contextlib.redirect_stdout(output):
            with self.assertRaises(SystemExit) as result:
                main()
        self.assertEqual(result.exception.code,2)
        return json.loads(output.getvalue())

    def grant(self, **changes):
        import time
        current=int(time.time())
        doc=dict(kind=KIND,environment="development",repository=REPOSITORY,
                 source_sha=HEAD,baseline_sha=BASE,
                 owner_intent_receipt_sha256=RECEIPT,
                 authorization="DEV_SOURCE_RELEASE_ONLY",
                 issuer="independent_custodian",reviewer="review_principal",
                 issued_at=current-5,expires_at=current+180)
        doc.update(changes)
        blob=json.dumps(doc,sort_keys=True,separators=(",",":")).encode()
        self.grantfile.write_bytes(blob)
        self.sigfile.write_text(base64.urlsafe_b64encode(
            self.key.sign(blob)).decode().rstrip("="))
        return ["--release-grant-file",str(self.grantfile),
                "--release-signature-file",str(self.sigfile),
                "--release-public-key-file",str(self.pubfile),
                "--owner-receipt-sha256",RECEIPT]

    def test_signed_source_grant_never_releases_held_otp(self):
        result=self.run_gate(self.grant())
        self.assertEqual(result["decision"],"BLOCK_UNVERIFIED")
        self.assertEqual(result["release_grant_evidence"],"SIGNATURE_VALID_SOURCE_ONLY")
        self.assertFalse(result["worker_dispatch_permitted"])
        self.assertFalse(result["prod_permitted"])

    def test_wrong_sha_grant_does_not_release(self):
        result=self.run_gate(self.grant(source_sha="b"*40))
        self.assertEqual(result["decision"],"BLOCK_UNVERIFIED")
        self.assertEqual(result["release_grant_evidence"],"NO_GO")

    def test_partial_grant_does_not_release(self):
        result=self.run_gate(["--release-grant-file",str(self.grantfile)])
        self.assertEqual(result["decision"],"BLOCK_UNVERIFIED")
        self.assertEqual(result["release_grant_evidence"],"NO_GO")

    def test_no_grant_remains_original_hold(self):
        result=self.run_gate()
        self.assertEqual(result["decision"],"BLOCK_UNVERIFIED")
        self.assertEqual(result["reason"],"ISSUE1947_OWNER_OTP_RELEASE_AUTH_UNVERIFIED")
        self.assertNotIn("release_grant_evidence",result)


if __name__ == "__main__":
    unittest.main()
