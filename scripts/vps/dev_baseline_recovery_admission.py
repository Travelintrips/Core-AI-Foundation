"""Source-only evidence gate for an unknown shared DEV baseline.

This gate does not initiate fencing, mutate Docker, read credentials, or
authorize a deployment. The operational custodian must supply freshly
authenticated fence evidence under the release lock, from a reviewed
adapter that prevents new work until rollback/activation completes.
"""
import hashlib
import json
import re
from datetime import timedelta
from pr2081_premerge_admission import BASE, CUSTODIAN, REPO, PR, HEAD, Denied, instant, require

TARGET_IMAGE = "sha256:f393f29ce111c57bcf7791f5e45125f5b672fbf6c6cbe52f6db73a2cc4ed2089"
SCOPE = "CST_DEV_BASELINE_RECOVERY_EVIDENCE_V1"
SHARED_FENCE_SCOPE = "CST_DEV_SHARED_RUNTIME_COMPLETE"
TARGET_CI_SCOPE = "CST_DEV_TARGET_CI_BINDING_ONLY_V1"
UUID_PATTERN = r"[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}"

IDENTITY_FIELDS = frozenset(("runtime_id", "runtime_image", "runtime_profile_sha256",
                             "fence_receipt_sha256", "rollback_receipt_sha256"))
ZERO_COUNTS = frozenset(("running_jobs", "live_leases", "inflight_commands",
                        "unreconciled_jobs", "active_publication_intents"))


def digest_context(context):
    require(type(context) is dict and set(context) == IDENTITY_FIELDS,
            "RECOVERY_CONTEXT_SCHEMA_INVALID")
    for k in IDENTITY_FIELDS:
        pattern = r"sha256:[a-f0-9]{64}" if k == "runtime_image" else r"[a-f0-9]{64}"
        require(isinstance(context[k], str) and re.fullmatch(pattern, context[k]),
                "RECOVERY_CONTEXT_IDENTITY_INVALID")
    return hashlib.sha256(json.dumps(context, sort_keys=True,
                           separators=(",", ":")).encode()).hexdigest()


def validate_target_ci_binding(bindings, workstream):
    """Validate one already-authorized CI binding projection.

    Uses the existing CI binding and workstream contract, without querying
    the database or granting any privileges. Matching is identity evidence
    only. It does not prove coverage of other admission adapters, ownership
    of every workload, or authorize graph-wide dispatch or shared replacement.
    """
    require(type(bindings) is list and len(bindings) == 1,
            "TARGET_CI_BINDING_MISSING_OR_AMBIGUOUS")
    b = bindings[0]
    require(type(b) is dict and set(b) ==
            {"id", "workstreamId", "repository", "pullRequestNumber", "headSha"}
            and type(workstream) is dict and set(workstream) ==
            {"id", "graphId", "headSha"}, "TARGET_CI_BINDING_SCHEMA_INVALID")
    require(all(isinstance(value, str) and re.fullmatch(UUID_PATTERN, value)
                for value in (b["id"], b["workstreamId"], workstream["id"],
                              workstream["graphId"])),
            "TARGET_CI_BINDING_ID_INVALID")
    require(b["repository"] == REPO and b["pullRequestNumber"] == str(PR)
            and b["headSha"] == HEAD and workstream["headSha"] == HEAD
            and b["workstreamId"] == workstream["id"],
            "TARGET_CI_BINDING_SCOPE_MISMATCH")
    canonical = {"scope": TARGET_CI_SCOPE, "binding": b, "workstream": workstream}
    return {"scope": TARGET_CI_SCOPE,
            "scope_digest": hashlib.sha256(json.dumps(
                canonical, sort_keys=True, separators=(",", ":")).encode()).hexdigest(),
            "complete_admission_coverage": False,
            "shared_recovery_authorized": False,
            "graph_dispatch_authorized": False,
            "activation_authorized": False}


def canonical_review(*, head, context_digest, expires):
    require(isinstance(head, str) and re.fullmatch(r"[a-f0-9]{40}", head),
            "RECOVERY_REVIEW_HEAD_INVALID")
    require(isinstance(context_digest, str) and re.fullmatch(r"[a-f0-9]{64}", context_digest),
            "RECOVERY_CONTEXT_DIGEST_INVALID")
    return (f"{SCOPE}\nrepository={REPO}\npr=2085\nhead={head}\n"
            f"target={BASE}\nimage={TARGET_IMAGE}\ncontext={context_digest}\n"
            "environment=CST-DEV\nprod=false\nmerge=false\n"
            f"expires={expires}")


