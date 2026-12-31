#!/usr/bin/env python3
"""Read-only, PR2081-specific admission evidence. Never launches a container.

This verifier must itself be independently reviewed and installed by the
release custodian before any future executor can rely on it. It does not
override develop-only release tooling, confer deployment authority, or
produce a native automated owner-review receipt.
"""
import json
import subprocess
from datetime import datetime, timezone, timedelta

REPO = "Travelintrips/Core-AI-Foundation"
PR = 2081
HEAD = "e60897b59df95e682e8799a5ecaae3633024c1e4"
BASE = "055bd275a7e3a6b907576e2a505274a26874a888"
IMAGE = "sha256:e1b4b9fc326f7c20b19d81fb08a39f13a123d055ac3a5e282e153ecd5bc162c6"
CUSTODIAN = "bizportal"
MANDATORY = {"Finalize CI Verify": 15368, "OpenClaw Advisory Evidence": 15368}
PREFIX = "CST_DEV_PR2081_PREMERGE_REVIEW_ONLY_V1"

class Denied(Exception):
    pass

def require(ok, reason):
    if not ok:
        raise Denied(reason)

def instant(s):
    return datetime.fromisoformat(s.replace("Z", "+00:00"))

def canonical_grant(expires):
    return (f"{PREFIX}\nrepository={REPO}\npr={PR}\nhead={HEAD}\n"
            f"base={BASE}\nimage={IMAGE}\nenvironment=CST-DEV\n"
            "scope=dedicated-owner-review-only\n"
            "prod=false\nmerge=false\nordinary-workers=false\n"
            f"expires={expires}")

def validate(pr, develop, rules, checks, reviews, image_id, now):
    require(pr.get("number") == PR and pr.get("state") == "open" and
            pr.get("draft") is False and pr.get("merged") is False and
            pr.get("mergeable_state") == "clean", "PR_NOT_OPEN_CLEAN")
    require(pr["head"]["sha"] == HEAD and pr["head"]["repo"]["full_name"] == REPO
            and pr["base"]["ref"] == "develop" and pr["base"]["sha"] == BASE
            and pr["base"]["repo"]["full_name"] == REPO and develop == BASE,
            "HEAD_OR_BASE_CHANGED")
    require(image_id == IMAGE, "IMAGE_ID_MISMATCH")
    required = {}
    for rule in rules:
        if rule.get("type") == "required_status_checks":
            require(rule["parameters"].get("strict_required_status_checks_policy") is True,
                    "NON_STRICT_RULESET")
            for item in rule["parameters"]["required_status_checks"]:
                name, app = item["context"], item.get("integration_id")
                require(isinstance(app, int) and app > 0, "UNPINNED_REQUIRED_CHECK_APP")
                require(name not in required or required[name] == app, "AMBIGUOUS_CHECK_APP")
                required[name] = app
    require(all(required.get(k) == v for k, v in MANDATORY.items()), "REQUIRED_RULESET_MISSING")
    for name, app in required.items():
        matching = [c for c in checks if c.get("name") == name and c.get("app", {}).get("id") == app]
        require(bool(matching), "MISSING_REQUIRED_CHECK")
        check = max(matching, key=lambda c: c["id"])
        require(check.get("head_sha") == HEAD and check.get("status") == "completed"
                and check.get("conclusion") == "success", "REQUIRED_CHECK_NOT_SUCCESS")
    require(pr["user"]["login"].lower() != CUSTODIAN, "CUSTODIAN_IS_AUTHOR")
    custodian = sorted((r for r in reviews if r.get("user", {}).get("login", "").lower() == CUSTODIAN
                        and r.get("state") in ("APPROVED", "CHANGES_REQUESTED", "DISMISSED")),
                       key=lambda r: (r.get("submitted_at") or "", r["id"]))
    require(bool(custodian), "CUSTODIAN_REVIEW_MISSING")
    r = custodian[-1]
    require(r["state"] == "APPROVED" and r.get("commit_id") == HEAD, "CUSTODIAN_APPROVAL_STALE")
    require(r.get("author_association") in ("OWNER", "MEMBER", "COLLABORATOR"),
            "CUSTODIAN_ASSOCIATION_INVALID")
    body = r.get("body") or ""
    require(body.startswith(PREFIX + "\n") and "\nexpires=" in body, "EXPLICIT_RELEASE_GRANT_MISSING")
    expires_text = body.rsplit("\nexpires=", 1)[-1]
    require(body == canonical_grant(expires_text), "RELEASE_GRANT_SCOPE_MISMATCH")
    require(expires_text.endswith("Z"), "RELEASE_GRANT_TIME_INVALID")
    issued, expires = instant(r["submitted_at"]), instant(expires_text)
    require(issued <= now < expires <= issued + timedelta(minutes=30), "RELEASE_GRANT_EXPIRED_OR_TOO_LONG")
    require(not any(x.get("state") == "CHANGES_REQUESTED" and x.get("commit_id") == HEAD
                    and x.get("user", {}).get("login", "").lower() != CUSTODIAN
                    for x in reviews), "DISTINCT_CHANGES_REQUESTED")
    return {"decision":"ADMISSION_EVIDENCE_PASS_ONLY", "pr": PR, "head":HEAD,
            "image":IMAGE, "review_id":r["id"], "expires":expires_text,
            "activation_authorized":False, "prod_authorized":False}

