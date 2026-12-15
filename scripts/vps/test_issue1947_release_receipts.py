"""Temporary Git history, bundle, signing keys and in-memory channel responses only."""
import hashlib
import unittest
from dataclasses import asdict, replace
from unittest.mock import patch

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

from issue1947_dev_release_authorization import KIND, REPOSITORY, ReleaseGrantDenied
from issue1947_postmerge_evidence import Reviewer
from issue1947_release_receipts import ReceiptTrust, SignedReadback, verify_release_receipts
from issue1947_release_snapshot import read_release_snapshot
from test_issue1947_postmerge_evidence import encode, public, sign
from test_issue1947_release_snapshot import SnapshotFixture

OWNER = "CST_DEV_ISSUE1947_OWNER_RELEASE_INTENT_V1"
STAGE = "CST_DEV_ISSUE1947_STAGE2_RELEASE_REVIEW_V1"


def digest(data):
    return hashlib.sha256(data).hexdigest()


class ReceiptFixture(SnapshotFixture):
    def setUp(self):
        super().setUp()
        self.bundle.write_bytes(b"synthetic package")
        self.source = self.pins | dict(bundle_path=self.bundle)
        self.release = asdict(read_release_snapshot(**self.source))
        self.keys = {name: Ed25519PrivateKey.generate()
                     for name in ("issuer", "reviewer", "owner-channel", "stage-channel")}
        self.trust = ReceiptTrust(
            *(Reviewer(name, public(key), revoked=False) for name, key in self.keys.items()),
            owner_id=7, stage2_report_sha256=digest(b"synthetic report"))
        self.calls = []
        clock = patch("time.time", return_value=1100)
        self.clock = clock.start()
        self.addCleanup(clock.stop)

    def packet(self, *, stage=None, owner=None, grant=None, transform=None):
        # Re-sign the entire packet even for invalid claims, so a valid outer
        # signature cannot hide a missing scope, time or identity check.
        common = dict(repository=REPOSITORY, project="xssrfshdrtdfupgqwfdw",
                      environment="development", release=self.release, expires_at=1400)
        stage_doc = dict(common, kind=STAGE, decision="APPROVED_DEV_RELEASE_REVIEW_ONLY",
                         issuer="stage-channel", reviewer_report_sha256=self.trust.stage2_report_sha256,
                         issued_at=930, receipt_id="a"*32)
        stage_raw = encode(stage_doc | (stage or {}))
        owner_doc = dict(common, kind=OWNER, decision="APPROVE_DEV_SOURCE_RELEASE_ONLY",
                         issuer="owner-channel", method="CST_HUB_GOOGLE_SUPERADMIN_EMAIL_OTP",
                         owner_id=7, issued_at=950, receipt_id="b"*32,
                         stage2_receipt_sha256=digest(stage_raw))
        owner_raw = encode(owner_doc | (owner or {}))
        if transform:
            owner_raw = transform(owner_raw)
        self.data = {STAGE: stage_raw, OWNER: owner_raw}
        source = dict(repository=REPOSITORY, environment="development")
        doc = dict(source, kind=KIND, source_sha=self.release["source_sha"],
                   baseline_sha=self.release["baseline_sha"], issuer="issuer", reviewer="reviewer",
                   authorization="DEV_SOURCE_RELEASE_ONLY", issued_at=1000, expires_at=1300,
                   owner_intent_receipt_sha256=digest(owner_raw))
        raw = encode(doc | (grant or {}))
        review = dict(source, kind="CST_DEV_ISSUE1947_POSTMERGE_REVIEW_V1", **self.release,
                      owner_intent_receipt_sha256=digest(owner_raw),
                      stage2_receipt_sha256=digest(stage_raw), grant_sha256=digest(raw))
        return dict(self.source, owner_receipt_sha256=digest(owner_raw),
                    stage2_receipt_sha256=digest(stage_raw), trust=self.trust,
                    grant_bytes=raw, grant_signature=sign(self.keys["issuer"], raw),
                    review_signature=sign(self.keys["reviewer"], encode(review)),
                    read_current=self.read)

    def read(self, kind, sha, nonce, *, state="CURRENT_UNSPENT", channel=None):
        self.calls.append((kind, sha, nonce))
        key = channel or ("owner-channel" if kind == OWNER else "stage-channel")
        message = encode(["CST_DEV_ISSUE1947_RELEASE_READBACK_V1", kind, sha, nonce, state])
        return SignedReadback(self.data[kind], self.keys[key].sign(message))


