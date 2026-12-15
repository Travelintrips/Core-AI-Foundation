"""Synthetic peers over anonymous local socket pairs. No live service or trust."""
import json
import socket
import threading
import unittest
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack
from unittest.mock import patch

import issue1947_release_readback as readback
from issue1947_dev_release_authorization import ReleaseGrantDenied
from issue1947_release_readback import verify_via_local_channels
from test_issue1947_release_receipts import OWNER, STAGE, ReceiptFixture, digest, encode


class ReadbackTests(ReceiptFixture, unittest.TestCase):
    def exercise(self, *, packet=None, reject=False, respond=None, keep_open=False):
        evidence = self.packet() if packet is None else packet
        evidence = {k: v for k, v in evidence.items() if k != "read_current"}
        finished = threading.Event()
        self.requests = []

        def peer(kind, sock):
            with sock:
                sock.settimeout(4)
                raw = bytearray()
                while chunk := sock.recv(128):
                    raw.extend(chunk)
                    self.assertLessEqual(len(raw), 512)
                if not raw:
                    return
                self.requests.append(kind)
                request = json.loads(raw)
                nonce = request["nonce"]
                sha = digest(self.data[kind])
                self.assertRegex(nonce, "^[a-f0-9]{64}$")
                self.assertEqual(raw, encode(dict(operation="CST_DEV_ISSUE1947_READ_CURRENT_V1",
                                                  purpose=kind, nonce=nonce, receipt_sha256=sha)))
                signed = self.read(kind, sha, nonce)
                body = signed.signature + signed.payload
                if respond:
                    body = respond(kind, body)
                if body:
                    sock.sendall(body[:11])
                    sock.sendall(body[11:])
                if keep_open:
                    self.assertTrue(finished.wait(3))

        with ThreadPoolExecutor(max_workers=2) as pool:
            stage, stage_peer = socket.socketpair()
            owner, owner_peer = socket.socketpair()
            peers = [pool.submit(peer, STAGE, stage_peer), pool.submit(peer, OWNER, owner_peer)]
            result = None
            try:
                args = dict(evidence, stage2_socket=stage, owner_socket=owner)
                if reject:
                    with self.assertRaises(ReleaseGrantDenied) as denied:
                        verify_via_local_channels(**args)
                    self.assertNotIn("private diagnostic", str(denied.exception))
                else:
                    result = verify_via_local_channels(**args)
            finally:
                finished.set()
                self.assertEqual((stage.fileno(), owner.fileno()), (-1, -1))
                for future in peers:
                    future.result()
        return result

    def test_separate_single_read_channels_and_no_authority(self):
        result = self.exercise()
        self.assertEqual(self.requests, [STAGE, OWNER])
        self.assertNotEqual(self.calls[0][2], self.calls[1][2])
        self.assertEqual(result["scope"], "DEV_RELEASE_RECEIPT_COMPARISON_ONLY")
        self.assertIs(result["owner_readback_matches"], True)
        self.assertIs(result["stage2_readback_matches"], True)
        for field in ("receipt_consumed", "release_authorized", "deployment_authorized",
                      "worker_authorized", "prod_authorized"):
            self.assertIs(result[field], False)

    def test_no_request_for_invalid_grant_review_or_bundle(self):
        packet = self.packet()
        for field in ("grant_signature", "review_signature"):
            self.exercise(packet=packet | {field: "invalid"}, reject=True)
            self.assertEqual(self.requests, [])
        self.bundle.write_bytes(b"wrong package")
        self.exercise(packet=packet, reject=True)
        self.assertEqual(self.requests, [])

    def test_wrong_stage_decision_stops_before_owner(self):
        packet = self.packet(stage=dict(decision="APPROVED_DESIGN_ONLY"))
        self.exercise(packet=packet, reject=True)
        self.assertEqual(self.requests, [STAGE])

    def test_owner_must_reference_the_same_stage_receipt(self):
        packet = self.packet(owner=dict(stage2_receipt_sha256="f"*64))
        self.exercise(packet=packet, reject=True)
        self.assertEqual(self.requests, [STAGE, OWNER])

    def test_empty_short_oversized_duplicate_and_changed_responses(self):
        for change in (lambda _: b"", lambda _: b"private diagnostic", lambda b: b[:64],
                       lambda b: b[:-1], lambda b: b + b, lambda b: b + b" ",
                       lambda _: bytes(4161), lambda b: bytes(64) + b[64:]):
            with self.subTest(change=change):
                self.exercise(reject=True, respond=lambda kind, body: change(body))
                self.assertEqual(self.requests, [STAGE])

    def test_wrong_signing_channel_or_spent_receipt(self):
        for target in (STAGE, OWNER):
            for options in (dict(channel="reviewer"), dict(state="SPENT")):
                def invalid(kind, body):
                    if kind != target:
                        return body
                    alternate = self.read(*self.calls[-1], **options)
                    return alternate.signature + alternate.payload

                self.exercise(reject=True, respond=invalid)
                self.assertEqual(self.requests, [STAGE] if target == STAGE else [STAGE, OWNER])

    def test_captured_response_fails_on_new_connection(self):
        cache = {}
        packet = self.packet()
        self.exercise(packet=packet, respond=lambda k, b: cache.setdefault(k, b))
        self.exercise(packet=packet, reject=True, respond=lambda k, b: cache[k])
        self.assertEqual(self.requests, [STAGE])

    def test_valid_message_without_eof_times_out(self):
        with patch.object(readback, "_READ_SECONDS", 0.5):
            self.exercise(reject=True, keep_open=True)
        self.assertEqual(self.requests, [STAGE])

    def test_transport_failure_closes_both_without_forwarding_diagnostics(self):
        with patch.object(socket.socket, "sendall", side_effect=OSError("private diagnostic")):
            self.exercise(reject=True)
        self.assertEqual(self.requests, [])

    def test_deadline_cannot_restart_for_owner(self):
        deadlines = []
        exchange = readback._exchange
        with patch.object(readback, "time") as clock:
            clock.monotonic.return_value = 20

            def timed(channel, kind, sha, nonce, deadline):
                deadlines.append(deadline)
                result = exchange(channel, kind, sha, nonce, deadline)
                # Advance only after Stage 2 has finished writing and closed.
                if kind == STAGE:
                    clock.monotonic.return_value = 24
                return result

            with patch.object(readback, "_exchange", side_effect=timed):
                self.exercise()
        self.assertEqual(self.requests, [STAGE, OWNER])
        self.assertEqual(deadlines, [25, 25])

    def test_reject_missing_unconnected_datagram_or_aliased_sockets(self):
        for case in ("missing", "unconnected", "datagram", "same", "dup", "closed", "override"):
            with self.subTest(case=case), ExitStack() as stack:
                stage, peer = socket.socketpair()
                stack.enter_context(peer)
                stack.enter_context(stage)
                if case == "missing":
                    owner = None
                elif case in ("dup", "same"):
                    owner = stage.dup() if case == "dup" else stage
                else:
                    mode = socket.SOCK_DGRAM if case == "datagram" else socket.SOCK_STREAM
                    owner, other = socket.socketpair(type=mode)
                    stack.enter_context(other)
                    if case == "closed":
                        owner.close()
                    if case == "unconnected":
                        stack.enter_context(patch.object(socket.socket, "getpeername",
                                                        side_effect=["", OSError("unconnected")]))
                if owner is not None:
                    stack.enter_context(owner)
                packet = self.packet()
                if case != "override":
                    del packet["read_current"]
                with self.assertRaises(ReleaseGrantDenied):
                    verify_via_local_channels(stage2_socket=stage, owner_socket=owner, **packet)
                self.assertEqual(stage.fileno(), -1)
                if owner is not None:
                    self.assertEqual(owner.fileno(), -1)
                self.assertEqual(peer.recv(1), b"")
                self.assertEqual(self.calls, [])