def decode_pages(raw):
    decoder = json.JSONDecoder()
    pages = []
    raw = raw.lstrip()
    while raw:
        page, end = decoder.raw_decode(raw)
        pages.append(page)
        require(len(pages) <= 10, "UNBOUNDED_EVIDENCE")
        raw = raw[end:].lstrip()
    require(bool(pages), "EMPTY_API_RESPONSE")
    return pages

def gh(path, paginated=False):
    args = ["gh", "api", path]
    if paginated:
        args += ["--paginate"]
    p = subprocess.run(args, check=True, capture_output=True, text=True, timeout=30)
    require(len(p.stdout) <= 4_000_000, "API_RESPONSE_TOO_LARGE")
    return decode_pages(p.stdout) if paginated else json.loads(p.stdout)

def fetch():
    p = f"repos/{REPO}"
    before = gh(f"{p}/pulls/{PR}")
    develop = gh(f"{p}/git/ref/heads/develop")["object"]["sha"]
    rules = gh(f"{p}/rules/branches/develop")
    checks = [x for page in gh(f"{p}/commits/{HEAD}/check-runs?filter=all&per_page=100", True)
              for x in page["check_runs"]]
    reviews = [x for page in gh(f"{p}/pulls/{PR}/reviews?per_page=100", True) for x in page]
    require(len(checks) <= 500 and len(reviews) <= 500, "UNBOUNDED_EVIDENCE")
    image_id = subprocess.run(["docker", "image", "inspect", "ai-core-dev:pr2081-e60897b5",
                               "--format", "{{.Id}}"], check=True, capture_output=True,
                              text=True, timeout=10).stdout.strip()
    after = gh(f"{p}/pulls/{PR}")
    require(before == after and develop == gh(f"{p}/git/ref/heads/develop")["object"]["sha"],
            "PR_CHANGED_DURING_READ")
    return validate(after, develop, rules, checks, reviews, image_id, datetime.now(timezone.utc))

if __name__ == "__main__":
    try:
        print(json.dumps(fetch(), sort_keys=True))
    except Denied as exc:
        print(json.dumps({"decision":"NO_GO","reason":str(exc),"activation_authorized":False}))
        raise SystemExit(2)
    except Exception:
        print(json.dumps({"decision":"NO_GO","reason":"EVIDENCE_UNAVAILABLE_OR_INVALID",
                          "activation_authorized":False}))
        raise SystemExit(2)
