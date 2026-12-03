"""Synthetic Ed25519 signatures only; no host files, token or provider action."""
import copy
import hashlib
import unittest
from unittest.mock import patch

from test_gpt02_owner_ledger_fresh_readiness_readonly import fixture, signed, json_bytes, NOW
from test_gpt02_1782_reservation_preflight import fixture as intent_fixture
import gpt02_1782_signed_evidence_preflight as preflight

def bundle(source=None):
    f = fixture()
    config = ("\n".join(f"{k}={v}" for k, v in f["env"].items()) + "\n").encode()
    worker = signed(f["worker_key"], f["worker"])
    issuer = signed(f["issuer_key"], f["dba"])
    return f, config, worker, issuer


class SignedPreflightTests(unittest.TestCase):
    def test_signed_worker_and_publisher_ack_before_issuer_exists(self):
        f, cfg, signed_worker, signed_issuer = bundle()
        from gpt02_1782_signed_evidence_preflight import validate_signed_worker_publication
        import json
        import gpt02_1782_signed_evidence_preflight as preflight
        digest = hashlib.sha256(json_bytes(f["worker"])).hexdigest()
        cfg += b"GPT02_DEV_CUSTODY_DBA_REQUIRE_HANDOFF_ACK=true\n"
        mailbox = json_bytes({
            "version":1,"reservation":None,"pending":{
                "ownerId":1,"envelope":json.loads(signed_worker),"digest":digest,
            },"readbackLost":False,"verifiedAt":NOW-1000,
        })
        proof = validate_signed_worker_publication(
            cfg,signed_worker,signed_worker,mailbox,observed_ms=NOW,
        )
        self.assertEqual(proof.worker_digest,digest)
        self.assertTrue(proof.attestor_signature_verified)
        self.assertTrue(proof.publisher_ack_verified)
        self.assertFalse(proof.issuer_private_custody_verified)
        self.assertFalse(proof.execution_permitted)
        self.assertFalse(proof.reader_e2e_verified)
        broken_cfg=cfg.replace(b"GPT02_DEV_CUSTODY_DBA_REQUIRE_HANDOFF_ACK=true",
                               b"GPT02_DEV_CUSTODY_DBA_REQUIRE_HANDOFF_ACK=false")
        with self.assertRaises(preflight.PublicEvidenceRejected):
            validate_signed_worker_publication(
                broken_cfg,signed_worker,signed_worker,mailbox,observed_ms=NOW,
            )
        with self.assertRaises(preflight.PublicEvidenceRejected):
            validate_signed_worker_publication(
                cfg,signed_worker,signed_worker,mailbox,observed_ms=NOW+90_000,
            )

    def test_signed_native_evidence_is_non_authorizing(self):
        f, cfg, w, d = bundle()
        proof = preflight.validate_signed_public_evidence(cfg, w, d, observed_ms=NOW)
        self.assertEqual(proof.worker_digest, hashlib.sha256(json_bytes(f["worker"])).hexdigest())
        self.assertTrue(proof.verified_public_signatures)
        self.assertFalse(proof.canonical_intent_authenticated)
        self.assertFalse(proof.owner_authenticated)
        self.assertFalse(proof.execution_permitted)
        self.assertFalse(proof.reader_e2e_verified)

    def test_proof_can_bind_context_without_granting_reserve(self):
        f, cfg, w, d = bundle()
        proof = preflight.validate_signed_public_evidence(cfg, w, d, observed_ms=NOW)
        _, context_document = intent_fixture()
        context_document.update({
            "credentialId": proof.credential_id,
            "credentialBinding": proof.credential_binding,
            "workerAttestationSha256": proof.worker_digest,
            "canonicalNonce": proof.worker_nonce,
            "workerNotBeforeMs": proof.worker_not_before_ms,
            "workerExpiresAtMs": proof.worker_expires_ms,
            "createdAtMs": NOW - 5_000,
        })
        preflight.verify_document_against_signed_evidence(context_document, proof)
        tampered = dict(context_document)
        tampered["credentialBinding"] = "b"*64
        with self.assertRaises(preflight.PublicEvidenceRejected):
            preflight.verify_document_against_signed_evidence(tampered, proof)

    def test_signature_mutation_is_rejected(self):
        f, cfg, worker, issuer = bundle()
        f["worker"]["credentialId"] = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"
        with self.assertRaises(preflight.PublicEvidenceRejected):
            preflight.validate_signed_public_evidence(cfg, json_bytes({
                "receipt": f["worker"], "signature": "A"*86}), issuer, observed_ms=NOW)

    def test_expired_and_insufficient_issuer_window_rejected(self):
        f, cfg, w, d = bundle()
        for now in [NOW+300_000, NOW+500_000, NOW+900_000]:
            with self.subTest(now=now), self.assertRaises(preflight.PublicEvidenceRejected):
                preflight.validate_signed_public_evidence(cfg, w, d, observed_ms=now)

    def test_invalid_input_and_source_pin_fail_closed(self):
        f, cfg, w, d = bundle()
        for bad in [0, True, -1, "1800000000000"]:
            with self.assertRaises(preflight.PublicEvidenceRejected):
                preflight.validate_signed_public_evidence(cfg, w, d, observed_ms=bad)
        with patch.object(preflight, "AUDITED_VERIFIER_SHA", "a"*64):
            with self.assertRaisesRegex(preflight.PublicEvidenceRejected, "VERIFIER_SOURCE_DRIFT"):
                preflight.validate_signed_public_evidence(cfg, w, d, observed_ms=NOW)
        with patch.object(preflight, "VERIFIER_PATH",
                          preflight.VERIFIER_PATH.with_name("not-an-approved-module.py")):
            with self.assertRaisesRegex(preflight.PublicEvidenceRejected, "VERIFIER_SOURCE_UNAVAILABLE"):
                preflight.validate_signed_public_evidence(cfg, w, d, observed_ms=NOW)

    def test_publisher_handoff_ack_is_required_when_configured(self):
        import json
        f, cfg, w, d = bundle()
        cfg += b"GPT02_DEV_CUSTODY_DBA_REQUIRE_HANDOFF_ACK=true\n"
        with self.assertRaises(preflight.PublicEvidenceRejected):
            preflight.validate_signed_public_evidence(cfg, w, d, observed_ms=NOW)
        digest = hashlib.sha256(json_bytes(f["worker"])).hexdigest()
        mailbox = json_bytes({
            "version": 1, "reservation": None,
            "pending": {"ownerId": 1, "envelope": json.loads(w), "digest": digest},
            "verifiedAt": NOW - 1000, "readbackLost": False,
        })
        signed_valid = preflight.validate_signed_public_evidence(
            cfg, w, d, observed_ms=NOW, published_worker=w,
            native_mailbox=mailbox)
        self.assertFalse(signed_valid.execution_permitted)
        broken = json_bytes({
            "version": 1, "reservation": None,
            "pending": {"ownerId": 1, "envelope": json.loads(w), "digest": "f"*64},
            "verifiedAt": NOW - 1000, "readbackLost": False,
        })
        with self.assertRaises(preflight.PublicEvidenceRejected):
            preflight.validate_signed_public_evidence(
                cfg, w, d, observed_ms=NOW, published_worker=w,
                native_mailbox=broken)

    def test_dba_preparation_must_be_off(self):
        f, cfg, w, d = bundle()
        cfg = cfg.replace(b"GPT02_DEV_CUSTODY_DBA_PREPARATION_ENABLED=false",
                          b"GPT02_DEV_CUSTODY_DBA_PREPARATION_ENABLED=true")
        with self.assertRaises(preflight.PublicEvidenceRejected):
            preflight.validate_signed_public_evidence(cfg, w, d, observed_ms=NOW)


if __name__ == "__main__":
    unittest.main()
