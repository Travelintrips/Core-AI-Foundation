"""Source-only authority RPC; lookup must be independently provisioned."""
import base64
import os
import time
from cst_gemini_reviewer_custody_runtime import AuthorityEvidence, DeadlineSocket, MAX_AUTHORITY_REPLY
from cst_gemini_reviewer_custody_admission import GrantDenied, canonical, is_hex
from cst_gemini_reviewer_delivery import read_frame
from cst_team_onejob_peercred import verify_unix_peer

def serve_authority_once(connection, lookup, *, broker_uid, broker_gid, service_uid, service_gid):
    try:
        ids = (broker_uid, broker_gid, service_uid, service_gid)
        if (any(type(n) is not int or not 0 < n <= 60000 for n in ids)
                or broker_uid == service_uid or broker_gid == service_gid
                or (os.geteuid(), os.getegid()) != (service_uid, service_gid)
                or not verify_unix_peer(connection, expected_uid=broker_uid, expected_gid=broker_gid).accepted):
            raise GrantDenied("AUTHORITY_SERVICE_PEER")
        io = DeadlineSocket(connection, time.monotonic() + 10)
        req = read_frame(io)
        if (set(req) != {"runId", "sourceSha", "workflowSha"}
                or type(req["runId"]) is not str or not req["runId"].isascii()
                or not req["runId"].isdigit() or not 0 < len(req["runId"]) <= 20
                or not is_hex(req["sourceSha"], 40) or not is_hex(req["workflowSha"], 40)):
            raise GrantDenied("AUTHORITY_SERVICE_SCOPE")
        evidence = lookup(req["runId"], req["sourceSha"], req["workflowSha"])
        if (type(evidence) is not AuthorityEvidence
                or evidence.actual_source_sha != req["sourceSha"]
                or evidence.actual_workflow_sha != req["workflowSha"]):
            raise GrantDenied("AUTHORITY_SERVICE_BINDING")
        reply = {"actualSourceSha": evidence.actual_source_sha,
                 "actualWorkflowSha": evidence.actual_workflow_sha}
        for field, value, limit in (
            ("context", evidence.context_raw, 8192),
            ("grant", evidence.grant_raw, 8192),
            ("sourceBundle", evidence.source_bundle, 32*1024*1024),
            ("workflowArtifact", evidence.workflow_artifact, 1024*1024)):
            if type(value) is not bytes or not 0 < len(value) <= limit:
                raise GrantDenied("AUTHORITY_SERVICE_ARTIFACT")
            reply[field] = base64.b64encode(value).decode("ascii")
        raw = canonical(reply)
        if not 0 < len(raw) <= MAX_AUTHORITY_REPLY:
            raise GrantDenied("AUTHORITY_SERVICE_SIZE")
        io.sendall(len(raw).to_bytes(4, "big") + raw)
    except Exception:
        raise GrantDenied("AUTHORITY_SERVICE_DENIED") from None
