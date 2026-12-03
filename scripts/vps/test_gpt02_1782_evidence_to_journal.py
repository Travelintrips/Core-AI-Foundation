"""Full offline chain with synthetic Ed25519 proofs; never a live authorization."""
import copy
import hashlib
import json
from pathlib import Path
import tempfile
import unittest

from gpt02_1782_reservation_journal import (
    JournalRejected, stage_verified_offline_reservation,
)
from gpt02_1782_signed_evidence_preflight import PublicEvidenceRejected
from gpt02_1782_reservation_preflight import ReservationRejected
from test_gpt02_owner_ledger_fresh_readiness_readonly import fixture, signed, json_bytes, NOW
from test_gpt02_1782_reservation_preflight import fixture as intent_fixture


def create_inputs(with_handoff: bool = True):
    f = fixture()
    config = ("\n".join(f"{k}={v}" for k, v in f["env"].items()) + "\n").encode()
    if with_handoff:
        config += b"GPT02_DEV_CUSTODY_DBA_REQUIRE_HANDOFF_ACK=true\n"
    worker = signed(f["worker_key"], f["worker"])
    issuer = signed(f["issuer_key"], f["dba"])
    intent, doc = intent_fixture()
    proof_digest = hashlib.sha256(json_bytes(f["worker"])).hexdigest()
    doc.update({
        "credentialId": f["worker"]["credentialId"],
        "credentialBinding": f["worker"]["credentialBinding"],
        "workerAttestationSha256": proof_digest,
        "canonicalNonce": f["worker"]["nonce"],
        "workerNotBeforeMs": f["worker"]["notBefore"],
        "workerExpiresAtMs": f["worker"]["expiresAt"],
    })
    intent.update({
        "credential_id": f["worker"]["credentialId"],
        "credential_binding": f["worker"]["credentialBinding"],
        "digest": proof_digest,
        "nonce": f["worker"]["nonce"],
        "worker_not_before_ms": f["worker"]["notBefore"],
        "worker_expires_at_ms": f["worker"]["expiresAt"],
    })
    mailbox = json_bytes({
        "version": 1, "reservation": None, "readbackLost": False,
        "pending": {"ownerId": 1, "envelope": json.loads(worker), "digest": proof_digest},
        "verifiedAt": NOW-1_000,
    })
    return {
        "intent": intent, "public_document": doc, "public_config": config,
        "signed_worker": worker, "signed_issuer": issuer,
        "published_worker": worker if with_handoff else None,
        "native_mailbox": mailbox if with_handoff else None,
        "observed_ms": NOW,
    }


class VerifiedChainTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="gpt02-staged-")
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.root.chmod(0o700)

    def test_complete_synthetic_lineage_is_staged_but_never_authorizes(self):
        result = stage_verified_offline_reservation(self.root, **create_inputs())
        self.assertEqual(result.state, "STAGED_OFFLINE_ONLY")
        self.assertFalse(result.execution_permitted)
        self.assertFalse(result.reader_e2e_verified)
        self.assertEqual(len(list(self.root.iterdir())), 2)

    def test_reuse_is_refused_by_durable_fence(self):
        args = create_inputs()
        stage_verified_offline_reservation(self.root, **args)
        with self.assertRaisesRegex(JournalRejected, "INTENT_ALREADY_CONSUMED"):
            stage_verified_offline_reservation(self.root, **args)

    def test_tampered_signature_fails_before_any_durable_fence(self):
        args = create_inputs()
        proof = bytearray(args["signed_worker"])
        proof[-4] = 65 if proof[-4] != 65 else 66
        args["signed_worker"] = bytes(proof)
        with self.assertRaises(PublicEvidenceRejected):
            stage_verified_offline_reservation(self.root, **args)
        self.assertEqual(list(self.root.iterdir()), [])

    def test_wrong_canonical_digest_fails_before_fence(self):
        args = create_inputs()
        args["intent"]["digest"] = "0" * 64
        with self.assertRaises(ReservationRejected):
            stage_verified_offline_reservation(self.root, **args)
        self.assertEqual(list(self.root.iterdir()), [])

    def test_expired_canonical_intent_fails_before_fence(self):
        args = create_inputs()
        args["intent"]["expires_at"] = NOW
        with self.assertRaises(ReservationRejected):
            stage_verified_offline_reservation(self.root, **args)
        self.assertEqual(list(self.root.iterdir()), [])

    def test_expired_issuer_proof_fails_before_fence(self):
        args = create_inputs()
        args["observed_ms"] = NOW + 470_000
        with self.assertRaises(PublicEvidenceRejected):
            stage_verified_offline_reservation(self.root, **args)
        self.assertEqual(list(self.root.iterdir()), [])

    def test_missing_native_ack_fails_before_fence(self):
        args = create_inputs()
        args["native_mailbox"] = None
        with self.assertRaises(PublicEvidenceRejected):
            stage_verified_offline_reservation(self.root, **args)
        self.assertEqual(list(self.root.iterdir()), [])

    def test_stolen_other_generation_context_fails_before_fence(self):
        args = create_inputs()
        args["public_document"]["generationId"] = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"
        with self.assertRaises(PublicEvidenceRejected):
            stage_verified_offline_reservation(self.root, **args)
        self.assertEqual(list(self.root.iterdir()), [])


