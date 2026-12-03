"""Synthetic Ed25519 and mocked restricted DB; never contacts VPS services."""
import hashlib
import unittest
from types import SimpleNamespace
from unittest.mock import patch

import gpt02_1782_attempt_context as context
import gpt02_1782_public_source_preflight as guard
import gpt02_1782_reader_attempt as command
from gpt02_1782_native_canonical_readonly import NativeCanonicalObservation
from gpt02_1782_reservation_preflight import ReservationRejected
from test_gpt02_1782_evidence_to_journal import create_inputs, native_row_from_args, NOW
from test_gpt02_1782_attempt_context import CLOSED


def bundle():
    inputs = create_inputs()
    row = native_row_from_args(inputs)
    native = NativeCanonicalObservation(
        row["id"], row["expires_at"], NOW, row,
    )
    files = {
        guard.VHOST: CLOSED,
        guard.CONFIG: inputs["public_config"],
        guard.WORKER: inputs["signed_worker"],
        guard.ISSUER: inputs["signed_issuer"],
        guard.PUBLISHER: inputs["published_worker"],
        guard.MAILBOX: inputs["native_mailbox"],
    }
    status = {
        "scope": context.SCOPE,
        "action": "INSPECT_ONLY",
        "state": "IDLE_CLOSED_UNVERIFIED",
        "readerE2eVerified": False,
        "jobCheckpointChanged": False,
    }
    return inputs, native, files, status


