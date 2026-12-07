"""Synthetic Ed25519 fixture verification; no worker API or VPS state."""
import copy
import unittest

from gpt02_1782_verified_source_binding import (
    bind_public_verified_source, SourceBindingRejected,
)
from test_gpt02_1782_evidence_to_journal import (
    create_inputs, native_row_from_args,
)
from test_gpt02_1782_reservation_preflight import NOW


def bundle():
    options = create_inputs()
    row = native_row_from_args(options)
    reply = {
        "state": "CANONICAL_VERIFIED_SOURCE_READBACK",
        "intent": row,
        "readerE2eVerified": False,
        "signingPermitted": False,
        "dispatchPermitted": False,
    }
    options.pop("intent")
    return reply, options


class VerifiedSourceBindingTests(unittest.TestCase):
    def test_valid_exact_native_row_and_genuine_synthetic_signatures_still_denies_execution(self):
        reply, options = bundle()
        result = bind_public_verified_source(reply, **options)
        self.assertTrue(result.source_consistency_verified)
        self.assertTrue(result.public_ed25519_signatures_verified)
        self.assertEqual(result.generation_id, reply["intent"]["id"])
        self.assertEqual(result.claim_id, reply["intent"]["claim_id"])
        self.assertEqual(result.expires_at_ms, reply["intent"]["expires_at"])
        for key in (
            "authenticated_transport_proven",
            "live_owner_authorization_verified",
            "issuer_private_custody_verified",
            "reserve_permitted", "reader_e2e_verified",
            "job_checkpoint_changed",
        ):
            self.assertFalse(getattr(result, key))

    def test_claimed_and_forged_e2e_are_rejected(self):
        for mutate in [
            lambda d: d.update(state="CANONICAL_PUBLICATION_VERIFIED"),
            lambda d: d.update(readerE2eVerified=True),
            lambda d: d.update(signingPermitted=True),
            lambda d: d.update(dispatchPermitted=True),
            lambda d: d.update(ownerId=2),
            lambda d: d["intent"].update(state="CLAIMED"),
            lambda d: d["intent"].update(claim_id="aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"),
        ]:
            with self.subTest(mutate=mutate):
                reply, options = bundle()
                mutate(reply)
                with self.assertRaises(SourceBindingRejected):
                    bind_public_verified_source(reply, **options)

    def test_expired_intent_or_issuer_rejected(self):
        for field in ("expires_at", "verified_at", "authorized_at"):
            with self.subTest(field=field):
                reply, options = bundle()
                reply["intent"][field] = NOW - 60_001
                with self.assertRaises(SourceBindingRejected):
                    bind_public_verified_source(reply, **options)
        reply, options = bundle()
        options["observed_ms"] = NOW + 490_000
        with self.assertRaises(SourceBindingRejected):
            bind_public_verified_source(reply, **options)

    def test_signed_worker_cannot_be_swapped_for_another_intent(self):
        reply, options = bundle()
        reply["intent"]["digest"] = "f" * 64
        with self.assertRaises(SourceBindingRejected):
            bind_public_verified_source(reply, **options)
        reply, options = bundle()
        options["public_document"]["credentialBinding"] = "b" * 64
        with self.assertRaises(SourceBindingRejected):
            bind_public_verified_source(reply, **options)

    def test_dba_issuer_and_handoff_are_independent(self):
        reply, options = bundle()
        options["signed_issuer"] = b"invalid"
        with self.assertRaises(SourceBindingRejected):
            bind_public_verified_source(reply, **options)
        reply, options = bundle()
        options["public_config"] += b"GPT02_DEV_CUSTODY_DBA_REQUIRE_HANDOFF_ACK=true\n"
        with self.assertRaises(SourceBindingRejected):
            bind_public_verified_source(reply, **options)

    def test_unknown_fields_malformed_receipt_and_timestamp_types_rejected(self):
        for field, bad in [
            ("version", True), ("owner_id", True),
            ("claimed_at", "1800000000000"),
            ("verified_at", NOW+50), ("envelope", {}),
        ]:
            reply, options = bundle()
            reply["intent"][field] = bad
            with self.assertRaises(SourceBindingRejected):
                bind_public_verified_source(reply, **options)
        reply, options = bundle()
        reply["intent"]["extraAuthority"] = True
        with self.assertRaises(SourceBindingRejected):
            bind_public_verified_source(reply, **options)

    def test_claim_source_cannot_run_as_a_command(self):
        reply, options = bundle()
        self.assertFalse(hasattr(bind_public_verified_source, "dispatch"))
        self.assertFalse(hasattr(bind_public_verified_source, "reserve"))
        self.assertFalse(hasattr(bind_public_verified_source, "open"))
        self.assertFalse(hasattr(bind_public_verified_source, "close"))


if __name__ == "__main__":
    unittest.main()
