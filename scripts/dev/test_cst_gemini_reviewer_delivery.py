"""Source-only tests; fixtures are never live credentials."""
import io
import json
import socket
import unittest
from unittest.mock import MagicMock, patch

import cst_gemini_reviewer_delivery as receiver
from cst_team_onejob_peercred import PeerVerdict, verify_unix_peer

SRC = "a" * 40
WF = "b" * 40
FIXTURE = b"dummycredential_fixture_value"

class NoRead:
    def read(self, *_args):
        raise AssertionError("stdin accessed before broker authorization")

class Wire:
    def __init__(self, *frames):
        self.input = io.BytesIO(b"".join(json.dumps(f).encode() + b"\n" for f in frames))
        self.output = []
    def recv(self, n):
        return self.input.read(n)
    def sendall(self, data):
        self.output.append(data)

def meta(action="deliver"):
    return receiver.parse_command(f"{action} 123 1 {SRC} {WF}")

def frame(status, **changes):
    payload = {k: v for k,v in meta().items() if k not in ("action", "environment")}
    payload.update(status=status, **changes)
    return payload

class DeliveryTest(unittest.TestCase):
    def test_valid_metadata(self):
        self.assertEqual(meta()["reviewer"], "cst-engineering-reviewer")
        self.assertEqual(meta()["profile"], "google:default")
        self.assertEqual(meta()["environment"], "development")

    def test_command_fail_closed(self):
        for cmd in ("", f"deliver 123 2 {SRC} {WF}", f"deliver 0 1 {SRC} {WF}",
                    f"deliver 123 1 {SRC} {WF} ;id", f"install 123 1 {SRC} {WF}",
                    f"deliver 123 1 {'A'*40} {WF}", f"deliver 123 1 {SRC} short"):
            with self.subTest(cmd=cmd), self.assertRaises(receiver.Denied):
                receiver.parse_command(cmd)

    def test_preflight_never_reads(self):
        conn = Wire(frame("READY_NO_SECRET"))
        self.assertEqual(receiver.exchange(conn, meta("preflight"), NoRead()),
                         "CST_REVIEWER_DELIVERY_READY")
        self.assertEqual(len(conn.output), 1)

    def test_authorization_wrong_or_absent_never_reads(self):
        for frames in ((), (frame("DENIED"),), (frame("AUTHORIZED_ONE_SHOT", runId="124"),),
                       (frame("AUTHORIZED_ONE_SHOT", sourceSha="c"*40),),
                       (frame("AUTHORIZED_ONE_SHOT", workflowSha="c"*40),),
                       (frame("AUTHORIZED_ONE_SHOT", reviewer="main"),),
                       (frame("AUTHORIZED_ONE_SHOT", attempt=2),),
                       (frame("AUTHORIZED_ONE_SHOT", profile="google:other"),)):
            with self.subTest(frames=frames):
                conn = Wire(*frames)
                with self.assertRaises(receiver.Denied):
                    receiver.exchange(conn, meta(), NoRead())
                self.assertEqual(len(conn.output), 1)

    def test_valid_dummy_delivery_not_e2e(self):
        conn = Wire(frame("AUTHORIZED_ONE_SHOT"), frame("DELIVERY_ACCEPTED"))
        self.assertEqual(receiver.exchange(conn, meta(), io.BytesIO(FIXTURE+b"\n")),
                         "CST_REVIEWER_DELIVERY_ACCEPTED_NOT_E2E")
        self.assertEqual(conn.output[1:], [len(FIXTURE).to_bytes(4, "big"), FIXTURE])

    def test_ack_wrong_is_not_success(self):
        conn = Wire(frame("AUTHORIZED_ONE_SHOT"), frame("DELIVERY_ACCEPTED", runId="999"))
        with self.assertRaises(receiver.Denied):
            receiver.exchange(conn, meta(), io.BytesIO(FIXTURE))

    def test_bad_payload(self):
        for data in (b"", b"x"*19, b"x"*257, b"x"*20+b"\n\n", b"x"*20+b" ",
                     b"x"*20+b"\x00", b"x"*20+b"\xff"):
            with self.subTest(length=len(data)), self.assertRaises(receiver.Denied):
                receiver.read_key(io.BytesIO(data))

    def test_oversize_broker_frame(self):
        conn = Wire()
        conn.input = io.BytesIO(b"x"*(receiver.MAX_FRAME+2))
        with self.assertRaises(receiver.Denied):
            receiver.read_frame(conn)

    def test_wrong_peer_blocks_before_exchange(self):
        config = dict(receiverUid=1001, receiverGid=1001, brokerUid=1002, brokerGid=1002)
        with patch.object(receiver, "load_config", return_value=config), \
             patch.object(receiver.socket, "socket", return_value=MagicMock()), \
             patch.object(receiver, "verify_unix_peer", return_value=PeerVerdict(False,"fixture")), \
             patch.object(receiver, "exchange") as exchange:
            with self.assertRaises(receiver.Denied):
                receiver.run(f"deliver 123 1 {SRC} {WF}", NoRead())
            exchange.assert_not_called()

    def test_real_linux_kernel_wrong_peer(self):
        import os
        a, b = socket.socketpair()
        with a, b:
            wrong_uid = 60000 if os.getuid() != 60000 else 59999
            self.assertFalse(verify_unix_peer(a, expected_uid=wrong_uid, expected_gid=60000).accepted)

if __name__ == "__main__":
    unittest.main()
