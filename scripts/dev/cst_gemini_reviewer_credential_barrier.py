"""DEV source-only credential barrier; the runtime entrypoint stays HOLD."""
import os

from cst_gemini_reviewer_custody_runtime import AdmissionCoordinator, _session_live
from cst_gemini_reviewer_custody_admission import GrantDenied
from cst_gemini_reviewer_custody_ledger_contract import ReservationEvidence
from cst_gemini_reviewer_custody_repository import _role_and_clock, READER
from cst_gemini_reviewer_delivery import MAX_KEY
from cst_team_onejob_peercred import verify_unix_peer


def prepare(connection, meta, coordinator):
    if type(coordinator) is not AdmissionCoordinator:
        raise GrantDenied("CREDENTIAL_COORDINATOR_SCOPE")
    if type(meta) is not dict or meta.get("action") != "deliver":
        raise GrantDenied("CREDENTIAL_REQUEST_SCOPE")
    evidence = coordinator.reserve(connection, meta)
    _session_live(connection)
    return evidence


def _check_live_delivery(connection, coordinator, evidence):
    if type(evidence) is not ReservationEvidence:
        raise GrantDenied("CREDENTIAL_RESERVATION_SCOPE")
    if (os.geteuid(), os.getegid()) != coordinator._broker or not verify_unix_peer(
            connection, expected_uid=coordinator._receiver[0],
            expected_gid=coordinator._receiver[1]).accepted:
        raise GrantDenied("CREDENTIAL_PEER_SCOPE")
    _session_live(connection)
    if _role_and_clock(coordinator._reader, READER) >= evidence.expires_at:
        raise GrantDenied("CREDENTIAL_EXPIRED")


class BrokerSideHandoff:
    """Service-owned broker-side retrieval/handoff, not a mounted entrypoint.

    Dependencies must come exclusively from independently authorized immutable
    service configuration. Fetch must retrieve ONLY the fixed approved DEV
    secret into a bounded mutable buffer; sink must handle it in its protected
    custody boundary. Neither is supplied by a wire request. No key is returned
    to the original receiver. Sink acceptance is NOT a native review receipt.
    """
    def __init__(self, *, coordinator, fetch_protected, sink_protected):
        if (type(coordinator) is not AdmissionCoordinator
                or not callable(fetch_protected) or not callable(sink_protected)):
            raise GrantDenied("CREDENTIAL_HANDOFF_SCOPE")
        self._coordinator = coordinator
        self._fetch, self._sink = fetch_protected, sink_protected

    def handoff(self, connection, meta):
        secret = None
        try:
            evidence = prepare(connection, meta, self._coordinator)
            _check_live_delivery(connection, self._coordinator, evidence)
            try:
                secret = self._fetch(evidence)
            except Exception:
                raise GrantDenied("CREDENTIAL_FETCH_DENIED") from None
            if (type(secret) is not bytearray or not 20 <= len(secret) <= MAX_KEY
                    or not all(48 <= x <= 57 or 65 <= x <= 90 or 97 <= x <= 122
                               or x in (45, 95) for x in secret)):
                raise GrantDenied("CREDENTIAL_PROTECTED_FORMAT")
            _check_live_delivery(connection, self._coordinator, evidence)
            try:
                self._sink(evidence, secret)
            except Exception:
                raise GrantDenied("CREDENTIAL_SINK_DENIED") from None
            # This return carries no credential, authorizing frame or PASS.
            return None
        except GrantDenied:
            raise
        except Exception:
            # Never propagate backend error strings that might contain secrets.
            raise GrantDenied("CREDENTIAL_HANDOFF_DENIED") from None
        finally:
            if type(secret) is bytearray:
                for i in range(len(secret)):
                    secret[i] = 0


def deliver(*args, **kwargs):
    # No independently provisioned official issuer, credentials or active
    # protected sink is installed. Do not make the candidate callable live.
    raise GrantDenied("CST_REVIEWER_DELIVERY_HOLD")
