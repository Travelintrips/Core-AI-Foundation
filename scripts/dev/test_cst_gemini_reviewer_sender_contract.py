"""Ordering fixtures only: no SSH, cloud, grant, actual secret or live ledger."""
import unittest
from pathlib import Path
from unittest.mock import Mock

from cst_gemini_reviewer_delivery import Denied
from cst_gemini_reviewer_sender_contract import FixtureSender, DUMMY_PAYLOAD
from test_cst_gemini_reviewer_delivery import Wire, frame, meta


class SenderOrderingTest(unittest.TestCase):
    def test_denial_and_wrong_binding_never_fetch(self):
        for item in (frame("READY_NO_SECRET"), frame("DENIED"),
                     frame("AUTHORIZED_ONE_SHOT", runId="999"),
                     frame("AUTHORIZED_ONE_SHOT", attempt=True)):
            fetch = Mock(return_value=DUMMY_PAYLOAD)
            with self.subTest(item=item), self.assertRaises(Denied):
                FixtureSender().transfer(Wire(item), meta(), read_dummy=fetch,
                                         clock=lambda: 0, deadline=10)
            fetch.assert_not_called()

    def test_timeout_disconnect_or_expired_admission_never_fetch(self):
        for conn, clock in ((Wire(), lambda: 0),
                            (Wire(frame("AUTHORIZED_ONE_SHOT")), Mock(side_effect=[0, 10]))):
            fetch = Mock(return_value=DUMMY_PAYLOAD)
            with self.assertRaises(Denied):
                FixtureSender().transfer(conn, meta(), read_dummy=fetch,
                                         clock=clock, deadline=10)
            fetch.assert_not_called()
        conn = Wire(); conn.recv = Mock(side_effect=TimeoutError)
        fetch = Mock(return_value=DUMMY_PAYLOAD)
        with self.assertRaises(TimeoutError):
            FixtureSender().transfer(conn, meta(), read_dummy=fetch, clock=lambda: 0, deadline=10)
        fetch.assert_not_called()

    def test_same_session_authorization_before_dummy_and_ack(self):
        conn = Wire(frame("AUTHORIZED_ONE_SHOT"), frame("DELIVERY_ACCEPTED"))
        original = conn.recv; conn.recv = Mock(side_effect=original)
        def fetch():
            self.assertGreater(conn.recv.call_count, 0)
            self.assertEqual(len(conn.output), 1)
            return DUMMY_PAYLOAD
        self.assertEqual(FixtureSender().transfer(conn, meta(), read_dummy=fetch,
                                                 clock=lambda: 0, deadline=10),
                         "CST_DUMMY_ORDERING_PASS_NOT_AUTHORIZATION")
        self.assertEqual(conn.output[1:], [len(DUMMY_PAYLOAD).to_bytes(4, "big"), DUMMY_PAYLOAD])

    def test_bad_final_ack_or_payload_never_reports_success(self):
        for payload, ack in ((DUMMY_PAYLOAD, "DENIED"), (b"not-the-fixture", "DELIVERY_ACCEPTED")):
            with self.assertRaises(Denied):
                FixtureSender().transfer(Wire(frame("AUTHORIZED_ONE_SHOT"), frame(ack)), meta(),
                                         read_dummy=lambda: payload, clock=lambda: 0, deadline=10)

    def test_deadline_during_dummy_fetch_never_sends_payload(self):
        conn = Wire(frame("AUTHORIZED_ONE_SHOT"), frame("DELIVERY_ACCEPTED"))
        fetch = Mock(return_value=DUMMY_PAYLOAD)
        with self.assertRaisesRegex(Denied, "FIXTURE_TRANSFER_EXPIRED"):
            FixtureSender().transfer(conn, meta(), read_dummy=fetch,
                                     clock=Mock(side_effect=[0, 0, 10]), deadline=10)
        fetch.assert_called_once_with()
        self.assertEqual(len(conn.output), 1)
        conn = Wire(frame("AUTHORIZED_ONE_SHOT"))
        with self.assertRaises(TimeoutError):
            FixtureSender().transfer(conn, meta(), read_dummy=Mock(side_effect=TimeoutError),
                                     clock=lambda: 0, deadline=10)
        self.assertEqual(len(conn.output), 1)

    def test_final_ack_expired_and_wrong_ack_never_retry(self):
        for ack, clock in ((frame("DELIVERY_ACCEPTED"), Mock(side_effect=[0, 0, 0, 10])),
                           (frame("DELIVERY_ACCEPTED", attempt=True), lambda: 0)):
            sender = FixtureSender(); fetch = Mock(return_value=DUMMY_PAYLOAD)
            with self.assertRaises(Denied):
                sender.transfer(Wire(frame("AUTHORIZED_ONE_SHOT"), ack), meta(), read_dummy=fetch,
                                clock=clock, deadline=10)
            with self.assertRaises(Denied):
                sender.transfer(Wire(frame("AUTHORIZED_ONE_SHOT"), frame("DELIVERY_ACCEPTED")),
                                meta(), read_dummy=fetch, clock=lambda: 0, deadline=10)
            fetch.assert_called_once_with()

    def test_same_instance_no_retry_after_denial(self):
        sender = FixtureSender(); fetch = Mock(return_value=DUMMY_PAYLOAD)
        with self.assertRaises(Denied):
            sender.transfer(Wire(frame("DENIED")), meta(), read_dummy=fetch, clock=lambda: 0, deadline=10)
        with self.assertRaises(Denied):
            sender.transfer(Wire(frame("AUTHORIZED_ONE_SHOT")), meta(), read_dummy=fetch,
                            clock=lambda: 0, deadline=10)
        fetch.assert_not_called()

    def test_candidate_dispatch_has_no_retrieval_or_oidc(self):
        workflow = (Path(__file__).resolve().parents[2] / ".github/workflows/dev-gemini-reviewer-secret-delivery.yml").read_text()
        for prohibited in ("gcloud secrets versions access", "id-token: write", "${{ secrets.", "google-github-actions/auth", "ssh "):
            self.assertNotIn(prohibited, workflow)
        self.assertIn("CST_REVIEWER_DELIVERY_HOLD", workflow)
        self.assertIn("exit 1", workflow)


if __name__ == "__main__":
    unittest.main()
