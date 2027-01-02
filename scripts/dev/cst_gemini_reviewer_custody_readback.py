"""Source-only signed ledger readback primitive; not installed or routed.

The official service must provision its own pinned signer and authenticated
database identity; no request supplies trust roots, database or signer.
A ledger reservation receipt is NOT a Gemini native review receipt or grant.
"""
import base64
import os

from cst_gemini_reviewer_custody_admission import (
    GrantDenied, canonical, is_hex, public_pin,
)
from cst_gemini_reviewer_custody_ledger_contract import LEDGER_DOMAIN, NAMESPACE, UUID
from cst_gemini_reviewer_custody_repository import READER, _reservation, _role_and_clock
from cst_team_onejob_peercred import verify_unix_peer


class LedgerReadback:
    def __init__(self, *, reader, signer, ledger_pin, context_pin, grant_pin,
                 broker_uid, broker_gid, service_uid, service_gid):
        # Construction belongs exclusively to a separately approved service.
        pins=(ledger_pin,context_pin,grant_pin)
        if not all(is_hex(pin,64) for pin in pins) or len(set(pins))!=3:
            raise GrantDenied("LEDGER_DISTINCT_PINS_REQUIRED")
        if public_pin(signer.public_key()) != ledger_pin:
            raise GrantDenied("LEDGER_SIGNER_PIN")
        ids=(broker_uid,broker_gid,service_uid,service_gid)
        if any(type(x) is not int or not 0<x<=60000 for x in ids):
            raise GrantDenied("LEDGER_PEER_SCOPE")
        if broker_uid==service_uid or broker_gid==service_gid:
            raise GrantDenied("LEDGER_PEERS_NOT_DISTINCT")
        self._reader=reader
        self._signer=signer
        self._broker=(broker_uid,broker_gid)
        self._service=(service_uid,service_gid)

    def verify_peer(self, connection):
        if (os.geteuid(),os.getegid())!=self._service or not verify_unix_peer(
                connection,expected_uid=self._broker[0],expected_gid=self._broker[1]).accepted:
            raise GrantDenied("LEDGER_READBACK_PEER")

    def read(self, connection, *, reservation_id, run_id, nonce, digest):
        # This accepts only a reservation lookup, not caller-provided authority.
        self.verify_peer(connection)
        if type(reservation_id) is not str or UUID.fullmatch(reservation_id) is None:
            raise GrantDenied("LEDGER_READBACK_ID")
        if not is_hex(nonce,32) or not is_hex(digest,64):
            raise GrantDenied("LEDGER_READBACK_BINDING")
        try:
            with self._reader.transaction():
                now=_role_and_clock(self._reader,READER)
                r=_reservation(self._reader.execute("""
                    SELECT namespace,reservation_id,run_id,nonce,grant_digest,committed_at,expires_at
                    FROM ai_platform.gemini_reviewer_custody_reservations WHERE reservation_id=%s
                """,(reservation_id,)).fetchone())
                if (r.reservation_id,r.run_id,r.nonce,r.digest)!=(reservation_id,run_id,nonce,digest):
                    raise GrantDenied("LEDGER_READBACK_BINDING")
                if not 0<r.committed_at<=now<r.expires_at:
                    raise GrantDenied("LEDGER_READBACK_EXPIRED")
                body=dict(version=1,namespace=NAMESPACE,state="RESERVED",
                          reservationId=r.reservation_id,runId=r.run_id,nonce=r.nonce,
                          grantDigest=r.digest,committedAt=r.committed_at,expiresAt=r.expires_at)
                signature=self._signer.sign(LEDGER_DOMAIN+canonical(body))
                if _role_and_clock(self._reader,READER)>=r.expires_at:
                    raise GrantDenied("LEDGER_READBACK_EXPIRED")
                envelope=canonical({"reservation":body,"signature":base64.b64encode(signature).decode("ascii")})
            return envelope
        except GrantDenied:
            raise
        except Exception:
            raise GrantDenied("LEDGER_READBACK_DENIED") from None
