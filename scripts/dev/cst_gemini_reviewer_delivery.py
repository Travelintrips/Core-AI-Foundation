"""PR #2089 DEV-only, source candidate: narrow SSH-to-local-broker delivery.

No secret file, provider call, gateway configuration, review receipt or release.
A separately authorized, independently verified broker must exist before use.
"""
from __future__ import annotations

import json
import os
import re
import socket
import stat
import sys

from cst_team_onejob_peercred import verify_unix_peer

CONFIG = "/etc/cst-reviewer-dev/delivery.json"
SOCKET = "/run/cst-reviewer-dev/credential.sock"
MAX_KEY = 256
MAX_FRAME = 4096
COMMAND = re.compile(r"(preflight|deliver) ([1-9][0-9]{0,19}) (1) ([a-f0-9]{40}) ([a-f0-9]{40})\Z")
REVIEWER = "cst-engineering-reviewer"
PROFILE = "google:default"


class Denied(Exception):
    pass


def strict_object(items):
    result = {}
    for key, value in items:
        if key in result:
            raise Denied("DUPLICATE_JSON_FIELD")
        result[key] = value
    return result


def reject_constant(_value):
    raise Denied("NONFINITE_JSON_VALUE")


def reject_float(_value):
    # Both wire schemas are flat and permit integer numbers only.
    raise Denied("NONINTEGER_JSON_VALUE")


def decode_json(raw):
    if len(raw) > MAX_FRAME:
        raise Denied("JSON_SIZE")
    try:
        value = json.loads(raw, object_pairs_hook=strict_object,
                           parse_constant=reject_constant, parse_float=reject_float)
    except (ValueError, UnicodeError, RecursionError):
        raise Denied("JSON_ENCODING_OR_DEPTH") from None
    if type(value) is not dict or any(type(item) not in (str, int) for item in value.values()):
        raise Denied("JSON_FLAT_SCHEMA")
    return value


def parse_command(command: str) -> dict:
    match = COMMAND.fullmatch(command)
    if not match:
        raise Denied("COMMAND_SCOPE")
    action, run_id, attempt, source_sha, workflow_sha = match.groups()
    return dict(action=action, runId=run_id, attempt=int(attempt),
                sourceSha=source_sha, workflowSha=workflow_sha,
                reviewer=REVIEWER, profile=PROFILE, environment="development")


def load_config() -> dict:
    fd = os.open(CONFIG, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC)
    with os.fdopen(fd, "rb") as f:
        st = os.fstat(f.fileno())
        if not stat.S_ISREG(st.st_mode) or st.st_uid != 0 or st.st_nlink != 1 or st.st_mode & 0o022:
            raise Denied("CONFIG_CUSTODY")
        raw = f.read(MAX_FRAME + 1)
    if len(raw) > MAX_FRAME:
        raise Denied("CONFIG_SIZE")
    config = decode_json(raw)
    if not isinstance(config, dict) or set(config) != {"receiverUid", "receiverGid", "brokerUid", "brokerGid"}:
        raise Denied("CONFIG_SCOPE")
    for n in config.values():
        if type(n) is not int or not 0 < n <= 60000:
            raise Denied("CONFIG_IDENTITY")
    if config["receiverUid"] == config["brokerUid"] or config["receiverGid"] == config["brokerGid"]:
        raise Denied("DISTINCT_IDENTITIES")
    if (os.geteuid(), os.getegid()) != (config["receiverUid"], config["receiverGid"]):
        raise Denied("RECEIVER_IDENTITY")
    return config


def send_frame(conn: socket.socket, payload: dict) -> None:
    data = json.dumps(payload, separators=(",", ":"), sort_keys=True).encode()
    if len(data) > MAX_FRAME:
        raise Denied("FRAME_SIZE")
    conn.sendall(data + b"\n")


def read_frame(conn: socket.socket) -> dict:
    out = bytearray()
    while len(out) <= MAX_FRAME:
        byte = conn.recv(1)
        if not byte:
            raise Denied("BROKER_DISCONNECTED")
        if byte == b"\n":
            value = decode_json(out)
            if not isinstance(value, dict):
                raise Denied("FRAME_SHAPE")
            return value
        out.extend(byte)
    raise Denied("FRAME_SIZE")


def expect(conn: socket.socket, meta: dict, status: str) -> None:
    actual = read_frame(conn)
    expected = {"status": status, "runId": meta["runId"],
                "attempt": meta["attempt"], "sourceSha": meta["sourceSha"],
                "workflowSha": meta["workflowSha"], "reviewer": REVIEWER,
                "profile": PROFILE}
    if actual.keys() != expected.keys() or any(
            type(actual[key]) is not type(value) or actual[key] != value
            for key, value in expected.items()):
        raise Denied("BROKER_AUTHORIZATION_OR_ACK")


def read_key(stream) -> bytes:
    data = stream.read(MAX_KEY + 2)
    if data.endswith(b"\n"):
        data = data[:-1]
    if not 20 <= len(data) <= MAX_KEY or re.fullmatch(rb"[A-Za-z0-9_-]+", data) is None:
        raise Denied("CREDENTIAL_FORMAT")
    return data


def exchange(conn: socket.socket, meta: dict, stream) -> str:
    # The broker, not the SSH sender, owns the verified one-shot grant and replay fence.
    send_frame(conn, meta)
    if meta["action"] == "preflight":
        expect(conn, meta, "READY_NO_SECRET")
        return "CST_REVIEWER_DELIVERY_READY"
    expect(conn, meta, "AUTHORIZED_ONE_SHOT")
    key = read_key(stream)  # never read from stdin before authenticated broker admission
    conn.sendall(len(key).to_bytes(4, "big"))
    conn.sendall(key)
    del key
    expect(conn, meta, "DELIVERY_ACCEPTED")
    return "CST_REVIEWER_DELIVERY_ACCEPTED_NOT_E2E"


def run(command: str, stream) -> str:
    meta = parse_command(command)
    config = load_config()
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as conn:
        conn.settimeout(10)
        conn.connect(SOCKET)
        peer = verify_unix_peer(conn, expected_uid=config["brokerUid"], expected_gid=config["brokerGid"])
        if not peer.accepted:
            raise Denied("BROKER_PEER_IDENTITY")
        return exchange(conn, meta, stream)


def main() -> int:
    try:
        # Installed through an independently reviewed forced-command; no shell arguments.
        if len(sys.argv) != 1:
            raise Denied("ARGUMENTS")
        print(run(os.environ.get("SSH_ORIGINAL_COMMAND", ""), sys.stdin.buffer))
        return 0
    except (Denied, OSError, ValueError, TypeError, KeyError, RecursionError):
        # Deliberately omit exception details, raw broker responses, and credential bytes.
        print("CST_REVIEWER_DELIVERY_DENIED", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
