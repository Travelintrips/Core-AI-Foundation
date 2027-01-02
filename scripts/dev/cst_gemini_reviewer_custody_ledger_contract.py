"""Inert source-only contract for independent context and ledger readback.

No signer, operational trust pins, ledger client, socket creation, database
write, credential input, receiver authorization, or runtime entrypoint.
The caller MUST be an independently approved broker and obtain context and
ledger readback from authenticated official services, not caller payloads.
"""
from __future__ import annotations

import base64
import hashlib
import json
import os
import re
from dataclasses import dataclass
from cryptography.exceptions import InvalidSignature
from cst_gemini_reviewer_custody_admission import (
    BINDINGS, MAX_ENVELOPE, MAX_TTL, GrantDenied, canonical, strict_object,
    public_pin, is_hex, verify_grant,
)
from cst_team_onejob_peercred import verify_unix_peer

CONTEXT_DOMAIN=b"CST-DEV-REVIEWER-CUSTODY-CONTEXT-V1\x00"
LEDGER_DOMAIN=b"CST-DEV-REVIEWER-CUSTODY-LEDGER-RESERVATION-V1\x00"
NAMESPACE="cst-dev-gemini-reviewer-custody"
CONTEXT_FIELDS={"version","namespace","binding","issuedAt","expiresAt"}
RECEIPT_FIELDS={"version","namespace","state","reservationId","runId","nonce",
                "grantDigest","committedAt","expiresAt"}
UUID=re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}")

@dataclass(frozen=True)
class ReservationEvidence:
    reservation_id: str
    grant_digest: str
    expires_at: int
    # Never a grant, bearer, delivery authorization or native review receipt.

def deny(reason):
    raise GrantDenied(reason)

def signed_object(raw, *, key, pin, domain, field, fields):
    if type(raw) is not bytes or not 0 < len(raw) <= MAX_ENVELOPE:
        deny("EVIDENCE_SIZE")
    if not is_hex(pin,64) or public_pin(key)!=pin:
        deny("EVIDENCE_TRUST_PIN")
    try:
        e=json.loads(raw.decode("ascii"),object_pairs_hook=strict_object,
                     parse_constant=lambda _:deny("NONFINITE"))
        if type(e) is not dict or set(e)!={field,"signature"} or raw!=canonical(e):
            deny("EVIDENCE_ENVELOPE")
        item=e[field]
        if type(item) is not dict or set(item)!=fields:
            deny("EVIDENCE_FIELDS")
        sig=e["signature"]
        if type(sig) is not str or len(sig)!=88:
            deny("EVIDENCE_SIGNATURE_SHAPE")
        decoded=base64.b64decode(sig,validate=True)
        if len(decoded)!=64 or base64.b64encode(decoded).decode("ascii")!=sig:
            deny("EVIDENCE_SIGNATURE_SHAPE")
        key.verify(decoded,domain+canonical(item))
        return item
    except GrantDenied:
        raise
    except (InvalidSignature,ValueError,TypeError,UnicodeError,RecursionError):
        deny("EVIDENCE_SIGNATURE_OR_ENCODING")

def check_time(start,end,now):
    if any(type(x) is not int for x in (start,end,now)) or not 0<start<=now<end or end-start>MAX_TTL:
        deny("EVIDENCE_TTL")

def verify_reservation_context(*, context_raw, grant_raw,
        context_key, context_pin, grant_key, grant_pin, ledger_pin,
        source_bundle, workflow_artifact, actual_source_sha, actual_workflow_sha,
        connection, now):
    # Independent pins must be provisioned by approved governance, not envelopes.
    if not all(is_hex(pin,64) for pin in (context_pin,grant_pin,ledger_pin)) or len({context_pin,grant_pin,ledger_pin})!=3:
        deny("TRUST_ROLES_NOT_DISTINCT")
    ctx=signed_object(context_raw,key=context_key,pin=context_pin,domain=CONTEXT_DOMAIN,
                      field="context",fields=CONTEXT_FIELDS)
    if type(ctx["version"]) is not int or ctx["version"]!=1 or ctx["namespace"]!=NAMESPACE:
        deny("CONTEXT_SCOPE")
    check_time(ctx["issuedAt"],ctx["expiresAt"],now)
    b=ctx["binding"]
    if type(b) is not dict or set(b)!=BINDINGS:
        deny("CONTEXT_BINDINGS")
    if not is_hex(actual_source_sha,40) or not is_hex(actual_workflow_sha,40) or \
            b["sourceSha"]!=actual_source_sha or b["workflowSha"]!=actual_workflow_sha:
        deny("GIT_BINDING")
    for value,field,limit in ((source_bundle,"sourceBundleSha256",32*1024*1024),
                              (workflow_artifact,"workflowArtifactSha256",1024*1024)):
        if type(value) is not bytes or not 0<len(value)<=limit or hashlib.sha256(value).hexdigest()!=b[field]:
            deny("ARTIFACT_BINDING")
    if (os.geteuid(),os.getegid())!=(b["brokerUid"],b["brokerGid"]):
        deny("BROKER_IDENTITY")
    if not verify_unix_peer(connection,expected_uid=b["receiverUid"],expected_gid=b["receiverGid"]).accepted:
        deny("PEER_IDENTITY")
    grant=verify_grant(grant_raw,trusted_key=grant_key,trusted_pin=grant_pin,expected=b,now=now)
    # Grant cannot outlive context.
    if grant.expires_at>ctx["expiresAt"]:
        deny("GRANT_OUTLIVES_CONTEXT")
    return ctx, grant

def verify_reservation_evidence(*, context_raw, grant_raw, receipt_raw, readback_raw,
        context_key, context_pin, grant_key, grant_pin, ledger_key, ledger_pin,
        source_bundle, workflow_artifact, actual_source_sha, actual_workflow_sha,
        connection, now):
    ctx, grant = verify_reservation_context(
        context_raw=context_raw, grant_raw=grant_raw, context_key=context_key,
        context_pin=context_pin, grant_key=grant_key, grant_pin=grant_pin,
        ledger_pin=ledger_pin, source_bundle=source_bundle,
        workflow_artifact=workflow_artifact, actual_source_sha=actual_source_sha,
        actual_workflow_sha=actual_workflow_sha, connection=connection, now=now)
    b = ctx["binding"]
    receipt=signed_object(receipt_raw,key=ledger_key,pin=ledger_pin,domain=LEDGER_DOMAIN,
                          field="reservation",fields=RECEIPT_FIELDS)
    if type(receipt["version"]) is not int or receipt["version"]!=1 or receipt["namespace"]!=NAMESPACE \
            or receipt["state"]!="RESERVED" or type(receipt["reservationId"]) is not str \
            or UUID.fullmatch(receipt["reservationId"]) is None:
        deny("LEDGER_SCOPE_OR_STATE")
    if receipt["runId"]!=b["runId"] or receipt["nonce"]!=grant.nonce \
            or receipt["grantDigest"]!=grant.digest or type(receipt["expiresAt"]) is not int \
            or receipt["expiresAt"]!=grant.expires_at:
        deny("LEDGER_BINDING")
    committed=receipt["committedAt"]
    if type(committed) is not int or committed<max(ctx["issuedAt"],grant.issued_at) or committed>now:
        deny("LEDGER_COMMIT_TIME")
    # Readback MUST come from the independently authenticated ledger service.
    # Byte match alone is not proof that that service exists or committed.
    if type(readback_raw) is not bytes or readback_raw!=receipt_raw:
        deny("LEDGER_READBACK_MISMATCH")
    return ReservationEvidence(receipt["reservationId"],grant.digest,grant.expires_at)
