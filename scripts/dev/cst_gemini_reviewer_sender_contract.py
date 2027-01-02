"""Inert sender ordering contract; no real transport, secret retrieval or grant.

An approved broker must authenticate the admission and durably reserve the
run/nonce before this ordering can become a production protocol. The fixed
fixture payload is deliberately not a credential; no operational entrypoint.
"""
from cst_gemini_reviewer_delivery import Denied, expect, send_frame

DUMMY_PAYLOAD = b"CST_DUMMY_ONLY_NOT_A_CREDENTIAL"


class FixtureSender:
    def __init__(self):
        self._attempted = False

    def transfer(self, conn, meta, *, read_dummy, clock, deadline):
        # An instance is single-use even after denial; this is NOT a ledger.
        if self._attempted:
            raise Denied("FIXTURE_ALREADY_ATTEMPTED")
        self._attempted = True
        if clock() >= deadline or meta.get("action") != "deliver":
            raise Denied("FIXTURE_SCOPE_OR_TIMEOUT")
        send_frame(conn, meta)
        # A readiness response cannot authorize fetching. Same session only.
        expect(conn, meta, "AUTHORIZED_ONE_SHOT")
        if clock() >= deadline:
            raise Denied("FIXTURE_ADMISSION_EXPIRED")
        payload = read_dummy()
        if type(payload) is not bytes or payload != DUMMY_PAYLOAD:
            raise Denied("FIXTURE_PAYLOAD_ONLY")
        if clock() >= deadline:
            raise Denied("FIXTURE_TRANSFER_EXPIRED")
        conn.sendall(len(payload).to_bytes(4, "big"))
        conn.sendall(payload)
        expect(conn, meta, "DELIVERY_ACCEPTED")
        if clock() >= deadline:
            raise Denied("FIXTURE_ACK_EXPIRED")
        return "CST_DUMMY_ORDERING_PASS_NOT_AUTHORIZATION"