class ReadOnlyAdmissionTests(unittest.TestCase):
    def setUp(self):
        self.inputs, self.native, self.files, self.registry = bundle()
        self.reads = []
        def read(path, **kwargs):
            self.reads.append((path, kwargs))
            return SimpleNamespace(data=self.files[path])
        self.patches = [
            patch.object(guard.os,"geteuid",return_value=0),
            patch.object(guard.os,"getegid",return_value=0),
            patch.object(guard.context,"CLOSED_SHA256",hashlib.sha256(CLOSED).hexdigest()),
            patch.object(guard.context,"CLOSED_BYTES",len(CLOSED)),
            patch.object(guard.context,"read_root_file",side_effect=read),
            patch.object(guard.context,"inspect_registry",side_effect=lambda:self.registry),
            patch.object(guard,"read_current_verified_native_intent",return_value=self.native),
            patch.object(guard.time,"time",return_value=NOW/1000),
        ]
        for p in self.patches:
            p.start()
            self.addCleanup(p.stop)

    def test_exact_signed_pub_and_native_row_only_prove_public_source(self):
        r = guard.inspect_one_current_public_intent(self.native.intent_id, self.native.native_row["claim_id"])
        self.assertEqual(r.state,"CURRENT_NATIVE_PUBLIC_SOURCE_ONLY")
        self.assertTrue(r.authenticated_cst_dev_native_row)
        self.assertTrue(r.current_signed_worker_and_issuer)
        self.assertTrue(r.publisher_lineage_current)
        self.assertTrue(r.closed_nginx_source_verified)
        self.assertFalse(r.execution_permitted)
        self.assertFalse(r.reserve_permitted)
        self.assertFalse(r.reader_e2e_verified)
        self.assertFalse(r.owner_fresh_one_use_session_verified)
        self.assertFalse(r.native_private_issuer_custody_verified)
        self.assertFalse(r.reader_role_lease_verified)
        self.assertFalse(r.independent_closeout_verified)
        self.assertFalse(r.job_checkpoint_changed)
        self.assertEqual(len(self.reads), 12)
        self.assertEqual(self.reads[0][0], guard.VHOST)
        self.assertEqual(self.reads[-1][0], guard.MAILBOX)
        for _, kw in self.reads:
            self.assertEqual(kw["mode"],0o600)

    def test_cli_has_no_secret_or_execution_on_success(self):
        code, report = command.command(["preflight","--intent",self.native.intent_id,"--claim",self.native.native_row["claim_id"]])
        self.assertEqual(code,0)
        self.assertEqual(report["state"],"CURRENT_NATIVE_PUBLIC_SOURCE_ONLY")
        for key in ("executionPermitted", "reservePermitted", "ownerFreshSessionVerified",
                    "readerRoleLeaseVerified", "independentCloseoutVerified",
                    "readerE2eVerified", "jobCheckpointChanged"):
            self.assertFalse(report[key])
        self.assertNotIn("credentialId",str(report))
        self.assertNotIn("signature",str(report))

    def test_wrong_argument_cannot_select_backend_or_authorize_other_action(self):
        for argv in [
            ["preflight"], ["preflight","--intent","not-uuid","--claim",self.native.native_row["claim_id"]],
            ["preflight","--intent",self.native.intent_id,"--claim",self.native.native_row["claim_id"],"--db","prod"],
            ["inspect","--intent",self.native.intent_id],
            ["preflight","--intent",self.native.intent_id],
            ["preflight","--claim",self.native.native_row["claim_id"]],
            ["pre-reserve","--intent",self.native.intent_id],
            ["pre-reserve","--claim",self.native.native_row["claim_id"]],
            ["reserve","--intent",self.native.intent_id],
            ["run-once","--intent",self.native.intent_id],
        ]:
            with self.subTest(argv=argv):
                code, report = command.command(argv)
                self.assertEqual(code,2)
                self.assertFalse(report["executionPermitted"])
        for action in ("reserve","run-once","retire-closed"):
            code, report = command.command([action])
            self.assertEqual(code,3)
            self.assertEqual(report["state"],"PHASE_NOT_IMPLEMENTED")
        # Closing requires the specific fenced generation and a pinned
        # installed systemd context; an unbound close can never run.
        code, report = command.command(["close"])
        self.assertEqual(code, 2)
        self.assertEqual(report["state"], "INVALID_ARGUMENT")
        self.assertFalse(report["executionPermitted"])

    def test_publisher_ack_feature_flag_is_required_before_database_read(self):
        self.files[guard.CONFIG] = self.files[guard.CONFIG].replace(
            b"GPT02_DEV_CUSTODY_DBA_REQUIRE_HANDOFF_ACK=true",
            b"GPT02_DEV_CUSTODY_DBA_REQUIRE_HANDOFF_ACK=false",
        )
        with patch.object(guard,"read_current_verified_native_intent",
                          side_effect=AssertionError("NO_DB_WITH_ACK_OFF")):
            with self.assertRaisesRegex(guard.PublicPreflightBlocked,"PUBLISHER_ACK_REQUIRED"):
                guard.inspect_one_current_public_intent(
                    self.native.intent_id, self.native.native_row["claim_id"])

    def test_expected_claim_id_must_match_native_ledger(self):
        with self.assertRaisesRegex(guard.PublicPreflightBlocked,
                                    "NATIVE_CANONICAL_LINEAGE_NOT_CURRENT"):
            guard.inspect_one_current_public_intent(
                self.native.intent_id,
                "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee")

    def test_invalid_cli_argument_text_never_emitted(self):
        import contextlib
        from io import StringIO
        error = StringIO()
        with contextlib.redirect_stderr(error):
            code, report = command.command([
                "preflight", "--intent",self.native.intent_id,
                "--claim",self.native.native_row["claim_id"],
                "--password","DONT_LEAK_USER_INPUT"])
        self.assertEqual(code,2)
        self.assertEqual(error.getvalue(),"")
        self.assertNotIn("DONT_LEAK_USER_INPUT",str(report))

    def test_reservation_phase_does_not_depend_on_yet_unissued_dba_receipt(self):
        # Real protocol: reserve generation BEFORE invoking native DBA
        # custodian, so a previously expired issuer must not deadlock reserve.
        self.files[guard.ISSUER] = b"old-or-not-yet-issued"
        result = guard.inspect_one_current_public_intent(
            self.native.intent_id, self.native.native_row["claim_id"],
            phase="reservation",
        )
        self.assertEqual(result.state,
                         "CURRENT_NATIVE_WORKER_RESERVATION_SOURCE_ONLY")
        self.assertTrue(result.current_signed_worker)
        self.assertFalse(result.current_signed_worker_and_issuer)
        self.assertTrue(result.publisher_lineage_current)
        self.assertFalse(result.reserve_permitted)
        self.assertFalse(result.execution_permitted)
        self.assertFalse(any(p == guard.ISSUER for p,_ in self.reads))
        with self.assertRaises(guard.PublicPreflightBlocked):
            guard.inspect_one_current_public_intent(
                self.native.intent_id, self.native.native_row["claim_id"],
                phase="opening",
            )

    def test_reservation_cli_cannot_enable_live_mutation(self):
        self.files[guard.ISSUER] = b"expired"
        code, report = command.command([
            "pre-reserve", "--intent", self.native.intent_id,
            "--claim", self.native.native_row["claim_id"],
        ])
        self.assertEqual(code,0)
        self.assertEqual(report["state"],
                         "CURRENT_NATIVE_WORKER_RESERVATION_SOURCE_ONLY")
        self.assertTrue(report["currentSignedWorker"])
        self.assertFalse(report["currentSignedWorkerIssuer"])
        for k in ("executionPermitted","reservePermitted",
                  "ownerFreshSessionVerified","readerRoleLeaseVerified",
                  "readerE2eVerified","jobCheckpointChanged"):
            self.assertFalse(report[k])

    def test_reservation_rejects_expired_ack_before_database_read(self):
        import json
        state=json.loads(self.files[guard.MAILBOX])
        state["verifiedAt"] = NOW-70_000
        self.files[guard.MAILBOX] = json.dumps(
            state,sort_keys=True,separators=(",",":")).encode()
        with patch.object(guard,"read_current_verified_native_intent",
                          side_effect=AssertionError("NO_DB_FOR_STALE_ACK")):
            with self.assertRaises(guard.PublicPreflightBlocked):
                guard.inspect_one_current_public_intent(
                    self.native.intent_id, self.native.native_row["claim_id"],
                    phase="reservation",
                )

    def test_stale_worker_or_issuer_rejected_before_db_open(self):
        now = NOW + 480_000
        with patch.object(guard.time, "time", return_value=now/1000), \
             patch.object(guard,"read_current_verified_native_intent",
                          side_effect=AssertionError("NO_DB_FOR_STALE_PROOF")):
            with self.assertRaises(guard.PublicPreflightBlocked):
                guard.inspect_one_current_public_intent(self.native.intent_id, self.native.native_row["claim_id"])

    def test_exact_nginx_pin_is_mandatory_and_registry_must_be_idle(self):
        self.files[guard.VHOST] += b"changed"
        with patch.object(guard,"read_current_verified_native_intent",
                          side_effect=AssertionError("NO_DB")):
            with self.assertRaisesRegex(guard.PublicPreflightBlocked,"CLOSED_VHOST_PIN_INVALID"):
                guard.inspect_one_current_public_intent(self.native.intent_id, self.native.native_row["claim_id"])
        self.files[guard.VHOST] = CLOSED
        for state in ("GENERATION_RESERVED","UNRESOLVED"):
            with self.subTest(state=state):
                self.registry["state"] = state
                with self.assertRaisesRegex(guard.PublicPreflightBlocked,"ACTIVE_OR_UNRESOLVED_GENERATION"):
                    guard.inspect_one_current_public_intent(self.native.intent_id, self.native.native_row["claim_id"])

    def test_native_record_cannot_swap_claim_digest_or_credential(self):
        from dataclasses import replace
        for field,value in (
            ("digest","a"*64), ("nonce","A"*43),
            ("credential_id","aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"),
            ("claim_id","aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"),
            ("credential_binding","b"*64),
        ):
            with self.subTest(field=field):
                patched = dict(self.native.native_row)
                patched[field] = value
                with patch.object(guard,"read_current_verified_native_intent",
                                  return_value=replace(self.native,native_row=patched)):
                    with self.assertRaises(guard.PublicPreflightBlocked):
                        guard.inspect_one_current_public_intent(self.native.intent_id, self.native.native_row["claim_id"])

    def test_changed_file_after_database_read_denied(self):
        original = self.files[guard.MAILBOX]
        def read_changed(path, **kwargs):
            if path == guard.MAILBOX and len(self.reads) > 9:
                return SimpleNamespace(data=original+b"mutation")
            self.reads.append((path,kwargs))
            return SimpleNamespace(data=self.files[path])
        with patch.object(guard.context,"read_root_file",side_effect=read_changed):
            with self.assertRaisesRegex(guard.PublicPreflightBlocked,"PUBLIC_SOURCE_CHANGED_DURING_READ"):
                guard.inspect_one_current_public_intent(self.native.intent_id, self.native.native_row["claim_id"])

    def test_invalid_root_and_uuid_do_not_read_any_file_or_db(self):
        with patch.object(guard.os,"geteuid",return_value=1000), \
             patch.object(guard,"read_current_verified_native_intent",
                          side_effect=AssertionError("NO_DB")):
            with self.assertRaisesRegex(guard.PublicPreflightBlocked,"ROOT_AND_VALID_INTENT_REQUIRED"):
                guard.inspect_one_current_public_intent(self.native.intent_id, self.native.native_row["claim_id"])
        self.assertEqual(self.reads,[])
        with self.assertRaisesRegex(guard.PublicPreflightBlocked,"ROOT_AND_VALID_INTENT_REQUIRED"):
            guard.inspect_one_current_public_intent("../../../etc/shadow", self.native.native_row["claim_id"])

    def test_underlying_db_error_never_leaks_credentials(self):
        from gpt02_1782_native_canonical_readonly import CanonicalReadBlocked
        with patch.object(guard,"read_current_verified_native_intent",
                          side_effect=CanonicalReadBlocked("SECRET_IN_DRIVER")):
            code, report = command.command(["preflight","--intent",self.native.intent_id,"--claim",self.native.native_row["claim_id"]])
        self.assertEqual(code,2)
        self.assertEqual(report["state"],"READONLY_PREFLIGHT_BLOCKED")
        self.assertNotIn("SECRET_IN_DRIVER",str(report))
        self.assertFalse(report["executionPermitted"])


if __name__=="__main__":
    unittest.main()
