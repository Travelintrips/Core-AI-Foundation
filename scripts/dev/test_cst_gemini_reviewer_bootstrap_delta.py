"""Fixture-only tests for R64 source delta; no runtime credentials or DB."""
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

from cst_gemini_reviewer_custody_admission import GrantDenied
from cst_gemini_reviewer_custody_ledger_contract import ReservationEvidence
from cst_gemini_reviewer_custody_runtime import AdmissionCoordinator
from cst_gemini_reviewer_authority_lookup import AuthorityLookup
from cst_gemini_reviewer_credential_barrier import BrokerSideHandoff
from cst_gemini_reviewer_evidence_store import ProtectedEvidenceStore, _check, _run_name
from cst_gemini_reviewer_publisher import ArtifactPublisher, EnvelopePublisher
import test_cst_gemini_reviewer_custody_ledger_contract as fixtures


class PublisherDeltaTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.addCleanup(self.unlock_fixture_dirs)
        self.root = Path(self.tmp.name)
        self.ref = ("123", "a"*40, "b"*40)
        self.actual_uid = os.geteuid()
        for name in ("e", "a"):
            (self.root/name).mkdir(mode=0o700)
        self.efd = os.open(self.root/"e", os.O_RDONLY | os.O_DIRECTORY)
        self.afd = os.open(self.root/"a", os.O_RDONLY | os.O_DIRECTORY)
        self.addCleanup(os.close, self.efd)
        self.addCleanup(os.close, self.afd)
        fixture = fixtures.LedgerContractTest()
        fixture.setUp()
        self.args = fixture.make()
        self.reader = Mock(return_value=(fixtures.BUNDLE, fixtures.WORKFLOW, *self.ref[1:]))
        self.artifact = ArtifactPublisher(rootfd=self.afd, owner=1002, authoritative_reader=self.reader)

    def unlock_fixture_dirs(self):
        for folder in ("e", "a"):
            p=Path(self.tmp.name)/folder/_run_name(*self.ref)
            if p.is_dir():
                p.chmod(0o700)

    def ownership(self):
        return patch("cst_gemini_reviewer_publisher._check",
                     side_effect=lambda st, owner, **kw: _check(st, self.actual_uid, **kw))

    def lookup(self, *, grant=None, reader=None):
        pair = (self.args["context_raw"], grant if grant is not None else self.args["grant_raw"])
        return AuthorityLookup(lambda *ref: pair, reader or self.reader, lambda: fixtures.NOW,
            **{k:self.args[k] for k in ("context_key","context_pin","grant_key","grant_pin","ledger_pin")})

    def test_distinct_publishers_and_real_fd_readback(self):
        with self.ownership(), patch("cst_gemini_reviewer_publisher.os.geteuid", return_value=1002):
            self.artifact.publish(*self.ref)
        with patch("cst_gemini_reviewer_evidence_store._check",
                   side_effect=lambda st,owner,**kw: _check(st,self.actual_uid,**kw)):
            artifact_store=ProtectedEvidenceStore(envelope_fd=self.efd,envelope_owner=1001,
                                         artifact_fd=self.afd,artifact_owner=1002)
        publisher = EnvelopePublisher(rootfd=self.efd, owner=1001,
                                      lookup=self.lookup(reader=artifact_store.read_artifacts))
        with self.ownership(), patch("cst_gemini_reviewer_publisher.os.geteuid", return_value=1001), \
             patch("cst_gemini_reviewer_evidence_store._check",
                   side_effect=lambda st,owner,**kw: _check(st,self.actual_uid,**kw)):
            publisher.publish(*self.ref)
            with self.assertRaises(GrantDenied):
                publisher.publish(*self.ref)
        with patch("cst_gemini_reviewer_evidence_store._check",
                   side_effect=lambda st,owner,**kw: _check(st,self.actual_uid,**kw)):
            store=ProtectedEvidenceStore(envelope_fd=self.efd,envelope_owner=1001,
                                         artifact_fd=self.afd,artifact_owner=1002)
            self.assertEqual(store.read_envelopes(*self.ref),
                             (self.args["context_raw"],self.args["grant_raw"]))
            self.assertEqual(store.read_artifacts(*self.ref)[0], fixtures.BUNDLE)
        self.assertEqual((self.root/"e"/_run_name(*self.ref)/"grant.json").stat().st_mode & 0o777,0o440)
        self.assertEqual((self.root/"a"/_run_name(*self.ref)).stat().st_mode & 0o777,0o550)

    def test_wrong_publisher_identity_never_calls_reader(self):
        with self.ownership(), patch("cst_gemini_reviewer_publisher.os.geteuid", return_value=1009):
            with self.assertRaises(GrantDenied):
                self.artifact.publish(*self.ref)
        self.reader.assert_not_called()
        self.assertFalse((self.root/"a"/_run_name(*self.ref)).exists())

    def test_invalid_signature_never_publishes(self):
        publisher=EnvelopePublisher(rootfd=self.efd,owner=1001,lookup=self.lookup(grant=b"invalid"))
        with self.ownership(), patch("cst_gemini_reviewer_publisher.os.geteuid", return_value=1001):
            with self.assertRaises(GrantDenied):
                publisher.publish(*self.ref)
        self.assertFalse((self.root/"e"/_run_name(*self.ref)).exists())

    def test_wrong_actual_artifact_identity_denied(self):
        self.reader.return_value=(fixtures.BUNDLE, fixtures.WORKFLOW, "f"*40, self.ref[2])
        with self.ownership(), patch("cst_gemini_reviewer_publisher.os.geteuid", return_value=1002):
            with self.assertRaises(GrantDenied):
                self.artifact.publish(*self.ref)
        self.assertFalse((self.root/"a"/_run_name(*self.ref)).exists())

    def test_existing_run_is_never_replaced(self):
        existing=self.root/"a"/_run_name(*self.ref)
        existing.mkdir()
        (existing/"sentinel").write_bytes(b"preserve")
        with self.ownership(), patch("cst_gemini_reviewer_publisher.os.geteuid", return_value=1002):
            with self.assertRaises(GrantDenied):
                self.artifact.publish(*self.ref)
        self.assertEqual((existing/"sentinel").read_bytes(), b"preserve")
        self.assertFalse((existing/"identity.json").exists())

    def test_partial_publication_is_not_retried(self):
        with self.ownership(), patch("cst_gemini_reviewer_publisher.os.geteuid", return_value=1002):
            with patch("cst_gemini_reviewer_publisher.os.write", side_effect=OSError):
                with self.assertRaises(GrantDenied):
                    self.artifact.publish(*self.ref)
            self.assertTrue((self.root/"a"/_run_name(*self.ref)).exists())
            with self.assertRaises(GrantDenied):
                self.artifact.publish(*self.ref)


