"""Synthetic signed public proofs and mocked native DB source; no network."""
import unittest
from unittest.mock import patch

import gpt02_1782_native_canonical_binding as m
from gpt02_1782_native_canonical_readonly import NativeCanonicalObservation
from test_gpt02_1782_evidence_to_journal import create_inputs, native_row_from_args, NOW


def fixtures():
    data = create_inputs()
    row = native_row_from_args(data)
    native = NativeCanonicalObservation(
        intent_id=row["id"], expires_at_ms=row["expires_at"],
        db_server_now_ms=NOW, native_row=row)
    return data, native


class NativeBindingTests(unittest.TestCase):
    def test_native_row_plus_signed_lineage_is_still_not_execution(self):
        data, native = fixtures()
        with patch.object(m, "read_current_verified_native_intent", return_value=native) as db, \
             patch.object(m.time, "time", return_value=NOW/1000):
            proof = m.read_and_bind_current_public_lineage(
                native.intent_id, data["public_document"], data["public_config"],
                data["signed_worker"], data["signed_issuer"],
                published_worker=data["published_worker"],
                native_mailbox=data["native_mailbox"])
        db.assert_called_once_with(native.intent_id)
        self.assertTrue(proof.authenticated_existing_dev_db_source)
        self.assertTrue(proof.public_worker_issuer_ed25519_verified)
        for field in (
            "native_private_issuer_receipt_current","owner_fresh_session_proven",
            "readonly_reader_role_lease_proven","independent_closers_armed",
            "reserve_permitted","reader_opening_permitted",
            "reader_e2e_verified","checkpoint_changed",
        ):
            self.assertFalse(getattr(proof,field))

    def test_other_owner_intent_does_not_even_query_database(self):
        data, native = fixtures()
        data["public_document"]["canonicalIntentId"] = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"
        with patch.object(m,"read_current_verified_native_intent") as db:
            with self.assertRaisesRegex(m.NativeBindingBlocked,"INTENT_CONTEXT_MISMATCH"):
                m.read_and_bind_current_public_lineage(
                    native.intent_id,data["public_document"],data["public_config"],
                    data["signed_worker"],data["signed_issuer"])
        db.assert_not_called()

    def test_source_expired_during_crossproof_is_denied(self):
        data,native=fixtures()
        with patch.object(m,"read_current_verified_native_intent",return_value=native), \
             patch.object(m.time,"time",return_value=(NOW+22_000)/1000):
            with self.assertRaisesRegex(m.NativeBindingBlocked,"INTENT_EXPIRED_AFTER_READ"):
                m.read_and_bind_current_public_lineage(
                    native.intent_id,data["public_document"],data["public_config"],
                    data["signed_worker"],data["signed_issuer"])

    def test_forged_authority_in_db_source_not_promoted(self):
        from dataclasses import replace
        data,native=fixtures()
        altered=replace(native,reserve_permitted=True)
        with patch.object(m,"read_current_verified_native_intent",return_value=altered), \
             patch.object(m.time,"time",return_value=NOW/1000):
            with self.assertRaisesRegex(m.NativeBindingBlocked,"NATIVE_SOURCE_MISMATCH"):
                m.read_and_bind_current_public_lineage(
                    native.intent_id,data["public_document"],data["public_config"],
                    data["signed_worker"],data["signed_issuer"])

    def test_issuer_tampered_fails_public_lineage(self):
        data,native=fixtures()
        with patch.object(m,"read_current_verified_native_intent",return_value=native), \
             patch.object(m.time,"time",return_value=NOW/1000):
            with self.assertRaisesRegex(m.NativeBindingBlocked,"CURRENT_NATIVE_LINEAGE_UNVERIFIED"):
                m.read_and_bind_current_public_lineage(
                    native.intent_id,data["public_document"],data["public_config"],
                    data["signed_worker"],b"tampered",
                    published_worker=data["published_worker"],native_mailbox=data["native_mailbox"])

    def test_database_error_has_no_private_exception_leak(self):
        from gpt02_1782_native_canonical_readonly import CanonicalReadBlocked
        data,native=fixtures()
        with patch.object(m,"read_current_verified_native_intent",
                          side_effect=CanonicalReadBlocked("CANONICAL_INTENT_NOT_FRESH")):
            with self.assertRaises(m.NativeBindingBlocked) as caught:
                m.read_and_bind_current_public_lineage(
                    native.intent_id,data["public_document"],data["public_config"],
                    data["signed_worker"],data["signed_issuer"])
        self.assertEqual(str(caught.exception),"CURRENT_NATIVE_LINEAGE_UNVERIFIED")


if __name__ == "__main__":
    unittest.main()
