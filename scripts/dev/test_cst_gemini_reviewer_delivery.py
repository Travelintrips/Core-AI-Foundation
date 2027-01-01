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

    def test_attempt_type_mismatch_never_reads(self):
        for wrong in (True, False, 1.0, "1", None):
            with self.subTest(wrong=wrong), self.assertRaises(receiver.Denied):
                conn = Wire(frame("AUTHORIZED_ONE_SHOT", attempt=wrong))
                receiver.exchange(conn, meta(), NoRead())

    def test_duplicate_and_nonfinite_json_never_read(self):
        good = json.dumps(frame("AUTHORIZED_ONE_SHOT")).encode()
        for raw in (b'{"status":"DENIED",' + good[1:],
                    good[:-1] + b',"attempt":1}',
                    good[:-1] + b',"extra":{"a":1,"a":2}}',
                    good[:-1] + b',"extra":NaN}'):
            with self.subTest(raw=raw), self.assertRaises(receiver.Denied):
                conn = Wire()
                conn.input = io.BytesIO(raw + b"\n")
                receiver.exchange(conn, meta(), NoRead())

    def test_malformed_final_ack_cannot_report_success(self):
        for wrong in (True, 1.0):
            with self.subTest(wrong=wrong), self.assertRaises(receiver.Denied):
                conn = Wire(frame("AUTHORIZED_ONE_SHOT"),
                            frame("DELIVERY_ACCEPTED", attempt=wrong))
                receiver.exchange(conn, meta(), io.BytesIO(FIXTURE))

    def test_duplicate_config_keys_are_rejected(self):
        for raw in (b'{"receiverUid":1,"receiverUid":2}',
                    b'{"extra":{"a":1,"a":2}}',
                    b'{"extra":[{"a":1,"a":2}]}'):
            with self.subTest(raw=raw), self.assertRaises(receiver.Denied):
                receiver.decode_json(raw)

    def test_noninteger_numeric_and_depth_fail_closed(self):
        for raw in (b'{"a":Infinity}', b'{"a":-Infinity}', b'{"a":1e999}',
                    b'{"a":1.0}', b'{"a":NaN}', b'{"a":[1e999]}',
                    b'{"a":' + b'[' * 1500 + b'0' + b']' * 1500 + b'}',
                    b'{"a":"' + b'x' * receiver.MAX_FRAME + b'"}', b'{"a":'):
            with self.subTest(size=len(raw)), self.assertRaises(receiver.Denied):
                receiver.decode_json(raw)

    def test_recursion_before_duplicate_hook_fails_closed(self):
        raw = b'{"a":' + b'[' * 1000 + b'{"x":1,"x":2}' + b']' * 1000 + b'}'
        with self.assertRaises(receiver.Denied):
            receiver.decode_json(raw)
        with patch.object(receiver.json, "loads", side_effect=RecursionError), \
             self.assertRaisesRegex(receiver.Denied, "JSON_ENCODING_OR_DEPTH"):
            receiver.decode_json(raw)

    def test_combined_size_depth_rejected_before_parser(self):
        raw = b'{"a":' + b'[' * 2200 + b'0' + b']' * 2200 + b'}'
        with patch.object(receiver.json, "loads") as decoder, \
             self.assertRaisesRegex(receiver.Denied, "JSON_SIZE"):
            receiver.decode_json(raw)
        decoder.assert_not_called()

    def test_unknown_missing_and_wrong_string_fields_never_read(self):
        good = frame("AUTHORIZED_ONE_SHOT")
        missing = dict(good); del missing["sourceSha"]
        for item in (missing, dict(good, extra=1), dict(good, runId=123),
                     dict(good, reviewer=["cst-engineering-reviewer"]),
                     dict(good, profile="google:default\u200b")):
            with self.subTest(item=item), self.assertRaises(receiver.Denied):
                receiver.exchange(Wire(item), meta(), NoRead())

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