class ReceiptTests(ReceiptFixture, unittest.TestCase):
    def denied(self, packet):
        with self.assertRaises(ReleaseGrantDenied):
            verify_release_receipts(**packet)

    def test_match_is_comparison_only_and_read_requests_contain_no_claims(self):
        result = verify_release_receipts(**self.packet())
        self.assertEqual(result, dict(
            scope="DEV_RELEASE_RECEIPT_COMPARISON_ONLY", source_sha=self.release["source_sha"],
            owner_readback_matches=True, stage2_readback_matches=True, release_authorized=False,
            receipt_consumed=False, worker_authorized=False, prod_authorized=False,
            deployment_authorized=False))
        self.assertEqual([(k, sha) for k, sha, _ in self.calls],
                         [(k, digest(self.data[k])) for k in (STAGE, OWNER)])
        self.assertNotEqual(self.calls[0][2], self.calls[1][2])
        for _, _, nonce in self.calls:
            self.assertRegex(nonce, "^[a-f0-9]{64}$")

    def test_wrong_bundle_merge_or_receipt_pin_precedes_readback(self):
        packet = self.packet()
        for field in ("owner_receipt_sha256", "stage2_receipt_sha256"):
            self.denied(packet | {field: "d"*64})
        self.denied(packet | dict(source_sha=self.pins["pr_head_sha"]))
        self.bundle.write_bytes(b"replaced")
        self.denied(packet)
        self.bundle.unlink()
        self.denied(packet)
        self.assertFalse(self.calls)

    def test_both_grant_and_review_required_before_readback(self):
        packet = self.packet()
        for field in ("grant_signature", "review_signature"):
            self.denied(packet | {field: sign(self.keys["issuer"], b"wrong")})
        self.denied(self.packet(grant=dict(environment="production")))
        self.denied(self.packet(grant=dict(expires_at=1100)))
        self.assertFalse(self.calls)

    def test_every_release_field_required_on_each_receipt(self):
        for channel in ("stage", "owner"):
            for field, value in self.release.items():
                with self.subTest(channel=channel, field=field):
                    wrong = self.release | {field: "f"*len(value)}
                    self.denied(self.packet(**{channel: dict(release=wrong)}))

    def test_other_purposes_environments_and_approvers(self):
        for channel in ("stage", "owner"):
            for change in (dict(kind="PHASE0_NOLOGIN"), dict(environment="production"),
                           dict(project="other"), dict(repository="other/repo"),
                           dict(decision="APPROVED_DESIGN_ONLY"), dict(issuer="other"),
                           dict(receipt_id="0"*32), dict(extra=True)):
                with self.subTest(channel=channel, change=change):
                    self.denied(self.packet(**{channel: change}))
        for change in (dict(owner_id=True), dict(owner_id=7.0), dict(owner_id=8),
                       dict(method="EMAIL"), dict(kind=STAGE), dict(receipt_id="a"*32),
                       dict(stage2_receipt_sha256="a"*64)):
            self.denied(self.packet(owner=change))
        self.denied(self.packet(stage=dict(reviewer_report_sha256="1"*64)))

    def test_current_receipts_must_cover_the_grant_and_follow_review_order(self):
        for channel in ("stage", "owner"):
            for change in (dict(issued_at=True), dict(issued_at=1001), dict(issued_at=499),
                           dict(expires_at=1299), dict(expires_at=1100), dict(expires_at=1400.0)):
                self.denied(self.packet(**{channel: change}))
        self.denied(self.packet(stage=dict(issued_at=951)))

    def test_expiry_during_readback(self):
        def delayed(*args):
            if args[0] == OWNER:
                self.clock.return_value = 1300
            return self.read(*args)

        self.denied(self.packet() | dict(read_current=delayed))
        self.assertEqual(len(self.calls), 2)

    def test_bundle_drift_during_readback(self):
        def changed(*args):
            if args[0] == OWNER:
                self.bundle.write_bytes(b"other package")
            return self.read(*args)

        self.denied(self.packet() | dict(read_current=changed))
        self.assertEqual(len(self.calls), 2)

    def test_missing_revoked_or_reused_trust_pins(self):
        packet = self.packet()
        for role in ("issuer", "reviewer", "stage2_channel", "owner_channel"):
            pin = getattr(self.trust, role)
            for invalid in (None, replace(pin, revoked=True), replace(pin, revoked=0),
                            replace(pin, public_key=bytes(32))):
                self.denied(packet | dict(trust=replace(self.trust, **{role: invalid})))
        for pin in (replace(self.trust.owner_channel, principal="STAGE-CHANNEL"),
                    replace(self.trust.owner_channel, public_key=self.trust.issuer.public_key)):
            self.denied(packet | dict(trust=replace(self.trust, owner_channel=pin)))
        for change in (dict(owner_id=True), dict(owner_id=0), dict(stage2_report_sha256="0"*64),
                       dict(stage2_report_sha256=self.release["bundle_sha256"])):
            self.denied(packet | dict(trust=replace(self.trust, **change)))
        self.assertFalse(self.calls)

    def test_noncanonical_duplicate_or_missing_fields(self):
        for transform in (lambda raw: raw + b" ", lambda _: b"{", lambda _: b"[]",
                          lambda raw: b'{"owner_id":7,' + raw[1:],
                          lambda raw: raw.replace(b'"owner_id":7,', b""),
                          lambda _: b"x"*4097):
            self.denied(self.packet(transform=transform))

    def test_signed_readback_cannot_be_replayed(self):
        packet = self.packet()
        cache = {}

        def cached(kind, sha, nonce):
            if kind not in cache:
                cache[kind] = self.read(kind, sha, nonce)
            return cache[kind]

        verify_release_receipts(**(packet | dict(read_current=cached)))
        self.denied(packet | dict(read_current=cached))

    def test_malformed_wrong_channel_or_noncurrent_signed_readback(self):
        for channel in (STAGE, OWNER):
            for bad in (lambda *a: None, lambda *a: True,
                        lambda *a: self.read(*a, state="REVOKED"),
                        lambda *a: self.read(*a, state="SPENT"),
                        lambda *a: self.read(*a, channel="reviewer"),
                        lambda *a: replace(self.read(*a), payload=b"{}"),
                        lambda *a: replace(self.read(*a), signature=bytes(64))):
                def read(kind, sha, nonce):
                    return (bad if kind == channel else self.read)(kind, sha, nonce)
                self.denied(self.packet() | dict(read_current=read))

    def test_unavailable_stage_stops_before_owner_and_hides_error(self):
        def unavailable(kind, *args):
            self.calls.append(kind)
            raise RuntimeError("private diagnostic")

        with self.assertRaisesRegex(ReleaseGrantDenied, "^ISSUE1947_READBACK_UNAVAILABLE$"):
            verify_release_receipts(**(self.packet() | dict(read_current=unavailable)))
        self.assertEqual(self.calls, [STAGE])