class BrokerHandoffDeltaTest(unittest.TestCase):
    def setUp(self):
        self.coordinator = object.__new__(AdmissionCoordinator)
        self.coordinator._broker=(1001,1001)
        self.coordinator._receiver=(1002,1002)
        self.coordinator._reader=object()
        self.evidence=ReservationEvidence("123e4567-e89b-42d3-a456-426614174000", "a"*64, 300)
        self.secret=bytearray(b"fixture_value_NOT_A_REAL_KEY")
        self.fetch=Mock(return_value=self.secret)
        self.sink=Mock()
        self.handoff=BrokerSideHandoff(coordinator=self.coordinator,
                                       fetch_protected=self.fetch, sink_protected=self.sink)
        self.connection=object()
        self.meta={"action":"deliver"}

    def test_success_order_and_wipe(self):
        events=[]
        def prepare(*args):
            events.append("reserved"); return self.evidence
        def recheck(*args): events.append("checked")
        def fetch(*args): events.append("fetch"); return self.secret
        def sink(e, buf):
            events.append("sink"); self.assertIs(e,self.evidence)
            self.assertEqual(buf,bytearray(b"fixture_value_NOT_A_REAL_KEY"))
        self.handoff=BrokerSideHandoff(coordinator=self.coordinator,
            fetch_protected=fetch,sink_protected=sink)
        with patch("cst_gemini_reviewer_credential_barrier.prepare",side_effect=prepare), \
             patch("cst_gemini_reviewer_credential_barrier._check_live_delivery",side_effect=recheck):
            self.assertIsNone(self.handoff.handoff(self.connection,self.meta))
        self.assertEqual(events,["reserved","checked","fetch","checked","sink"])
        self.assertTrue(all(x==0 for x in self.secret))

    def test_reservation_denial_no_fetch(self):
        with patch("cst_gemini_reviewer_credential_barrier.prepare",side_effect=GrantDenied("DENIED")):
            with self.assertRaises(GrantDenied):
                self.handoff.handoff(self.connection,self.meta)
        self.fetch.assert_not_called()
        self.sink.assert_not_called()

    def test_expired_before_fetch_no_fetch(self):
        with patch("cst_gemini_reviewer_credential_barrier.prepare",return_value=self.evidence), \
             patch("cst_gemini_reviewer_credential_barrier._check_live_delivery",side_effect=GrantDenied("EXPIRED")):
            with self.assertRaises(GrantDenied):
                self.handoff.handoff(self.connection,self.meta)
        self.fetch.assert_not_called()

    def test_disconnect_after_fetch_wipes_and_never_sinks(self):
        with patch("cst_gemini_reviewer_credential_barrier.prepare",return_value=self.evidence), \
             patch("cst_gemini_reviewer_credential_barrier._check_live_delivery",
                   side_effect=[None,GrantDenied("DISCONNECTED")]):
            with self.assertRaises(GrantDenied):
                self.handoff.handoff(self.connection,self.meta)
        self.fetch.assert_called_once()
        self.sink.assert_not_called()
        self.assertTrue(all(x==0 for x in self.secret))

    def test_sink_error_redacted_no_retry_and_wipe(self):
        self.sink.side_effect=GrantDenied("fixture_sensitive_backend_detail")
        with patch("cst_gemini_reviewer_credential_barrier.prepare",return_value=self.evidence), \
             patch("cst_gemini_reviewer_credential_barrier._check_live_delivery"):
            with self.assertRaisesRegex(GrantDenied,"^CREDENTIAL_SINK_DENIED$"):
                self.handoff.handoff(self.connection,self.meta)
        self.sink.assert_called_once()
        self.assertTrue(all(x==0 for x in self.secret))

    def test_invalid_buffer_wiped_no_sink(self):
        self.secret[:]=b"wrong format"
        with patch("cst_gemini_reviewer_credential_barrier.prepare",return_value=self.evidence), \
             patch("cst_gemini_reviewer_credential_barrier._check_live_delivery"):
            with self.assertRaises(GrantDenied):
                self.handoff.handoff(self.connection,self.meta)
        self.sink.assert_not_called()
        self.assertTrue(all(x==0 for x in self.secret))

    def test_real_boundary_peer_and_db_clock(self):
        from cst_gemini_reviewer_credential_barrier import _check_live_delivery
        with patch("cst_gemini_reviewer_credential_barrier.os.geteuid",return_value=1001), \
             patch("cst_gemini_reviewer_credential_barrier.os.getegid",return_value=1001), \
             patch("cst_gemini_reviewer_credential_barrier.verify_unix_peer",
                   return_value=Mock(accepted=True)), \
             patch("cst_gemini_reviewer_credential_barrier._session_live"), \
             patch("cst_gemini_reviewer_credential_barrier._role_and_clock",return_value=300):
            with self.assertRaisesRegex(GrantDenied,"^CREDENTIAL_EXPIRED$"):
                _check_live_delivery(self.connection,self.coordinator,self.evidence)

    def test_fetch_error_redacted_no_sink(self):
        self.fetch.side_effect=GrantDenied("fixture_sensitive_backend_detail")
        with patch("cst_gemini_reviewer_credential_barrier.prepare",return_value=self.evidence), \
             patch("cst_gemini_reviewer_credential_barrier._check_live_delivery"):
            with self.assertRaisesRegex(GrantDenied,"^CREDENTIAL_FETCH_DENIED$"):
                self.handoff.handoff(self.connection,self.meta)
        self.sink.assert_not_called()