if __name__ == "__main__":
    unittest.main()


def native_row_from_args(args):
    """21-column shape from actual ai_platform.gpt02_canonical_publication_intents."""
    from gpt02_1782_reservation_preflight import NATIVE_INTENT_FIELDS
    i = args["intent"]
    row = {
        "id": i["id"], "version": 1, "scope": i["scope"],
        "environment": i["environment"], "project_id": i["project_id"],
        "principal": i["principal"], "canonical_path": i["canonical_path"],
        "owner_id": 2, "credential_id": i["credential_id"],
        "credential_binding": i["credential_binding"],
        "nonce": i["nonce"], "digest": i["digest"],
        "envelope": json.loads(args["signed_worker"]),
        "issuance_audit_id": 699413,
        "ack_verified_at": NOW - 35_000,
        "authorized_at": i["authorized_at"],
        "expires_at": i["expires_at"], "state": i["state"],
        "claim_id": i["claim_id"], "claimed_at": NOW - 25_000,
        "verified_at": i["verified_at"],
    }
    # Real receipt begins before native ACK; no extra timestamps in table.
    assert set(row) == NATIVE_INTENT_FIELDS
    return row


class NativeRowIntegrationTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="gpt02-staged-")
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.root.chmod(0o700)

    def stage(self, args, row):
        from gpt02_1782_reservation_journal import stage_verified_native_offline_reservation
        values = dict(args)
        values.pop("intent")
        return stage_verified_native_offline_reservation(self.root, row, **values)

    def test_exact_native_row_integrates_with_signed_proof(self):
        args = create_inputs()
        row = native_row_from_args(args)
        result = self.stage(args, row)
        self.assertFalse(result.execution_permitted)
        self.assertEqual(result.state, "STAGED_OFFLINE_ONLY")

    def test_native_envelope_must_equal_signed_source(self):
        from gpt02_1782_reservation_preflight import ReservationRejected
        args = create_inputs()
        row = native_row_from_args(args)
        row["envelope"] = dict(row["envelope"], signature="A"*86)
        with self.assertRaises(ReservationRejected):
            self.stage(args, row)
        self.assertEqual(list(self.root.iterdir()), [])

    def test_native_row_rejects_unknown_extra_columns_and_missing_ack(self):
        from gpt02_1782_reservation_preflight import ReservationRejected
        args = create_inputs()
        for edit in [
            lambda row: row.update({"isApproved": True}),
            lambda row: row.pop("ack_verified_at"),
            lambda row: row.update({"ack_verified_at": None}),
            lambda row: row.update({"claimed_at": NOW-40_000}),
            lambda row: row.update({"verified_at": NOW+1}),
            lambda row: row.update({"version": 2}),
            lambda row: row.update({"issuance_audit_id": 0}),
            lambda row: row.update({"owner_id": True}),
        ]:
            with self.subTest(edit=edit):
                row = native_row_from_args(args)
                edit(row)
                with self.assertRaises(ReservationRejected):
                    self.stage(args, row)
                self.assertEqual(list(self.root.iterdir()), [])

    def test_native_row_duplicate_reservation_cannot_replay(self):
        from gpt02_1782_reservation_journal import JournalRejected
        args = create_inputs()
        row = native_row_from_args(args)
        self.stage(args, row)
        with self.assertRaises(JournalRejected):
            self.stage(args, row)

    def test_native_row_worker_expiry_is_not_a_fake_db_column(self):
        from gpt02_1782_reservation_preflight import normalize_native_canonical_intent
        args = create_inputs()
        row = native_row_from_args(args)
        normalized = normalize_native_canonical_intent(row, args["signed_worker"])
        self.assertEqual(normalized["worker_expires_at_ms"],
                         row["envelope"]["receipt"]["expiresAt"])
        self.assertNotIn("worker_expires_at_ms", row)
