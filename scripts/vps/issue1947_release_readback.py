"""Read-only client for the proposed Issue #1947 DEV receipt channels.

The trusted host supplies two dedicated, already connected Linux Unix streams
and independent trust pins. It must authenticate each peer before handoff.
No service discovery, connection setup, signing, storage or activation here.

Each peer gets one compact ASCII JSON request (sorted keys), followed by EOF.
Only for a current, unspent release receipt may it reply with a raw 64-byte
Ed25519 signature followed by the exact canonical receipt bytes and EOF.
Signature input is the compact JSON array [READBACK, purpose, receipt_sha256,
nonce, "CURRENT_UNSPENT"] defined by issue1947_release_receipts. On absence
or refusal the peer closes without returning a receipt. No other operation.
"""
import json
import os
import socket
import time
from contextlib import ExitStack

from issue1947_dev_release_authorization import ReleaseGrantDenied
from issue1947_release_receipts import OWNER, STAGE2, SignedReadback, verify_release_receipts

_MAX_REPLY = 64 + 4096
_READ_SECONDS = 5.0


def _require(condition):
    if not condition:
        raise ReleaseGrantDenied("ISSUE1947_READBACK_CHANNEL_DENIED")


def _remaining(deadline):
    seconds = deadline - time.monotonic()
    _require(seconds > 0)
    return seconds


def _exchange(channel, purpose, digest, nonce, deadline):
    request = dict(operation="CST_DEV_ISSUE1947_READ_CURRENT_V1", purpose=purpose,
                   receipt_sha256=digest, nonce=nonce)
    channel.settimeout(_remaining(deadline))
    channel.sendall(json.dumps(request, sort_keys=True, separators=(",", ":")).encode("ascii"))
    channel.shutdown(socket.SHUT_WR)
    reply = bytearray()
    while True:
        channel.settimeout(_remaining(deadline))
        chunk = channel.recv(_MAX_REPLY + 1 - len(reply))
        if not chunk:
            break
        reply.extend(chunk)
        _require(len(reply) <= _MAX_REPLY)
    _remaining(deadline)
    _require(len(reply) > 64)
    return SignedReadback(payload=bytes(reply[64:]), signature=bytes(reply[:64]))


def verify_via_local_channels(*, stage2_socket, owner_socket, **evidence):
    """Take ownership of both streams. Only return the #2012 comparison result.

    Supply the same independent evidence as verify_release_receipts, excluding
    read_current. That verifier checks the grant and review before the first
    request, validates Stage 2 before the Owner read, and checks both signatures.
    A match cannot authorize a release or consume either receipt.
    """
    try:
        with ExitStack() as stack:
            channels = (stage2_socket, owner_socket)
            for stream in channels:
                if type(stream) is socket.socket:
                    stack.enter_context(stream)
            _require("read_current" not in evidence)
            for stream in channels:
                _require(type(stream) is socket.socket and
                         stream.getsockopt(socket.SOL_SOCKET, socket.SO_DOMAIN) == socket.AF_UNIX and
                         stream.getsockopt(socket.SOL_SOCKET, socket.SO_TYPE) == socket.SOCK_STREAM)
                stream.getpeername()  # Reject an unconnected descriptor before either request.
            stage_stat, owner_stat = (os.fstat(s.fileno()) for s in channels)
            _require(not os.path.samestat(stage_stat, owner_stat))

            # One deadline for both channels, starting only after source verification.
            pending = iter(((STAGE2, stage2_socket), (OWNER, owner_socket)))
            deadline = None

            def read_current(purpose, digest, nonce):
                nonlocal deadline
                expected, channel = next(pending)
                _require(purpose == expected)
                if deadline is None:
                    deadline = time.monotonic() + _READ_SECONDS
                return _exchange(channel, purpose, digest, nonce, deadline)

            return verify_release_receipts(read_current=read_current, **evidence)
    except OSError:
        raise ReleaseGrantDenied("ISSUE1947_READBACK_CHANNEL_UNAVAILABLE") from None
