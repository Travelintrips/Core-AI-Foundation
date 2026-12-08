"""Synthetic only; keys never touch DEV/PROD runtime."""
import base64
import json
import unittest
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat
from issue1947_dev_release_authorization import (
    verify_release_grant, ReleaseGrantDenied, KIND, REPOSITORY)

SHA = "d1c294bc29984f4fdfb99ea45240514e5bd785e6"
BASE = "387c802f8b2d6e92d6653b88ccb72496fec16510"
RECEIPT = "a" * 64
NOW = 1796778000


class ReleaseAuthorizationTests(unittest.TestCase):
    def setUp(self):
        self.key = Ed25519PrivateKey.generate()
        self.public = self.key.public_key().public_bytes(
            Encoding.Raw, PublicFormat.Raw)
        self.doc = dict(
            kind=KIND, environment="development", repository=REPOSITORY,
            source_sha=SHA, baseline_sha=BASE,
            owner_intent_receipt_sha256=RECEIPT,
            authorization="DEV_SOURCE_RELEASE_ONLY",
            issuer="infrastructure_release_custodian",
            reviewer="separate_independent_reviewer",
            issued_at=NOW-20, expires_at=NOW+240)

    def check(self, override=None, key=None, signature_key=None):
        doc = self.doc | (override or {})
        payload = json.dumps(doc, separators=(",", ":"), sort_keys=True,
                             ensure_ascii=True).encode()
        sig = (signature_key or self.key).sign(payload)
        return verify_release_grant(
            payload_bytes=payload,
            signature_b64url=base64.urlsafe_b64encode(sig).rstrip(b"=").decode(),
            pinned_public_key=self.public if key is None else key,
            target_source_sha=SHA, current_baseline_sha=BASE,
            owner_intent_receipt_sha256=RECEIPT, now=NOW)

    def test_signed_dev_source_grant_does_not_authorize_worker_or_prod(self):
        result = self.check()
        self.assertTrue(result["verified"])
        self.assertFalse(result["worker_authorized"])
        self.assertFalse(result["prod_authorized"])

    def test_wrong_source_sha_fails_closed(self):
        with self.assertRaises(ReleaseGrantDenied):
            self.check({"source_sha":"b"*40})

    def test_mismatched_owner_receipt_fails_closed(self):
        with self.assertRaises(ReleaseGrantDenied):
            self.check({"owner_intent_receipt_sha256":"b"*64})

    def test_expired_fails_closed(self):
        with self.assertRaises(ReleaseGrantDenied):
            self.check({"issued_at":NOW-1000, "expires_at":NOW-1})

    def test_prod_or_worker_scope_fails_closed(self):
        for changed in ({"environment":"production"},
                        {"authorization":"WORKER_AND_PROD"}):
            with self.subTest(changed=changed), self.assertRaises(ReleaseGrantDenied):
                self.check(changed)

    def test_same_issuer_and_reviewer_fails_closed(self):
        with self.assertRaises(ReleaseGrantDenied):
            self.check({"reviewer":"infrastructure_release_custodian"})

    def test_wrong_key_fails_closed(self):
        other=Ed25519PrivateKey.generate().public_key().public_bytes(
            Encoding.Raw, PublicFormat.Raw)
        with self.assertRaises(ReleaseGrantDenied):
            self.check(key=other)

    def test_signature_not_canonical_or_missing_denied(self):
        payload=json.dumps(self.doc).encode()
        sig=self.key.sign(payload)
        with self.assertRaises(ReleaseGrantDenied):
            verify_release_grant(
                payload_bytes=payload,
                signature_b64url=base64.urlsafe_b64encode(sig).rstrip(b"=").decode(),
                pinned_public_key=self.public, target_source_sha=SHA,
                current_baseline_sha=BASE,
                owner_intent_receipt_sha256=RECEIPT, now=NOW)
        with self.assertRaises(ReleaseGrantDenied):
            self.check({"reviewer":""})

    def test_unknown_fields_rejected(self):
        with self.assertRaises(ReleaseGrantDenied):
            self.check({"allow_prod":True})


if __name__ == "__main__":
    unittest.main()
