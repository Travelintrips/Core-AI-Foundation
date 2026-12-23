#!/usr/bin/env python3
"""Pull-only DEV release watchdog; promotes only a CI-green develop commit."""
import argparse
import json
import subprocess
import sys
from urllib.request import Request, urlopen

from dev_source_only_release_gate import (DECISION_RELEASE, DECISION_SKIP,
                                          canonical_sha, compare_remote)

REPO = "Travelintrips/Core-AI-Foundation"
UPSTREAM = "https://github.com/" + REPO + ".git"
API = "https://api.github.com/repos/" + REPO + "/actions/runs"
REQUIRED = frozenset(("CI Verify", "DEV Fast Verify"))


def latest_sha():
    out = subprocess.check_output(
        ["git", "ls-remote", UPSTREAM, "refs/heads/develop"],
        text=True, timeout=35,
    ).strip()
    return out.split()[0]


WORKFLOWS = {
    "CI Verify": "ci.yml",
    "DEV Fast Verify": "dev-fast-verify.yml",
}


def ci_green(sha):
    """Require successful push runs for this exact develop SHA.

    GitHub's list-workflow-runs endpoint does not support head_sha as a
    query filter. Use the VPS's existing read-only gh auth and paginate each
    required workflow, matching the immutable SHA locally.
    """
    token = subprocess.check_output(
        ["gh", "auth", "token"], text=True, timeout=10,
    ).strip()
    if not token:
        raise RuntimeError("GitHub Actions read credential unavailable")

    green = set()
    for required_name, workflow_file in WORKFLOWS.items():
        found = False
        for page in range(1, 21):
            url = (
                f"https://api.github.com/repos/{REPO}/actions/workflows/"
                f"{workflow_file}/runs?branch=develop&per_page=100&page={page}"
            )
            req = Request(url, headers={
                "Authorization": "Bearer " + token,
                "User-Agent": "CST-VPS-DEV-CI-Release/1.0",
                "Accept": "application/vnd.github+json",
                "X-GitHub-Api-Version": "2022-11-28",
            })
            with urlopen(req, timeout=18) as response:
                runs = json.load(response).get("workflow_runs")
            if not isinstance(runs, list):
                raise RuntimeError("GitHub Actions response malformed")
            for run in runs:
                if (
                    run.get("name") == required_name
                    and run.get("head_sha") == sha
                    and run.get("head_branch") == "develop"
                    and run.get("event") == "push"
                    and run.get("status") == "completed"
                    and run.get("conclusion") == "success"
                ):
                    green.add(required_name)
                    found = True
                    break
            if found or len(runs) < 100:
                break
        if not found:
            break
    return REQUIRED.issubset(green), sorted(green)


def local_sha():
    req = Request("http://127.0.0.1:18082/api/healthz")
    with urlopen(req, timeout=8) as response:
        if response.status != 200 or json.load(response).get("status") != "ok":
            return None
        return response.headers.get("x-cst-commit-sha")


def main(expected_sha=None):
    # A manual pin is an additional restriction, never authorization.
    if expected_sha is not None:
        canonical_sha(expected_sha)
    sha = latest_sha()
    if len(sha) != 40 or any(x not in "0123456789abcdef" for x in sha):
        raise RuntimeError("remote develop SHA is invalid")
    if expected_sha is not None and sha != expected_sha:
        raise RuntimeError("manual release target differs from current develop")
    active_sha = None
    try:
        active_sha = local_sha()
        if active_sha == sha:
            print("VPS_DEV_POLL=READY sha=" + sha)
            return
    except Exception:
        print("VPS_DEV_POLL=STALE_OR_UNAVAILABLE_LOCAL_HEALTH")
    ready, workflows = ci_green(sha)
    if not ready:
        print("VPS_DEV_POLL=WAITING_CI sha=" + sha + " verified=" + ",".join(workflows))
        return
    # Source-only Windows commits must not restart the running VPS DEV app.
    # Unknown Git ancestry or API failures are BLOCKED, not treated as a
    # source-only pass or a reason to redeploy.
    if expected_sha is not None:
        # Manual releases require an observable, valid baseline. Do not reuse
        # the unattended recovery path for a manually approved candidate.
        canonical_sha(active_sha)
    if isinstance(active_sha, str) and len(active_sha) == 40:
        baseline = canonical_sha(active_sha)
        decision = compare_remote(baseline, sha)
        if decision["decision"] == DECISION_SKIP:
            print("VPS_DEV_POLL=SOURCE_ONLY_NO_RESTART base=" + baseline +
                  " target=" + sha + " reason=" + decision["reason"])
            return
        if decision["decision"] != DECISION_RELEASE:
            raise RuntimeError("source-only classification did not authorize normal release")
    if expected_sha is not None and latest_sha() != expected_sha:
        raise RuntimeError("develop changed during manual release checks")
    print("VPS_DEV_POLL=RELEASING sha=" + sha, flush=True)
    subprocess.run(
        ["/usr/bin/python3", "/usr/local/sbin/cst-vps-dev-release.py", sha],
        check=True, timeout=1500,
    )
    if local_sha() != sha:
        raise RuntimeError("DEV release returned but exact-sha live check failed")
    print("VPS_DEV_POLL=PASS sha=" + sha)


if __name__ == "__main__":
    try:
        parser = argparse.ArgumentParser(description=__doc__)
        parser.add_argument("--expected-sha", help="Additional exact develop SHA restriction for manual release; not an approval")
        args = parser.parse_args()
        main(expected_sha=args.expected_sha)
    except Exception as error:
        print("VPS_DEV_POLL=BLOCKED " + str(error), file=sys.stderr)
        sys.exit(1)
