"""Source-only ledger accept loop; no provisioning or credential delivery."""
import socket
from cst_gemini_reviewer_custody_runtime import serve_ledger_once
from cst_gemini_reviewer_custody_admission import GrantDenied
from cst_gemini_reviewer_custody_readback import LedgerReadback

def accept_once(listener, readback):
    """Use an independently provisioned private listening socket."""
    if (type(listener) is not socket.socket or listener.family != socket.AF_UNIX
            or listener.getsockopt(socket.SOL_SOCKET, socket.SO_TYPE) != socket.SOCK_STREAM
            or not listener.getsockopt(socket.SOL_SOCKET, socket.SO_ACCEPTCONN)
            or type(readback) is not LedgerReadback):
        raise GrantDenied("LEDGER_LISTENER_SCOPE")
    connection, _ = listener.accept()
    with connection:
        serve_ledger_once(connection, readback)
