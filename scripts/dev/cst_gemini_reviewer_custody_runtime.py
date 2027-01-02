"""DEV broker admission orchestration candidate; no credential delivery or startup.

Dependencies must be constructed by the independently authorized service
from service-owned authority/DB configuration, never from a wire request.
This module does not install a listener, load keys, grant roles, or clear HOLD.
"""
from dataclasses import dataclass
import base64
import json
import socket
import os
import select
import time

from cst_gemini_reviewer_custody_admission import GrantDenied, is_hex, public_pin, strict_object, canonical
from cst_gemini_reviewer_custody_ledger_contract import (
    verify_reservation_context, verify_reservation_evidence,
)
from cst_gemini_reviewer_custody_repository import (
    reserve_verified_context, _role_and_clock, WRITER, READER,
)
from cst_gemini_reviewer_delivery import parse_command, read_frame, send_frame
from cst_gemini_reviewer_enrollment import EnrollmentGate
from cst_team_onejob_peercred import verify_unix_peer

LEDGER_SOCKET = "/run/cst-reviewer-dev/ledger.sock"
AUTHORITY_SOCKET = "/run/cst-reviewer-dev/authority.sock"
MAX_AUTHORITY_REPLY = 46 * 1024 * 1024


class DeadlineSocket:
    """Monotonic bound across the whole frame, not one timeout per byte."""
    def __init__(self, conn, deadline):
        self.conn=conn
        self.deadline=deadline

    def _bound(self):
        remaining=self.deadline-time.monotonic()
        if remaining<=0:
            raise GrantDenied("LEDGER_RPC_DEADLINE")
        self.conn.settimeout(remaining)

    def recv(self,n):
        self._bound()
        return self.conn.recv(n)

    def sendall(self,data):
        self._bound()
        self.conn.sendall(data)


def _session_live(connection):
    # A receiver must wait for admission; no pre-admission payload is allowed.
    # Do not read or consume any bytes here.
    try:
        if not isinstance(connection,socket.socket) or connection.family!=socket.AF_UNIX:
            raise GrantDenied("RUNTIME_SESSION_SCOPE")
        poll=select.poll()
        mask=select.POLLIN|select.POLLHUP|select.POLLERR|select.POLLNVAL|select.POLLRDHUP
        poll.register(connection,mask)
        if poll.poll(0):
            raise GrantDenied("RUNTIME_SESSION_NOT_WAITING")
    except GrantDenied:
        raise
    except Exception:
        raise GrantDenied("RUNTIME_SESSION_UNVERIFIED") from None


def _lookup(res):
    return dict(reservationId=res.reservation_id,runId=res.run_id,
                nonce=res.nonce,grantDigest=res.digest)


def serve_ledger_once(connection, readback):
    """One accepted socket; private service adapter owns the listener and key."""
    try:
        readback.verify_peer(connection)
        io=DeadlineSocket(connection,time.monotonic()+5)
        request=read_frame(io)
        if set(request)!={"reservationId","runId","nonce","grantDigest"}:
            raise GrantDenied("LEDGER_RPC_SCOPE")
        if type(request["runId"]) is not str or not request["runId"].isdigit() or len(request["runId"])>20:
            raise GrantDenied("LEDGER_RPC_RUN")
        raw=readback.read(connection,reservation_id=request["reservationId"],
            run_id=request["runId"],nonce=request["nonce"],digest=request["grantDigest"])
        send_frame(io,{"receipt":base64.b64encode(raw).decode("ascii")})
    except Exception:
        raise GrantDenied("LEDGER_RPC_DENIED") from None


class LedgerClient:
    def __init__(self, *, service_uid, service_gid):
        if any(type(n) is not int or not 0<n<=60000 for n in (service_uid,service_gid)):
            raise GrantDenied("LEDGER_RPC_IDENTITY")
        self._peer=(service_uid,service_gid)

    def fetch(self,res):
        try:
            deadline=time.monotonic()+5
            with socket.socket(socket.AF_UNIX,socket.SOCK_STREAM) as conn:
                io=DeadlineSocket(conn,deadline)
                io._bound()
                conn.connect(LEDGER_SOCKET)
                if not verify_unix_peer(conn,expected_uid=self._peer[0],expected_gid=self._peer[1]).accepted:
                    raise GrantDenied("LEDGER_RPC_PEER")
                send_frame(io,_lookup(res))
                reply=read_frame(io)
                if set(reply)!={"receipt"} or type(reply["receipt"]) is not str:
                    raise GrantDenied("LEDGER_RPC_REPLY")
                raw=base64.b64decode(reply["receipt"],validate=True)
                if base64.b64encode(raw).decode("ascii")!=reply["receipt"]:
                    raise GrantDenied("LEDGER_RPC_ENCODING")
                return raw
        except GrantDenied:
            raise
        except Exception:
            raise GrantDenied("LEDGER_RPC_DENIED") from None


