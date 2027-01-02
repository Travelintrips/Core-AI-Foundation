"""Evidence-only credential barrier. No credential intake or authorization frame."""
from cst_gemini_reviewer_custody_runtime import AdmissionCoordinator, _session_live
from cst_gemini_reviewer_custody_admission import GrantDenied

def prepare(connection, meta, coordinator):
    if type(coordinator) is not AdmissionCoordinator:
        raise GrantDenied("CREDENTIAL_COORDINATOR_SCOPE")
    if type(meta) is not dict or meta.get("action") != "deliver":
        raise GrantDenied("CREDENTIAL_REQUEST_SCOPE")
    evidence = coordinator.reserve(connection, meta)
    _session_live(connection)
    return evidence

def deliver(*args, **kwargs):
    # No operational credential sink or independently reviewed activation exists.
    raise GrantDenied("CST_REVIEWER_DELIVERY_HOLD")
