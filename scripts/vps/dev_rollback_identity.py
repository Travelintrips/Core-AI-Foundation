"""Source-only identity-bound DEV rollback primitive; no release authorization."""
import re


def restore_original(*, inspect, command, list_occupants, original_id, original_image_id,
                     live_name, rollback_name, candidate_image_id, candidate_sha, attempt_id):
    """Reconcile failed rename/start; refuse to delete an unbound occupant.

    Caller must hold the release lock and have captured original/candidate
    identity before mutation. This primitive does not authorize a release.
    """
    if (not re.fullmatch(r"[a-f0-9]{64}", original_id)
            or not re.fullmatch(r"sha256:[a-f0-9]{64}", original_image_id)
            or not re.fullmatch(r"sha256:[a-f0-9]{64}", candidate_image_id)
            or not re.fullmatch(r"[a-f0-9]{40}", candidate_sha)
            or not re.fullmatch(r"[a-f0-9]{32}", attempt_id)
            or not live_name or not rollback_name or live_name == rollback_name):
        raise RuntimeError("ROLLBACK_INPUT_INVALID")
    original = inspect(original_id)
    if original["Id"] != original_id or original["Image"] != original_image_id:
        raise RuntimeError("ROLLBACK_ORIGINAL_ID_MISMATCH")
    if original["Name"] == "/" + live_name:
        if not original["State"]["Running"]:
            command("docker", "start", original_id)
    elif original["Name"] == "/" + rollback_name:
        occupants = list_occupants(live_name)
        if len(occupants) > 1:
            raise RuntimeError("ROLLBACK_OCCUPANT_AMBIGUOUS")
        if occupants:
            candidate_id = occupants[0]
            if not re.fullmatch(r"[a-f0-9]{64}", candidate_id):
                raise RuntimeError("ROLLBACK_CANDIDATE_ID_INVALID")
            candidate = inspect(candidate_id)
            if (candidate_id == original_id
                    or candidate["Id"] != candidate_id
                    or candidate["Name"] != "/" + live_name
                    or candidate["Image"] != candidate_image_id
                    or (candidate["Config"]["Labels"] or {}).get("cst.dev.commit") != candidate_sha
                    or (candidate["Config"]["Labels"] or {}).get(
                        "cst.dev.release-attempt") != attempt_id):
                raise RuntimeError("ROLLBACK_CANDIDATE_IDENTITY_UNVERIFIED")
            command("docker", "rm", "-f", candidate_id)
        command("docker", "rename", original_id, live_name)
        if not inspect(original_id)["State"]["Running"]:
            command("docker", "start", original_id)
    else:
        raise RuntimeError("ROLLBACK_ORIGINAL_LOCATION_UNVERIFIED")
    restored = inspect(original_id)
    if (restored["Id"] != original_id or restored["Image"] != original_image_id
            or restored["Name"] != "/" + live_name
            or not restored["State"]["Running"]):
        raise RuntimeError("ROLLBACK_RUNTIME_UNVERIFIED")