@dataclass(frozen=True)
class AuthorityEvidence:
    # Only the service-owned resolver supplies these values.
    context_raw: bytes
    grant_raw: bytes
    source_bundle: bytes
    workflow_artifact: bytes
    actual_source_sha: str
    actual_workflow_sha: str


def _exact(io,size):
    out=bytearray()
    while len(out)<size:
        part=io.recv(min(size-len(out),65536))
        if not part:
            raise GrantDenied("RUNTIME_AUTHORITY_DISCONNECTED")
        out.extend(part)
    return bytes(out)


class AuthorityResolver:
    """Client for a separately authorized service-owned evidence source.

    The server must recover official context/grant plus independent Git/artifact
    readback by run; this client never derives authority from a wire request.
    No authority service listener or provisioning is performed by this module.
    """
    def __init__(self, *, service_uid, service_gid):
        if any(type(n) is not int or not 0<n<=60000 for n in (service_uid,service_gid)):
            raise GrantDenied("RUNTIME_AUTHORITY_IDENTITY")
        self._peer=(service_uid,service_gid)

    def resolve(self,run_id,source_sha,workflow_sha):
        try:
            with socket.socket(socket.AF_UNIX,socket.SOCK_STREAM) as conn:
                io=DeadlineSocket(conn,time.monotonic()+10)
                io._bound()
                conn.connect(AUTHORITY_SOCKET)
                if not verify_unix_peer(conn,expected_uid=self._peer[0],expected_gid=self._peer[1]).accepted:
                    raise GrantDenied("RUNTIME_AUTHORITY_PEER")
                send_frame(io,dict(runId=run_id,sourceSha=source_sha,workflowSha=workflow_sha))
                size=int.from_bytes(_exact(io,4),"big")
                if not 0<size<=MAX_AUTHORITY_REPLY:
                    raise GrantDenied("RUNTIME_AUTHORITY_SIZE")
                raw=_exact(io,size)
                obj=json.loads(raw.decode("ascii"),object_pairs_hook=strict_object)
                fields={"context","grant","sourceBundle","workflowArtifact","actualSourceSha","actualWorkflowSha"}
                if type(obj) is not dict or set(obj)!=fields or raw!=canonical(obj):
                    raise GrantDenied("RUNTIME_AUTHORITY_REPLY")
                if obj["actualSourceSha"]!=source_sha or obj["actualWorkflowSha"]!=workflow_sha:
                    raise GrantDenied("RUNTIME_AUTHORITY_SHA")
                decoded=[]
                for field,limit in (("context",8192),("grant",8192),("sourceBundle",32*1024*1024),("workflowArtifact",1024*1024)):
                    v=obj[field]
                    if type(v) is not str or len(v)>4*((limit+2)//3):
                        raise GrantDenied("RUNTIME_AUTHORITY_ARTIFACT")
                    data=base64.b64decode(v,validate=True)
                    if not 0<len(data)<=limit or base64.b64encode(data).decode("ascii")!=v:
                        raise GrantDenied("RUNTIME_AUTHORITY_ENCODING")
                    decoded.append(data)
                return AuthorityEvidence(*decoded,obj["actualSourceSha"],obj["actualWorkflowSha"])
        except GrantDenied:
            raise
        except Exception:
            raise GrantDenied("RUNTIME_AUTHORITY_DENIED") from None


class AdmissionCoordinator:
    """Single request on the original receiver socket; evidence only, not grant."""
    def __init__(self, *, writer, reader, resolver, ledger, context_key, context_pin,
                 grant_key, grant_pin, ledger_key, ledger_pin,
                 broker_uid, broker_gid, receiver_uid, receiver_gid, enrollment_gate=None):
        ids=(broker_uid,broker_gid,receiver_uid,receiver_gid)
        if any(type(n) is not int or not 0<n<=60000 for n in ids):
            raise GrantDenied("RUNTIME_PEER_SCOPE")
        if broker_uid==receiver_uid or broker_gid==receiver_gid or type(ledger) is not LedgerClient or type(resolver) is not AuthorityResolver:
            raise GrantDenied("RUNTIME_DISTINCT_PEERS")
        if ledger._peer[0] in (broker_uid,receiver_uid) or ledger._peer[1] in (broker_gid,receiver_gid):
            raise GrantDenied("RUNTIME_DISTINCT_PEERS")
        if resolver._peer[0] in (broker_uid,receiver_uid,ledger._peer[0]) or resolver._peer[1] in (broker_gid,receiver_gid,ledger._peer[1]):
            raise GrantDenied("RUNTIME_DISTINCT_PEERS")
        self._broker=(broker_uid,broker_gid)
        self._receiver=(receiver_uid,receiver_gid)
        pins=(context_pin,grant_pin,ledger_pin)
        if not all(is_hex(p,64) for p in pins) or len(set(pins))!=3:
            raise GrantDenied("RUNTIME_DISTINCT_PINS")
        if tuple(public_pin(k) for k in (context_key,grant_key,ledger_key))!=pins:
            raise GrantDenied("RUNTIME_PIN_MISMATCH")
        self._writer,self._reader=writer,reader
        self._resolver,self._ledger=resolver,ledger
        self._trust=dict(context_key=context_key,context_pin=context_pin,
                         grant_key=grant_key,grant_pin=grant_pin,ledger_pin=ledger_pin)
        self._ledger_key=ledger_key
        # Only the separately installed enrollment route may supply this gate.
        # Legacy source fixtures remain callable; no live entrypoint is enabled.
        if enrollment_gate is not None and type(enrollment_gate) is not EnrollmentGate:
            raise GrantDenied("RUNTIME_ENROLLMENT_GATE")
        self._enrollment_gate=enrollment_gate

    @classmethod
    def from_enrollment(cls, *, enrollment_gate, **dependencies):
        """Unmounted source-only factory; enrollment path has no legacy fallback."""
        if cls is not AdmissionCoordinator or type(enrollment_gate) is not EnrollmentGate:
            raise GrantDenied("RUNTIME_ENROLLMENT_REQUIRED")
        return cls(enrollment_gate=enrollment_gate,**dependencies)

    def reserve(self, connection, meta):
        try:
            # Exact, flat schema. No caller DB URI, key, pin or evidence bytes.
            if type(meta) is not dict:
                raise GrantDenied("RUNTIME_REQUEST_SHAPE")
            expected=parse_command("deliver %s %s %s %s" % (
                meta.get("runId"),meta.get("attempt"),meta.get("sourceSha"),meta.get("workflowSha")))
            if set(meta)!=set(expected) or any(type(meta[k]) is not type(v) or meta[k]!=v for k,v in expected.items()):
                raise GrantDenied("RUNTIME_REQUEST_SCOPE")
            if (os.geteuid(),os.getegid())!=self._broker or not verify_unix_peer(
                    connection,expected_uid=self._receiver[0],expected_gid=self._receiver[1]).accepted:
                raise GrantDenied("RUNTIME_RECEIVER_PEER")
            _session_live(connection)
            enrollment=None
            if self._enrollment_gate is not None:
                enrollment=self._enrollment_gate.verify(
                    source_sha=expected["sourceSha"],workflow_sha=expected["workflowSha"],
                    peers=(*self._broker,*self._receiver,*self._resolver._peer,*self._ledger._peer),
                    pins=tuple(self._trust[k] for k in ("context_pin","grant_pin","ledger_pin")),
                    clock=lambda:_role_and_clock(self._writer,WRITER))
            # Resolver is an internal authority dependency; request has only lookup identifiers.
            material=self._resolver.resolve(expected["runId"],expected["sourceSha"],expected["workflowSha"])
            if not isinstance(material,AuthorityEvidence):
                raise GrantDenied("RUNTIME_AUTHORITY_MISSING")
            args=dict(**vars(material),**self._trust,connection=connection)
            now=_role_and_clock(self._writer,WRITER)
            ctx,grant=verify_reservation_context(**args,now=now)
            if any(ctx["binding"][k]!=expected[k] for k in ("runId","sourceSha","workflowSha")):
                raise GrantDenied("RUNTIME_REQUEST_BINDING")
            if tuple(ctx["binding"][k] for k in ("brokerUid","brokerGid","receiverUid","receiverGid")) != (*self._broker,*self._receiver):
                raise GrantDenied("RUNTIME_CONTEXT_PEER_BINDING")
            if self._enrollment_gate is not None:
                self._enrollment_gate.verify_context(enrollment,ctx["binding"],grant,
                    _role_and_clock(self._writer,WRITER))
            committed=reserve_verified_context(self._writer,self._reader,**args)
            # Separate authenticated ledger RPCs; a SQL row is never a receipt.
            receipt=self._ledger.fetch(committed)
            readback=self._ledger.fetch(committed)
            result=verify_reservation_evidence(**args,ledger_key=self._ledger_key,
                receipt_raw=receipt,readback_raw=readback,now=_role_and_clock(self._reader,READER))
            if (result.reservation_id,result.grant_digest,result.expires_at)!=(
                    committed.reservation_id,committed.digest,committed.expires_at):
                raise GrantDenied("RUNTIME_RESERVATION_MISMATCH")
            _session_live(connection)
            if _role_and_clock(self._reader,READER)>=result.expires_at:
                raise GrantDenied("RUNTIME_BARRIER_EXPIRED")
            # Evidence only. No AUTHORIZED_ONE_SHOT frame, secret retrieval or delivery.
            return result
        except GrantDenied:
            raise
        except Exception:
            raise GrantDenied("RUNTIME_ADMISSION_DENIED") from None
