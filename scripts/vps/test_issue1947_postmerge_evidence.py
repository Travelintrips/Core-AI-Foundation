"""Ephemeral fixtures only. Test signer encodes its own independent packet."""
import base64
import hashlib
import json
import unittest
from dataclasses import asdict, replace
from unittest.mock import patch

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat

from issue1947_dev_release_authorization import KIND, REPOSITORY, ReleaseGrantDenied
from issue1947_postmerge_evidence import MergeContext, Reviewer, compare_postmerge_evidence


def encode(data):
    return json.dumps(data, sort_keys=True, separators=(",", ":")).encode()


def sign(key, data):
    return base64.urlsafe_b64encode(key.sign(data)).decode().rstrip("=")


def public(key):
    return key.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw)


class PostmergeTests(unittest.TestCase):
    def setUp(self):
        self.issuer = Ed25519PrivateKey.generate()
        self.reviewer = Ed25519PrivateKey.generate()
        self.context = MergeContext(*(s * 40 for s in "12345"),
                                    *(s * 64 for s in "6789"))
        self.doc = dict(kind=KIND, environment="development", repository=REPOSITORY,
                        source_sha=self.context.source_sha, baseline_sha=self.context.baseline_sha,
                        owner_intent_receipt_sha256=self.context.owner_intent_receipt_sha256,
                        authorization="DEV_SOURCE_RELEASE_ONLY", issuer="issuer",
                        reviewer="reviewer", issued_at=1000, expires_at=1300)
        self.pin = Reviewer("reviewer", public(self.reviewer), revoked=False)
        clock = patch("issue1947_dev_release_authorization.time.time", return_value=1100)
        self.clock = clock.start()
        self.addCleanup(clock.stop)

    def args(self, **changes):
        raw = encode(self.doc | changes)
        packet = dict(kind="CST_DEV_ISSUE1947_POSTMERGE_REVIEW_V1",
                      repository=REPOSITORY, environment="development",
                      grant_sha256=hashlib.sha256(raw).hexdigest(), **asdict(self.context))
        return dict(expected=self.context, grant_bytes=raw, grant_signature=sign(self.issuer, raw),
                    issuer_key=public(self.issuer), issuer_principal="issuer",
                    reviewer=self.pin, review_signature=sign(self.reviewer, encode(packet)))

    def denied(self, args):
        with self.assertRaises(ReleaseGrantDenied):
            compare_postmerge_evidence(**args)

    def test_match_reports_no_permissions_or_live_receipts(self):
        result = compare_postmerge_evidence(**self.args())
        self.assertTrue(result["signatures_match"])
        for key in ("release_authorized", "worker_authorized", "prod_authorized",
                    "owner_otp_verified", "stage2_approval_verified", "receipt_consumed"):
            self.assertIs(result[key], False)

    def test_each_context_field_is_bound(self):
        args = self.args()
        for field, value in asdict(self.context).items():
            with self.subTest(field=field):
                self.denied(args | {"expected": replace(self.context, **{field:"a"*len(value)})})

    def test_no_fallback_to_missing_or_revoked_reviewer(self):
        for pin in (None, Reviewer("reviewer", self.pin.public_key),
                    replace(self.pin, revoked=0), replace(self.pin, principal="other"),
                    replace(self.pin, public_key=public(self.issuer))):
            self.denied(self.args() | {"reviewer": pin})

    def test_different_issuer_denied_even_when_grant_is_signed(self):
        self.denied(self.args(issuer="other"))

    def test_same_principal_different_case_denied(self):
        self.denied(self.args(reviewer="ISSUER") |
                    {"reviewer":replace(self.pin, principal="ISSUER")})

    def test_no_reuse_for_reissued_grant(self):
        self.denied(self.args(expires_at=1299) | {"review_signature":self.args()["review_signature"]})

    def test_wrong_key_or_wrong_signature(self):
        for field in ("grant_signature", "review_signature"):
            for sig in (None, "", sign(self.reviewer, b"other-purpose")):
                self.denied(self.args() | {field:sig})
        self.denied(self.args() | {"issuer_key":public(Ed25519PrivateKey.generate())})

    def test_other_environment_and_scope(self):
        self.denied(self.args(environment="production"))
        self.denied(self.args(authorization="WORKER"))
        self.denied(self.args(repository="other/repository"))

    def test_time_bounds(self):
        self.denied(self.args(issued_at=1101))
        self.denied(self.args(expires_at=1901))
        self.clock.return_value = 1300
        self.denied(self.args())

    def test_receipts_must_be_separate_and_present(self):
        for value in (None, "", "0"*64, self.context.owner_intent_receipt_sha256):
            self.denied(self.args() | {"expected":replace(self.context, stage2_receipt_sha256=value)})

    def test_v1_grant_alone_cannot_pass(self):
        self.denied(self.args() | {"review_signature":self.args()["grant_signature"]})

    def test_signed_duplicate_receipt_is_rejected(self):
        self.context = replace(self.context,
                               stage2_receipt_sha256=self.context.owner_intent_receipt_sha256)
        self.denied(self.args())

    def test_signed_head_substitution_for_merge_is_rejected(self):
        self.context = replace(self.context, pr_head_sha=self.context.source_sha)
        self.denied(self.args())

    def test_first_parent_can_be_deployed_baseline(self):
        self.context = replace(self.context, merge_base_parent=self.context.baseline_sha)
        self.assertTrue(compare_postmerge_evidence(**self.args())["signatures_match"])

    def test_noncanonical_signature_encodings_are_denied(self):
        for field in ("grant_signature", "review_signature"):
            args = self.args()
            sig = args[field]
            alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"
            alias = sig[:-1] + alphabet[alphabet.index(sig[-1]) + 1]
            self.assertEqual(base64.urlsafe_b64decode(sig+"=="),
                             base64.urlsafe_b64decode(alias+"=="))
            self.denied(args | {field:alias})