def evaluate(*, context, current_context, current_develop, candidate_image,
             health_sha, pr, reviews, source_ci_verified, fence, now):
    """Pure admission evidence validator, never deploys.

    All inputs are readbacks from independently reviewed adapters, not CLI
    assertions. A caller must hold the exclusive release lock and fence new
    dispatch and publication before collecting them. No live adapter exists
    in this source candidate; do not use fixture results as real evidence.
    """
    digest = digest_context(context)
    require(digest_context(current_context) == digest, "RECOVERY_CONTEXT_CHANGED")
    require(current_develop == BASE and candidate_image == TARGET_IMAGE,
            "RECOVERY_TARGET_MISMATCH")
    require(health_sha == "unknown", "RECOVERY_UNKNOWN_BASELINE_SCOPE_ONLY")
    require(source_ci_verified is True, "RECOVERY_SOURCE_CI_UNVERIFIED")
    require(type(fence) is dict and set(fence) ==
            ZERO_COUNTS | {"receipt_sha256", "exclusive", "blocks_new_work",
                           "observed_at", "expires_at", "scope",
                           "complete_admission_coverage"},
            "RECOVERY_FENCE_SCHEMA_INVALID")
    # A target CI binding, the enumerated database fence, or a selected
    # container ingress fence must never be relabelled here as full shared
    # runtime evidence. The independently reviewed operational adapter is
    # responsible for authenticating the complete scope against its receipt.
    require(fence["scope"] == SHARED_FENCE_SCOPE
            and fence["complete_admission_coverage"] is True,
            "RECOVERY_FENCE_SCOPE_INCOMPLETE")
    require(fence["exclusive"] is True and fence["blocks_new_work"] is True
            and fence["receipt_sha256"] == context["fence_receipt_sha256"],
            "RECOVERY_FENCE_UNVERIFIED")
    require(all(type(fence[k]) is int and fence[k] == 0 for k in ZERO_COUNTS),
            "RECOVERY_WORK_NOT_QUIESCENT")
    observed, fence_expiry = instant(fence["observed_at"]), instant(fence["expires_at"])
    require(observed <= now < fence_expiry and now-observed <= timedelta(seconds=30)
            and fence_expiry-observed <= timedelta(minutes=5), "RECOVERY_FENCE_STALE")
    require(pr.get("number") == 2085 and pr.get("state") == "open"
            and pr.get("draft") is False and pr.get("merged") is False
            and pr.get("mergeable_state") == "clean"
            and pr["head"]["repo"]["full_name"] == REPO
            and pr["base"]["ref"] == "develop" and pr["base"]["sha"] == BASE
            and pr["user"]["login"].lower() != CUSTODIAN,
            "RECOVERY_REVIEW_PR_NOT_CLEAN")
    head = pr["head"]["sha"]
    eligible = [r for r in reviews if r.get("user", {}).get("login", "").lower() == CUSTODIAN
                and r.get("state") in ("APPROVED", "CHANGES_REQUESTED", "DISMISSED")]
    require(bool(eligible), "RECOVERY_CUSTODIAN_REVIEW_MISSING")
    r = max(eligible, key=lambda x: (x.get("submitted_at") or "", x["id"]))
    require(r["state"] == "APPROVED" and r.get("commit_id") == head
            and r.get("author_association") in ("OWNER", "MEMBER", "COLLABORATOR"),
            "RECOVERY_CUSTODIAN_REVIEW_STALE")
    body = r.get("body") or ""
    require(body.startswith(SCOPE + "\n") and "\nexpires=" in body,
            "RECOVERY_CONTEXT_REVIEW_MISSING")
    expires_text = body.rsplit("\nexpires=", 1)[-1]
    require(body == canonical_review(head=head, context_digest=digest, expires=expires_text),
            "RECOVERY_CONTEXT_REVIEW_MISMATCH")
    issued, expires = instant(r["submitted_at"]), instant(expires_text)
    require(issued <= now < expires <= issued + timedelta(minutes=30),
            "RECOVERY_CONTEXT_REVIEW_EXPIRED")
    require(not any(x.get("state") == "CHANGES_REQUESTED" and x.get("commit_id") == head
                    and x.get("user", {}).get("login", "").lower() != CUSTODIAN for x in reviews),
            "RECOVERY_DISTINCT_OBJECTION")
    return {"decision": "RECOVERY_EVIDENCE_PASS_ONLY", "activation_authorized": False,
            "prod_authorized": False, "merge_authorized": False, "context": digest,
            "target": BASE, "image": TARGET_IMAGE}
