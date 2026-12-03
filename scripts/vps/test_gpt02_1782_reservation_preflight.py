"""Offline unit fixtures; no network, database or VPS registry mutation."""
import copy
import unittest

import gpt02_1782_attempt_context as context
from test_gpt02_1782_attempt_context import document
from gpt02_1782_reservation_preflight import (
    INTENT_FIELDS, ReservationRejected, validate_intent_consistency,
)

NOW = 1_800_000_000_000

def fixture():
    d = document()
    d["createdAtMs"] = NOW - 5_000
    d["workerNotBeforeMs"] = NOW - 120_000
    d["workerExpiresAtMs"] = NOW + 900_000
    assert context.validate_context(d)
    i = {
        "id": d["generationId"], "state": "VERIFIED",
        "scope": "GPT02_CANONICAL_WORKER_PUBLICATION_CST_DEV",
        "environment": "development", "project_id": context.PROJECT,
        "principal": "openclaw-vps-main",
        "canonical_path": "/run/credentials/gpt02-reader-custody/worker-attestation.json",
        "credential_id": d["credentialId"],
        "credential_binding": d["credentialBinding"],
        "nonce": d["canonicalNonce"], "digest": d["workerAttestationSha256"],
        "claim_id": d["canonicalClaimId"],
        "worker_not_before_ms": d["workerNotBeforeMs"],
        "worker_expires_at_ms": d["workerExpiresAtMs"],
        "authorized_at": NOW - 30_000,
        "verified_at": NOW - 20_000,
        "expires_at": NOW + 20_000,
    }
    assert set(i) == INTENT_FIELDS
    return i, d


class ReservationPreflightTests(unittest.TestCase):
    def test_consistency_does_not_authorize(self):
        i, d = fixture()
        got = validate_intent_consistency(i, d, observed_ms=NOW)
        self.assertTrue(got.consistent)
        self.assertFalse(got.execution_permitted)
        self.assertFalse(got.opening_permitted)
        self.assertFalse(got.checkpoint_changed)

    def test_rejects_each_binding_mismatch(self):
        for field, value in {
            "state": "PENDING", "scope": "other", "environment": "production",
            "project_id": "other", "principal": "other",
            "canonical_path": "/tmp/public.json",
            "nonce": "B" * 42 + "A", "credential_binding": "a" * 64,
            "digest": "b" * 64, "credential_id": "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
            "id": "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
            "claim_id": "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
        }.items():
            with self.subTest(field=field):
                i, d = fixture()
                i[field] = value
                with self.assertRaises(ReservationRejected):
                    validate_intent_consistency(i, d, observed_ms=NOW)

    def test_refuses_extra_and_missing_fields(self):
        for mutate in [lambda x: x.pop("state"), lambda x: x.update({"authority": True})]:
            i, d = fixture()
            mutate(i)
            with self.assertRaises(ReservationRejected):
                validate_intent_consistency(i, d, observed_ms=NOW)

    def test_refuses_expired_and_future_intent(self):
        for field, value in {
            "verified_at": NOW+1, "expires_at": NOW,
            "authorized_at": NOW+1, "worker_expires_at_ms": NOW+50_000,
            "worker_not_before_ms": NOW+1,
        }.items():
            with self.subTest(field=field):
                i, d = fixture()
                i[field] = value
                with self.assertRaises(ReservationRejected):
                    validate_intent_consistency(i, d, observed_ms=NOW)

    def test_refuses_unbound_worker_document(self):
        for field, value in {
            "workerAttestationSha256": "c"*64,
            "credentialBinding": "d"*64,
            "canonicalNonce": "B"*42 + "A",
        }.items():
            i, d = fixture()
            d[field] = value
            with self.assertRaises(ReservationRejected):
                validate_intent_consistency(i, d, observed_ms=NOW)

    def test_rejects_boolean_and_float_timestamps(self):
        for value in [True, False, 1.2, None, "1800000000000"]:
            i, d = fixture()
            i["verified_at"] = value
            with self.assertRaises(ReservationRejected):
                validate_intent_consistency(i, d, observed_ms=NOW)

    def test_context_must_be_created_after_real_verification(self):
        intent, document = fixture()
        document["createdAtMs"] = intent["verified_at"] - 1
        with self.assertRaises(ReservationRejected):
            validate_intent_consistency(intent, document, observed_ms=NOW)
        document["createdAtMs"] = intent["verified_at"]
        self.assertTrue(validate_intent_consistency(intent, document, observed_ms=NOW).consistent)
        document["createdAtMs"] = NOW + 1
        with self.assertRaises(ReservationRejected):
            validate_intent_consistency(intent, document, observed_ms=NOW)

    def test_generation_creation_must_precede_intent_expiry(self):
        intent, document = fixture()
        document["createdAtMs"] = intent["expires_at"]
        with self.assertRaises(ReservationRejected):
            validate_intent_consistency(intent, document, observed_ms=intent["expires_at"]-1)

    def test_exact_deadline_is_expired(self):
        i, d = fixture()
        with self.assertRaises(ReservationRejected):
            validate_intent_consistency(i, d, observed_ms=i["expires_at"])

    def test_never_invents_a_new_generation(self):
        i, d = fixture()
        out = validate_intent_consistency(i, d, observed_ms=NOW)
        self.assertEqual(out.generation_id, i["id"])
        self.assertEqual(out.claim_id, i["claim_id"])


if __name__ == "__main__":
    unittest.main()
