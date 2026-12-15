#!/usr/bin/env python3
"""One-shot, fail-closed deployment path for the isolated B001-06 DEV backport.

This is intentionally NOT the normal develop watcher. It accepts one immutable
candidate only, verifies exact GitHub approval/CI/artifact evidence and the
currently deployed baseline, then uses the existing VPS canary/rollback engine.
No database migration, OTP activation, reviewer issuance, OpenAI approval, or
new worker/dispatcher activation is performed.
"""
from __future__ import annotations

import argparse
try:
    import fcntl
except ImportError:  # Windows DELL can run the pure policy tests.
    fcntl = None
import importlib.util
import json
import os
import re
import shutil
import stat
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from datetime import datetime
from typing import Mapping, NamedTuple
from types import MappingProxyType
from urllib.error import HTTPError
from urllib.request import Request, urlopen

sys.dont_write_bytecode = True

REPO = "Travelintrips/Core-AI-Foundation"
REPO_URL = "https://github.com/" + REPO + ".git"
API = "https://api.github.com"
BASELINE_SOURCE = Path("/opt/cst-vps-dev-release/source")
# Single reviewed, immutable release profile. It is intentionally not loaded
# from CLI arguments, environment variables, worker responses, or live data.
# Updating a candidate is a separate reviewed source change. No other profile
# is eligible for execution, and a profile is not Owner release authorization.
class ReleaseProfile(NamedTuple):
    candidate_sha: str
    live_baseline_sha: str
    pr_number: int
    pr_base_sha: str
    pr_branch: str
    pr_commit_count: int
    live_commit_count: int
    reviewer_login: str
    advisory_workflow_name: str
    advisory_workflow_id: int
    required_ci: Mapping[int, str]
    artifact_run_id: int
    artifact_id: int
    artifact_name: str
    artifact_digest: str
    live_files: Mapping[str, str]
    pr_files: Mapping[str, str]


RELEASE_PROFILE = ReleaseProfile(
    candidate_sha="fa66f31238bb0024f077fea19af6e1286a116b6e",
    live_baseline_sha="387c802f8b2d6e92d6653b88ccb72496fec16510",
    pr_number=1982,
    pr_base_sha="49b44c3cb6b17b7141678e8c6df2db068f4e1353",
    pr_branch="feat/b00106-dev-backport-387c802f",
    pr_commit_count=11,
    live_commit_count=14,
    reviewer_login="bizportal",
    advisory_workflow_name="OpenClaw Advisory Review",
    advisory_workflow_id=442776735,
    required_ci=MappingProxyType({
        48887988051: "CI Verify",
        48887988162: "B001-06 DEV Backport PostgreSQL 17 QA",
        48887988598: "Task 189 DEV delegation",
    }),
    artifact_run_id=48887988051,
    artifact_id=16575282192,
    artifact_name="core-ai-foundation-build",
    artifact_digest="sha256:95b04de80f2e3dc6b598436fe8e331da1056d5b05a63169485600c29bc5fdc7c",
    # These are distinct comparisons. Never infer one allowlist from the other.
    live_files=MappingProxyType({
        ".github/workflows/b00106-dev-backport-pg17-qa.yml": "added",
        "artifacts/ai-platform/src/pages/settings.tsx": "modified",
        "artifacts/api-server/src/middleware/agentServiceAuth.ts": "modified",
        "artifacts/api-server/src/routes/__tests__/agent-runtime-b00106-credential.test.ts": "added",
        "artifacts/api-server/src/routes/__tests__/agent-runtime-openai-policy.test.ts": "added",
        "artifacts/api-server/src/routes/__tests__/agent-runtime-work-claim-gate.test.ts": "added",
        "artifacts/api-server/src/routes/__tests__/agent-runtime.test.ts": "modified",
        "artifacts/api-server/src/routes/__tests__/b00106ReviewerModelBudget.pg17.test.ts": "added",
        "artifacts/api-server/src/routes/__tests__/b00106ReviewerModelBudget.test.ts": "added",
        "artifacts/api-server/src/routes/agent-runtime.ts": "modified",
        "artifacts/api-server/src/routes/agentRuntimeOpenAiPolicy.ts": "added",
        "artifacts/api-server/src/routes/b00106ReviewerModelBudget.ts": "added",
        "docs/runbooks/b00106-reviewer-credential-defaultoff-source-20261210.md": "added",
    }),
    pr_files=MappingProxyType({
        "artifacts/ai-platform/src/pages/settings.tsx": "modified",
        "artifacts/api-server/src/middleware/agentServiceAuth.ts": "modified",
        "artifacts/api-server/src/routes/__tests__/agent-runtime-b00106-credential.test.ts": "added",
        "artifacts/api-server/src/routes/__tests__/agent-runtime-openai-policy.test.ts": "added",
        "artifacts/api-server/src/routes/__tests__/agent-runtime-work-claim-gate.test.ts": "added",
        "artifacts/api-server/src/routes/__tests__/agent-runtime.test.ts": "modified",
        "artifacts/api-server/src/routes/__tests__/b00106ReviewerModelBudget.pg17.test.ts": "added",
        "artifacts/api-server/src/routes/__tests__/b00106ReviewerModelBudget.test.ts": "added",
        "artifacts/api-server/src/routes/agent-runtime.ts": "modified",
        "artifacts/api-server/src/routes/agentRuntimeOpenAiPolicy.ts": "added",
        "artifacts/api-server/src/routes/b00106ReviewerModelBudget.ts": "added",
        "docs/runbooks/b00106-reviewer-credential-defaultoff-source-20261210.md": "added",
    }),
)

# Compatibility aliases used by the existing validators and tests. All values
# are derived from the reviewed profile; execution scope has not changed.
CANDIDATE_SHA = RELEASE_PROFILE.candidate_sha
BASELINE_SHA = RELEASE_PROFILE.live_baseline_sha
PR_NUMBER = RELEASE_PROFILE.pr_number
PR_BASE_SHA = RELEASE_PROFILE.pr_base_sha
PR_BRANCH = RELEASE_PROFILE.pr_branch
PR_COMMIT_COUNT = RELEASE_PROFILE.pr_commit_count
LIVE_COMMIT_COUNT = RELEASE_PROFILE.live_commit_count
REVIEWER_LOGIN = RELEASE_PROFILE.reviewer_login
OPENCLAW_ADVISORY_WORKFLOW_NAME = RELEASE_PROFILE.advisory_workflow_name
OPENCLAW_ADVISORY_WORKFLOW_ID = RELEASE_PROFILE.advisory_workflow_id
CI_RUNS = RELEASE_PROFILE.required_ci
ARTIFACT_RUN_ID = RELEASE_PROFILE.artifact_run_id
ARTIFACT_ID = RELEASE_PROFILE.artifact_id
ARTIFACT_NAME = RELEASE_PROFILE.artifact_name
ARTIFACT_DIGEST = RELEASE_PROFILE.artifact_digest
EXPECTED_FILES = RELEASE_PROFILE.live_files
EXPECTED_PR_FILES = RELEASE_PROFILE.pr_files
DEV_DOMAIN = "dev.cstlogistic.co.id"
PROD_DOMAIN = "aicore.cstlogistic.co.id"
TASK_PROD_DOMAIN = "ai-task.cstlogistic.co.id"
NGINX_DEV_SITE = Path("/etc/nginx/sites-enabled/dev.cstlogistic.co.id")
MODEL_COMPLETIONS_PATH = "/api/ai/agent-runtime/v1/chat/completions"
DEV_VPS_IP = "72.61.210.205"
SOURCE_ROOT = Path("/opt/cst-vps-b00106-backport")
RECEIPT_ROOT = Path("/var/lib/cst-b00106-backport-release/receipts")
RELEASE_LOCK = Path("/run/lock/cst-vps-dev-release.lock")
RELEASE_SCRIPT = Path("/usr/local/sbin/cst-vps-dev-release.py")
TRUE_VALUES = frozenset(("1", "true", "yes", "on"))
FALSE_VALUES = frozenset(("0", "false", "no", "off", ""))
DEV_WORKER_FLAGS_OFF = {"AI_DEV_SAFE_WORKERS_ENABLED": "false", "AI_DISPATCHER_ENABLED": "false"}


class GateError(RuntimeError):
    pass


def truthy(value: object) -> bool:
    return str(value or "").strip().lower() in TRUE_VALUES


def github_json(path: str) -> object:
    request = Request(
        API + path,
        headers={
            "Accept": "application/vnd.github+json",
            "User-Agent": "CST-B00106-Isolated-DEV-Release/1.0",
            "X-GitHub-Api-Version": "2022-11-28",
        },
    )
    try:
        with urlopen(request, timeout=20) as response:
            raw = response.read(4 * 1024 * 1024 + 1)
            if response.status != 200 or len(raw) > 4 * 1024 * 1024:
                raise GateError("GitHub read response unavailable or oversized")
            return json.loads(raw)
    except HTTPError as error:
        raise GateError("GitHub read returned HTTP " + str(error.code)) from None
    except (OSError, ValueError, TypeError) as error:
        raise GateError("GitHub read failed: " + type(error).__name__) from None



def validate_task_prod_health(container: dict, public_status: int, public_body: dict) -> dict:
    state = container.get("State") or {}
    health = (state.get("Health") or {}).get("Status")
    if not state.get("Running") or state.get("Status") != "running" or health != "healthy":
        raise GateError("AI Task PROD container must be running and Docker-healthy")
    if public_status != 200 or not isinstance(public_body, dict) or public_body.get("status") != "ok":
        raise GateError("AI Task PROD public health endpoint is not healthy")
    return {
        "containerHealth": health,
        "publicStatus": public_status,
        "publicHealth": public_body.get("status"),
    }

def validate_pr_snapshot(pr: dict, reviews: list) -> dict:
    if not isinstance(pr, dict) or not isinstance(reviews, list):
        raise GateError("PR evidence malformed")
    head = pr.get("head") or {}
    base = pr.get("base") or {}
    author = pr.get("user") or {}
    if (
        not isinstance(head, dict)
        or not isinstance(base, dict)
        or not isinstance(author, dict)
        or not isinstance(author.get("login"), str)
        or not author["login"].strip()
        or pr.get("number") != PR_NUMBER
        or pr.get("state") != "open"
        or pr.get("draft") is not False
        or pr.get("merged") is not False
        or head.get("sha") != CANDIDATE_SHA
        or head.get("ref") != PR_BRANCH
        or base.get("sha") != PR_BASE_SHA
        or (head.get("repo") or {}).get("full_name") != REPO
        or (base.get("repo") or {}).get("full_name") != REPO
    ):
        raise GateError(f"PR #{PR_NUMBER} is not the exact open candidate")
    if author["login"].casefold() == REVIEWER_LOGIN.casefold():
        raise GateError("Independent reviewer cannot be the PR author")
    # Follow the existing trusted advisory checker's independent human
    # review requirements. A newer decision on another SHA must not be
    # hidden by filtering the review history to the candidate first.
    matching = []
    for review in reviews:
        if not isinstance(review, dict) or not isinstance(review.get("user"), dict):
            raise GateError("PR review evidence malformed")
        reviewer = review["user"]
        login = reviewer.get("login")
        if not isinstance(login, str):
            raise GateError("PR review evidence malformed")
        if login.casefold() != REVIEWER_LOGIN.casefold():
            continue
        stamp = review.get("submitted_at")
        if not isinstance(stamp, str):
            raise GateError("Reviewer decision timestamp unavailable")
        try:
            parsed = datetime.strptime(stamp, "%Y-%m-%dT%H:%M:%SZ")
        except ValueError:
            raise GateError("Reviewer decision timestamp invalid") from None
        if parsed.strftime("%Y-%m-%dT%H:%M:%SZ") != stamp:
            raise GateError("Reviewer decision timestamp invalid")
        matching.append(review)
    matching.sort(key=lambda item: item["submitted_at"])
    if (
        not matching
        or (len(matching) > 1 and matching[-2]["submitted_at"] == matching[-1]["submitted_at"])
        or matching[-1].get("state") != "APPROVED"
        or matching[-1].get("commit_id") != CANDIDATE_SHA
        or matching[-1]["user"].get("type") != "User"
        or matching[-1].get("author_association") not in ("OWNER", "MEMBER", "COLLABORATOR")
    ):
        raise GateError("bizportal approval for the exact candidate SHA is pending")
    return {
        "pr": PR_NUMBER,
        "headSha": CANDIDATE_SHA,
        "baseSha": PR_BASE_SHA,
        "reviewer": REVIEWER_LOGIN,
        "reviewState": "APPROVED",
        "reviewSubmittedAt": matching[-1]["submitted_at"],
    }


def validate_compare(data: dict) -> dict:
    if not isinstance(data, dict):
        raise GateError("GitHub Compare evidence malformed")
    base = data.get("base_commit") or {}
    merge_base = data.get("merge_base_commit") or {}
    commits = data.get("commits")
    files = data.get("files")
    if (
        data.get("status") != "ahead"
        or data.get("ahead_by") != PR_COMMIT_COUNT
        or data.get("behind_by") != 0
        or data.get("total_commits") != PR_COMMIT_COUNT
        or base.get("sha") != PR_BASE_SHA
        or merge_base.get("sha") != PR_BASE_SHA
        or not isinstance(commits, list)
        or len(commits) != PR_COMMIT_COUNT
        or (commits[-1] or {}).get("sha") != CANDIDATE_SHA
        or not isinstance(files, list)
        or len(files) != len(EXPECTED_PR_FILES)
    ):
        raise GateError("PR-base ancestry or changed-file list is incomplete")
    actual = {}
    for entry in files:
        if not isinstance(entry, dict):
            raise GateError("Invalid changed-file entry")
        path = entry.get("filename")
        if not isinstance(path, str) or path in actual or entry.get("previous_filename"):
            raise GateError("Invalid, duplicate, or renamed changed path")
        actual[path] = entry.get("status")
    if actual != EXPECTED_PR_FILES:
        raise GateError("PR changed paths do not match the exact B001-06 allowlist")
    return {
        "prBaseSha": PR_BASE_SHA,
        "candidateSha": CANDIDATE_SHA,
        "aheadBy": PR_COMMIT_COUNT,
        "changedFileCount": len(actual),
        "changedFiles": sorted(actual),
    }


def validate_run_snapshot(run: dict, run_id: int, expected_name: str) -> dict:
    if (
        not isinstance(run, dict)
        or run.get("id") != run_id
        or run.get("name") != expected_name
        or run.get("head_sha") != CANDIDATE_SHA
        or run.get("head_branch") != PR_BRANCH
        or run.get("event") != "pull_request"
        or run.get("status") != "completed"
        or run.get("conclusion") != "success"
    ):
        raise GateError(expected_name + " is not PASS on the exact candidate SHA")
    return {"runId": run_id, "name": expected_name, "conclusion": "success"}


def validate_openclaw_advisory_snapshot(data: dict) -> dict:
    runs = data.get("workflow_runs") if isinstance(data, dict) else None
    if not isinstance(runs, list) or len(runs) > 100:
        raise GateError("OpenClaw Advisory Review run listing is unavailable or oversized")

    matches = []
    for run in runs:
        if not isinstance(run, dict):
            continue
        pull_requests = run.get("pull_requests")
        if not isinstance(pull_requests, list):
            continue
        exact_pr = any(
            isinstance(item, dict)
            and item.get("number") == PR_NUMBER
            and (item.get("head") or {}).get("sha") == CANDIDATE_SHA
            and (item.get("base") or {}).get("sha") == PR_BASE_SHA
            for item in pull_requests
        )
        head_repository = run.get("head_repository") or {}
        if (
            run.get("name") == OPENCLAW_ADVISORY_WORKFLOW_NAME
            and run.get("workflow_id") == OPENCLAW_ADVISORY_WORKFLOW_ID
            and run.get("head_sha") == CANDIDATE_SHA
            and run.get("head_branch") == PR_BRANCH
            and run.get("event") == "pull_request"
            and head_repository.get("full_name") == REPO
            and exact_pr
            and isinstance(run.get("run_number"), int)
            and isinstance(run.get("run_attempt"), int)
            and isinstance(run.get("id"), int)
        ):
            matches.append(run)

    if not matches:
        raise GateError(f"OpenClaw Advisory Review has no exact-head run for PR #{PR_NUMBER}")

    latest = max(
        matches,
        key=lambda item: (
            item["run_number"],
            item["run_attempt"],
            str(item.get("updated_at") or ""),
        ),
    )
    if latest.get("status") != "completed" or latest.get("conclusion") != "success":
        raise GateError(f"Latest OpenClaw Advisory Review for exact PR #{PR_NUMBER} head is not PASS")

    return {
        "runId": latest["id"],
        "runNumber": latest["run_number"],
        "runAttempt": latest["run_attempt"],
        "workflowId": OPENCLAW_ADVISORY_WORKFLOW_ID,
        "name": OPENCLAW_ADVISORY_WORKFLOW_NAME,
        "headSha": CANDIDATE_SHA,
        "conclusion": "success",
        "pr": PR_NUMBER,
    }


def validate_artifacts(data: dict) -> dict:
    artifacts = data.get("artifacts") if isinstance(data, dict) else None
    if not isinstance(artifacts, list):
        raise GateError("Candidate build artifact listing unavailable")
    matches = [
        item for item in artifacts
        if item.get("id") == ARTIFACT_ID
        and item.get("name") == ARTIFACT_NAME
        and item.get("digest") == ARTIFACT_DIGEST
        and item.get("expired") is False
    ]
    if len(matches) != 1:
        raise GateError("Exact candidate build artifact missing or digest changed")
    return {
        "artifactId": ARTIFACT_ID,
        "name": ARTIFACT_NAME,
        "sha256": ARTIFACT_DIGEST.removeprefix("sha256:"),
        "sizeBytes": matches[0].get("size_in_bytes"),
    }


def parse_env_file(path: Path) -> dict:
    if not path.is_file() or path.is_symlink():
        raise GateError("Dedicated DEV environment file unavailable")
    metadata = path.lstat()
    if metadata.st_uid != 0 or metadata.st_gid != 0 or stat.S_IMODE(metadata.st_mode) != 0o600:
        raise GateError("Dedicated DEV environment file ownership or permissions are unsafe")
    result = {}
    for line in path.read_text(encoding="utf-8").splitlines():
        stripped = line.strip()
        if not stripped or stripped.startswith("#") or "=" not in stripped:
            continue
        key, value = stripped.split("=", 1)
        result[key.strip()] = value.strip().strip('"').strip("'")
    return result


def docker_env(name: str) -> tuple[dict, dict]:
    raw = subprocess.check_output(["docker", "inspect", name], text=True, timeout=20)
    data = json.loads(raw)
    if not isinstance(data, list) or len(data) != 1:
        raise GateError("Docker container identity unavailable: " + name)
    item = data[0]
    values = {}
    for entry in (item.get("Config") or {}).get("Env") or []:
        if isinstance(entry, str) and "=" in entry:
            key, value = entry.split("=", 1)
            values[key] = value
    return item, values


def parse_nginx_model_route_port(config_text: str) -> int:
    if not isinstance(config_text, str) or not config_text or len(config_text) > 1_000_000:
        raise GateError("DEV Nginx configuration is unavailable or oversized")
    location_pattern = (
        r"(?m)^\s*location\s*=\s*"
        + re.escape(MODEL_COMPLETIONS_PATH)
        + r"\s*\{([^{}]*)\}"
    )
    blocks = re.findall(location_pattern, config_text)
    if len(blocks) != 1:
        raise GateError("DEV Nginx model-completions route is missing or duplicated")
    proxy_passes = re.findall(
        r"(?m)^\s*proxy_pass\s+http://127\.0\.0\.1:(\d+)\s*;",
        blocks[0],
    )
    all_proxy_passes = re.findall(r"(?m)^\s*proxy_pass\s+[^;]+;", blocks[0])
    if len(proxy_passes) != 1 or len(all_proxy_passes) != 1:
        raise GateError("DEV Nginx model route must have exactly one loopback proxy_pass")
    port = int(proxy_passes[0])
    if not 1024 <= port <= 65535:
        raise GateError("DEV Nginx model route port is invalid")
    return port


def read_dev_model_route_port() -> int:
    if not NGINX_DEV_SITE.is_file():
        raise GateError("DEV Nginx site configuration is unavailable")
    if NGINX_DEV_SITE.is_symlink():
        target = NGINX_DEV_SITE.resolve(strict=True)
        if target.parent != Path("/etc/nginx/sites-available"):
            raise GateError("DEV Nginx symlink target is outside the approved sites-available directory")
    else:
        target = NGINX_DEV_SITE
        if target.parent != Path("/etc/nginx/sites-enabled"):
            raise GateError("DEV Nginx site file is outside the approved sites-enabled directory")
    metadata = target.stat()
    if metadata.st_uid != 0 or metadata.st_gid != 0 or metadata.st_mode & 0o022:
        raise GateError("DEV Nginx site configuration ownership or permissions are unsafe")
    return parse_nginx_model_route_port(target.read_text(encoding="utf-8"))


def validate_routed_policy_container(item: dict, port: int) -> dict:
    if not isinstance(item, dict):
        raise GateError("Routed DEV model gateway container is malformed")
    name = str(item.get("Name") or "").lstrip("/")
    if not name.startswith("core-ai-usage-policy-dev"):
        raise GateError("Nginx model route does not target the approved DEV usage-policy container")
    state = item.get("State") or {}
    health = (state.get("Health") or {}).get("Status")
    if state.get("Status") != "running" or not state.get("Running") or health != "healthy":
        raise GateError("Nginx-routed DEV model gateway must be running and Docker-healthy")
    host = item.get("HostConfig") or {}
    if host.get("NetworkMode") != "ai-core-workers_control":
        raise GateError("Nginx-routed DEV model gateway network is unexpected")
    if host.get("ReadonlyRootfs") is not True or "no-new-privileges" not in (host.get("SecurityOpt") or []):
        raise GateError("Nginx-routed DEV model gateway security posture is unsafe")
    if "ALL" not in (host.get("CapDrop") or []):
        raise GateError("Nginx-routed DEV model gateway must drop all capabilities")
    bindings = (host.get("PortBindings") or {}).get("3000/tcp") or []
    matching = [
        binding for binding in bindings
        if binding.get("HostIp") == "127.0.0.1" and binding.get("HostPort") == str(port)
    ]
    if len(matching) != 1:
        raise GateError("Nginx model route does not match exactly one container loopback port binding")
    return {"containerId": item.get("Id"), "containerName": name, "hostPort": port, "health": health}


def docker_routed_policy_container(port: int) -> tuple[dict, dict, dict]:
    ids = subprocess.check_output(["docker", "ps", "-aq"], text=True, timeout=20).splitlines()
    if not ids or len(ids) > 200:
        raise GateError("Docker container inventory is empty or oversized")
    raw = subprocess.check_output(["docker", "inspect", *ids], text=True, timeout=30)
    items = json.loads(raw)
    matches = []
    for item in items:
        host = item.get("HostConfig") or {}
        bindings = (host.get("PortBindings") or {}).get("3000/tcp") or []
        if any(
            binding.get("HostIp") == "127.0.0.1" and binding.get("HostPort") == str(port)
            for binding in bindings
        ):
            matches.append(item)
    if len(matches) != 1:
        raise GateError("DEV Nginx model route does not resolve to exactly one Docker container")
    item = matches[0]
    route = validate_routed_policy_container(item, port)
    env = {}
    for entry in (item.get("Config") or {}).get("Env") or []:
        if isinstance(entry, str) and "=" in entry:
            key, value = entry.split("=", 1)
            env[key] = value
    return item, env, route


def validate_b00106_flags(env: dict, require_production_workers_off: bool = True) -> None:
    mode = str(env.get("AI_AGENT_RUNTIME_OPENAI_APPROVAL_MODE", "")).strip().lower()
    if mode not in ("", "disabled"):
        raise GateError("OpenAI approval mode is not default-OFF")
    if str(env.get("AI_AGENT_RUNTIME_OPENAI_APPROVED_SERVICE_IDS", "")).strip():
        raise GateError("OpenAI approved service allowlist is not empty")
    if truthy(env.get("B00106_REVIEWER_ISSUANCE_ENABLED", "false")):
        raise GateError("B001-06 reviewer credential issuance is enabled")
    for key, value in env.items():
        if key.startswith("B00106_") and (
            key.endswith(("_ENABLED", "_ACTIVE")) or "WORKER" in key or "DISPATCH" in key
        ) and truthy(value):
            raise GateError("B001-06 activation flag is enabled: " + key)
    if require_production_workers_off and truthy(env.get("AI_PRODUCTION_WORKERS_ALLOWED", "false")):
        raise GateError("Production worker dispatch is enabled")


def read_worker_flags(env: dict) -> dict:
    result = {}
    for key in ("AI_DEV_SAFE_WORKERS_ENABLED", "AI_DISPATCHER_ENABLED"):
        value = str(env.get(key, "")).strip().lower()
        if value not in ("true", "false"):
            raise GateError("Existing DEV worker flag is not explicit: " + key)
        result[key] = value
    return result


def validate_dev_worker_flags_off(env: dict) -> dict:
    actual = read_worker_flags(env)
    if actual != DEV_WORKER_FLAGS_OFF:
        raise GateError("DEV safe workers and dispatcher must be explicitly OFF")
    return actual


def read_health(url: str) -> tuple[int, dict, dict]:
    request = Request(url, headers={"Accept": "application/json", "User-Agent": "CST-B00106-Release/1.0"})
    try:
        with urlopen(request, timeout=12) as response:
            body = json.loads(response.read(1024 * 1024))
            return response.status, dict(response.headers.items()), body
    except (OSError, ValueError, TypeError):
        raise GateError("Health endpoint unavailable: " + url) from None


def header_sha(headers: dict) -> str:
    for key, value in headers.items():
        if key.lower() == "x-cst-commit-sha":
            return str(value).strip()
    return ""


def load_release_module():
    if not RELEASE_SCRIPT.is_file() or RELEASE_SCRIPT.is_symlink():
        raise GateError("Existing VPS canary/rollback engine unavailable")
    metadata = RELEASE_SCRIPT.lstat()
    if metadata.st_uid != 0 or metadata.st_gid != 0 or metadata.st_mode & 0o022:
        raise GateError("Existing VPS release engine ownership or permissions are unsafe")
    sys.path.insert(0, str(RELEASE_SCRIPT.parent))
    spec = importlib.util.spec_from_file_location("cst_vps_dev_release_engine", RELEASE_SCRIPT)
    if spec is None or spec.loader is None:
        raise GateError("Unable to load existing VPS release engine")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def preflight() -> dict:
    if os.geteuid() != 0:
        raise GateError("Preflight must run as root on srv1792369")
    if RECEIPT_ROOT.is_symlink() or RECEIPT_ROOT.parent.is_symlink():
        raise GateError("Release receipt path contains a symlink")
    receipt_path = RECEIPT_ROOT / (CANDIDATE_SHA + ".json")
    if receipt_path.exists() or receipt_path.is_symlink():
        raise GateError("A release receipt already exists for this immutable candidate")
    pr = github_json(f"/repos/{REPO}/pulls/{PR_NUMBER}")
    reviews = github_json(f"/repos/{REPO}/pulls/{PR_NUMBER}/reviews")
    approval = validate_pr_snapshot(pr, reviews)
    openclaw_advisory = validate_openclaw_advisory_snapshot(
        github_json(f"/repos/{REPO}/actions/runs?head_sha={CANDIDATE_SHA}&per_page=100")
    )
    baseline_source = validate_live_baseline_source()

    # The PR base ref is available to GitHub Compare. The deployed live
    # baseline is verified separately from the root-owned VPS source checkout
    # and again against the exact candidate tree during execution.
    compare = github_json(f"/repos/{REPO}/compare/{PR_BASE_SHA}...{CANDIDATE_SHA}")
    comparison = validate_compare(compare)

    runs = [
        validate_run_snapshot(github_json(f"/repos/{REPO}/actions/runs/{run_id}"), run_id, name)
        for run_id, name in CI_RUNS.items()
    ]
    artifact = validate_artifacts(
        github_json(f"/repos/{REPO}/actions/runs/{ARTIFACT_RUN_ID}/artifacts")
    )

    release = load_release_module()
    values = parse_env_file(release.ENV)
    validate_b00106_flags(values, require_production_workers_off=False)

    dev_item, dev_env = docker_env(release.DEV)
    if not (dev_item.get("State") or {}).get("Running"):
        raise GateError("Current DEV container is not running")
    dev_label = ((dev_item.get("Config") or {}).get("Labels") or {}).get("cst.dev.commit")
    if dev_label != BASELINE_SHA:
        raise GateError("Current DEV container label is not the exact rollback baseline")
    validate_b00106_flags(dev_env)
    baseline_worker_flags = read_worker_flags(dev_env)

    policy_host_port = read_dev_model_route_port()
    policy_item, policy_env, policy_route = docker_routed_policy_container(policy_host_port)
    validate_b00106_flags(policy_env)
    if (
        str(policy_env.get("AI_AGENT_RUNTIME_OPENAI_APPROVAL_MODE", "")).strip().lower() != "disabled"
        or str(policy_env.get("AI_AGENT_RUNTIME_OPENAI_APPROVED_SERVICE_IDS", "")).strip()
    ):
        raise GateError("Nginx-routed DEV model gateway is not OpenAI default-OFF")

    local_status, local_headers, local_body = release.endpoint(18082)
    if (
        local_status != 200
        or local_headers.get("X-CST-Commit-SHA", "") != BASELINE_SHA
        or json.loads(local_body).get("status") != "ok"
    ):
        raise GateError("Local DEV runtime is not healthy at the exact rollback baseline")

    public_status, public_headers, public_body = read_health("https://" + DEV_DOMAIN + "/api/healthz")
    if (
        public_status != 200
        or header_sha(public_headers) != BASELINE_SHA
        or public_body.get("status") != "ok"
    ):
        raise GateError("Public DEV runtime is not healthy at the exact rollback baseline")

    prod_item = release.inspect(release.PROD)
    task_item = release.inspect("ai-task-production")
    if not prod_item["State"]["Running"] or not release.check_prod():
        raise GateError("PROD AI Core is not healthy before DEV release")
    task_public_status, _, task_public_body = read_health(
        "https://" + TASK_PROD_DOMAIN + "/api/healthz"
    )
    task_prod_health = validate_task_prod_health(
        task_item, task_public_status, task_public_body
    )
    prod_status, prod_headers, prod_body = read_health("https://" + PROD_DOMAIN + "/api/healthz")
    if prod_status != 200 or prod_body.get("status") != "ok":
        raise GateError("Public PROD health check failed")
    prod_sha = header_sha(prod_headers)
    if not re.fullmatch(r"[0-9a-f]{40}", prod_sha):
        raise GateError("Public PROD SHA unavailable")

    return {
        "candidateSha": CANDIDATE_SHA,
        "baselineSha": BASELINE_SHA,
        "approval": approval,
        "openClawAdvisory": openclaw_advisory,
        "comparison": comparison,
        "baselineSource": baseline_source,
        "ci": runs,
        "artifact": artifact,
        "devContainerId": dev_item["Id"],
        "policyContainerId": policy_item["Id"],
        "policyContainerName": policy_route["containerName"],
        "policyHostPort": policy_route["hostPort"],
        "taskProdContainerId": task_item["Id"],
        "taskProdHealth": task_prod_health,
        "prodContainerId": prod_item["Id"],
        "prodSha": prod_sha,
        "baselineWorkerFlags": baseline_worker_flags,
        "devRuntimeMode": dev_env.get("AI_AGENT_RUNTIME_OPENAI_APPROVAL_MODE", "<unset>") or "<unset>",
        "reviewerIssuance": dev_env.get("B00106_REVIEWER_ISSUANCE_ENABLED", "<unset>") or "<unset>",
    }


def git_run(*args, cwd: Path | None = None) -> str:
    result = subprocess.run(
        ["git", *args], cwd=str(cwd) if cwd else None,
        check=True, text=True, capture_output=True, timeout=120,
    )
    return result.stdout.strip()


def validate_live_baseline_identity(head: str, status: str, object_type: str) -> dict:
    if head != BASELINE_SHA:
        raise GateError("Existing VPS source checkout is not the exact live DEV baseline")
    if status:
        raise GateError("Existing VPS source checkout has tracked changes")
    if object_type != "commit":
        raise GateError("Exact live DEV baseline commit object is unavailable")
    return {
        "sourcePath": str(BASELINE_SOURCE),
        "baselineSha": BASELINE_SHA,
        "trackedTreeClean": True,
        "untrackedFilesIgnored": True,
        "objectType": "commit",
    }


def validate_live_baseline_source() -> dict:
    if BASELINE_SOURCE.is_symlink():
        raise GateError("Existing VPS source checkout is a symlink")
    metadata = BASELINE_SOURCE.lstat()
    if (
        not stat.S_ISDIR(metadata.st_mode)
        or metadata.st_uid != 0
        or metadata.st_gid != 0
        or metadata.st_mode & 0o022
    ):
        raise GateError("Existing VPS source checkout ownership or permissions are unsafe")
    head = git_run("-C", str(BASELINE_SOURCE), "rev-parse", "HEAD")
    status = git_run("-C", str(BASELINE_SOURCE), "status", "--porcelain", "--untracked-files=no")
    object_type = git_run("-C", str(BASELINE_SOURCE), "cat-file", "-t", BASELINE_SHA)
    return validate_live_baseline_identity(head, status, object_type)


def validate_baseline_candidate_diff(commit_count: int, actual: dict) -> dict:
    if commit_count != LIVE_COMMIT_COUNT:
        raise GateError(f"Live baseline to candidate ancestry must contain exactly {LIVE_COMMIT_COUNT} commits")
    if actual != EXPECTED_FILES:
        raise GateError(f"Local candidate tree does not match the exact {len(EXPECTED_FILES)}-file baseline allowlist")
    return {
        "baselineSha": BASELINE_SHA,
        "candidateSha": CANDIDATE_SHA,
        "commitCount": commit_count,
        "changedFileCount": len(actual),
        "changedFiles": sorted(actual),
    }


def prepare_candidate_source() -> Path:
    if SOURCE_ROOT.is_symlink():
        raise GateError("Isolated candidate source root is a symlink")
    SOURCE_ROOT.mkdir(mode=0o700, parents=True, exist_ok=True)
    root_meta = SOURCE_ROOT.lstat()
    if not stat.S_ISDIR(root_meta.st_mode) or root_meta.st_uid != 0 or root_meta.st_gid != 0 or root_meta.st_mode & 0o077:
        raise GateError("Isolated candidate source root ownership or permissions are unsafe")
    validate_live_baseline_source()
    source = SOURCE_ROOT / CANDIDATE_SHA
    if source.is_symlink():
        raise GateError("Isolated candidate source path is a symlink")
    new_source = not source.exists()
    if new_source:
        source.mkdir(mode=0o700)
        git_run("init", str(source))
        git_run("-C", str(source), "remote", "add", "origin", REPO_URL)
    else:
        source_meta = source.lstat()
        if not stat.S_ISDIR(source_meta.st_mode) or source_meta.st_uid != 0 or source_meta.st_gid != 0 or source_meta.st_mode & 0o077 or not (source / ".git").is_dir():
            raise GateError("Isolated candidate source path is not a safe root-owned Git worktree")
        if git_run("-C", str(source), "rev-parse", "HEAD") != CANDIDATE_SHA:
            raise GateError("Existing isolated candidate source has a different SHA")
        if git_run("-C", str(source), "status", "--porcelain"):
            raise GateError("Existing isolated candidate source is dirty")
        if git_run("-C", str(source), "remote", "get-url", "origin") != REPO_URL:
            raise GateError("Existing isolated candidate source has an unexpected origin")

    # GitHub's shallow PR ref omits the deployed baseline commit object.
    # Import that exact object from the already-validated live DEV checkout
    # before fetching the PR head. --update-shallow is required because the
    # live checkout itself is shallow at the deployed baseline.
    git_run(
        "-C", str(source), "fetch", "--update-shallow", "--no-tags",
        str(BASELINE_SOURCE), "HEAD:refs/remotes/cst/live-baseline",
    )
    if git_run("-C", str(source), "rev-parse", "refs/remotes/cst/live-baseline") != BASELINE_SHA:
        raise GateError("Imported live baseline ref does not match the deployed DEV SHA")
    git_run("-C", str(source), "cat-file", "-e", BASELINE_SHA + "^{commit}")

    git_run("-C", str(source), "fetch", "--depth=20", "origin", f"refs/pull/{PR_NUMBER}/head")
    if new_source:
        git_run("-C", str(source), "checkout", "--detach", CANDIDATE_SHA)
    elif git_run("-C", str(source), "rev-parse", "HEAD") != CANDIDATE_SHA:
        raise GateError("Existing isolated candidate source has a different SHA")

    git_run("-C", str(source), "merge-base", "--is-ancestor", BASELINE_SHA, CANDIDATE_SHA)
    commit_count = int(git_run("-C", str(source), "rev-list", "--count", BASELINE_SHA + ".." + CANDIDATE_SHA))
    changed = git_run("-C", str(source), "diff", "--name-status", BASELINE_SHA, CANDIDATE_SHA)
    actual = {}
    for line in changed.splitlines():
        parts = line.split("\t")
        if len(parts) != 2:
            raise GateError("Local Git diff contains a rename or malformed entry")
        actual[parts[1]] = {"A": "added", "M": "modified"}.get(parts[0], parts[0])
    validate_baseline_candidate_diff(commit_count, actual)
    if git_run("-C", str(source), "status", "--porcelain"):
        raise GateError("Isolated candidate source is not clean")
    return source


def systemd_active(unit: str) -> bool:
    return subprocess.run(
        ["systemctl", "is-active", "--quiet", unit],
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=10,
    ).returncode == 0


def existing_mounts(release, values: dict) -> tuple[tuple, tuple, bool]:
    reader_mounts = ()
    worker_mounts = ()
    reader_enabled = release.validate_release_environment(values)
    if reader_enabled:
        release.validate_custody_configuration(values)
        if not systemd_active("gpt02-owner-ledger-credential-loader.service"):
            raise GateError("Existing Owner reader credential loader is not active; refusing to start it")
        reader_mounts = (
            release.get_reader_mounts(enabled=True, environment="development", production=False)
            + release.get_custody_mounts()
        )
        release.verify_gpt02_reader_ipv6_network()
    if release.validate_worker_issuer_environment(values):
        release.validate_worker_issuer_configuration(values)
        if not systemd_active("gpt02-reader-custody-worker-attestor-key-loader.service"):
            raise GateError("Existing worker attestor loader is not active; refusing to start it")
        worker_mounts = release.get_worker_issuer_mounts(
            enabled=True, environment="development", production=False,
        )
    return tuple(reader_mounts), tuple(worker_mounts), reader_enabled


def start_backport_container(release, name: str, port: int, image: str, sha: str,
                             safe_workers: str, dispatcher: str) -> None:
    if safe_workers != "false" or dispatcher != "false":
        raise GateError("B001-06 isolated DEV release requires both DEV worker flags OFF")
    values = release.env_guard()
    validate_b00106_flags(values, require_production_workers_off=False)
    reader_mounts, worker_mounts, reader_enabled = existing_mounts(release, values)
    handoff_state = release.prepare_handoff_state(values, name)
    args = [
        "docker", "run", "-d", "--name", name, "--restart", "unless-stopped",
        "--network", release.DEV_NETWORK,
        *reader_mounts, *worker_mounts,
        "--group-add", "999",
        "--mount", "type=bind,source=/run/gpt02-issuer-reader,target=/run/gpt02-issuer-reader,readonly",
        "--publish", f"127.0.0.1:{port}:3000",
        "--memory", "1536m", "--memory-swap", "1536m", "--cpus", "0.8",
        "--pids-limit", "256", "--security-opt", "no-new-privileges", "--cap-drop", "ALL",
        "--env-file", str(release.ENV), *handoff_state,
        "-e", "APP_ENV=development", "-e", "NODE_ENV=development",
        "-e", "PORT=3000", "-e", "SERVE_STATIC_FRONTEND=true",
        "-e", "GPT02_ISSUER_READER_SOCKET_GID=999",
        "-e", "PUBLIC_APP_URL=https://" + release.DOMAIN,
        "-e", "ALLOWED_ORIGINS=https://" + release.DOMAIN,
        "-e", "AI_PRODUCTION_WORKERS_ALLOWED=false",
        "-e", "AI_DEV_SAFE_WORKERS_ENABLED=" + safe_workers,
        "-e", "AI_DISPATCHER_ENABLED=" + dispatcher,
        "-e", "AI_SCHEDULER_ENABLED=false",
        "-e", "AI_INCIDENT_WATCHER_ENABLED=false",
        "-e", "AI_PROVIDER_BILLING_MONITOR_ENABLED=false",
        "-e", "GCP_OLLAMA_AUTOSTART_ENABLED=false",
        "-e", "GCP_CODING_WORKER_AUTOSTART_ENABLED=false",
        "-e", "OLLAMA_WORKER_RUNTIME_ENABLED=false",
        "-e", "AI_AGENT_RUNTIME_OPENAI_APPROVAL_MODE=disabled",
        "-e", "AI_AGENT_RUNTIME_OPENAI_APPROVED_SERVICE_IDS=",
        "-e", "B00106_REVIEWER_ISSUANCE_ENABLED=false",
        "--label", "cst.dev.commit=" + sha,
        image,
    ]
    release.command(*args)
    if reader_enabled:
        release.command("docker", "network", "connect", release.GPT02_READER_IPV6_NETWORK, name)


def verify_container_flags(name: str) -> dict:
    _, env = docker_env(name)
    validate_b00106_flags(env)
    actual_workers = validate_dev_worker_flags_off(env)
    if env.get("AI_AGENT_RUNTIME_OPENAI_APPROVAL_MODE") != "disabled":
        raise GateError("OpenAI approval mode is not explicitly disabled in the candidate")
    if env.get("AI_AGENT_RUNTIME_OPENAI_APPROVED_SERVICE_IDS", ""):
        raise GateError("OpenAI service allowlist is not empty in the candidate")
    if env.get("B00106_REVIEWER_ISSUANCE_ENABLED") != "false":
        raise GateError("B001-06 reviewer issuance is not explicitly OFF")
    return {
        "openAiApprovalMode": "disabled",
        "approvedServiceIds": "empty",
        "reviewerIssuance": "false",
        "devWorkerFlags": actual_workers,
    }



def write_receipt(report: dict, rollback: str, prod_sha: str) -> Path:
    if RECEIPT_ROOT.is_symlink() or RECEIPT_ROOT.parent.is_symlink():
        raise GateError("Release receipt path contains a symlink")
    RECEIPT_ROOT.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    os.chmod(RECEIPT_ROOT.parent, 0o700)
    RECEIPT_ROOT.mkdir(mode=0o700, exist_ok=True)
    os.chmod(RECEIPT_ROOT, 0o700)
    receipt = {
        "kind": "CST_B00106_ISOLATED_DEV_RELEASE_V1",
        "candidateSha": CANDIDATE_SHA,
        "baselineSha": BASELINE_SHA,
        "pr": PR_NUMBER,
        "reviewer": REVIEWER_LOGIN,
        "reviewState": "APPROVED",
        "openClawAdvisoryWorkflowPass": True,
        "openClawAdvisoryRun": report["openClawAdvisory"],
        # The advisory workflow checks exact-head receipt format and review
        # state; it does not cryptographically authenticate OpenClaw provenance.
        "openClawAdvisoryReceiptVerified": False,
        "reviewerProvenanceVerified": False,
        "reviewerSignatureVerified": False,
        "releaseScope": "DEV_ONLY",
        "ci": report["ci"],
        "artifact": report["artifact"],
        "prodShaUnchanged": prod_sha,
        "rollbackContainer": rollback,
        "policyGatewayContainerId": report["policyContainerId"],
        "policyGatewayContainerName": report["policyContainerName"],
        "policyGatewayHostPort": report["policyHostPort"],
        "openAiApprovalMode": "disabled",
        "approvedServiceIds": "empty",
        "reviewerIssuance": "false",
        "devSafeWorkersEnabled": False,
        "devDispatcherEnabled": False,
        "baselineWorkerFlags": report["baselineWorkerFlags"],
        "otpActivated": False,
        "event13Activated": False,
        "b00106WorkerDispatchActivated": False,
        "databaseMigrationApplied": False,
        "createdAtUtc": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
    }
    path = RECEIPT_ROOT / (CANDIDATE_SHA + ".json")
    if path.exists() or path.is_symlink():
        raise GateError("Release receipt already exists; refusing duplicate execution")
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as handle:
        json.dump(receipt, handle, indent=2, sort_keys=True)
        handle.write("\n")
        handle.flush()
        os.fsync(handle.fileno())
    return path


def finalize_backport(release, canary, complete, rollback, previous_static,
                      tempstatic, report) -> None:
    """Restore verified baseline before best-effort cleanup of QA artifacts."""
    try:
        if not complete and rollback:
            exists = subprocess.run(
                ["docker", "inspect", rollback],
                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=20,
            ).returncode == 0
            if not exists:
                raise GateError("Automatic rollback container is missing")
            if release.inspect(rollback)["Id"] != report["devContainerId"]:
                raise GateError("Automatic rollback backup identity mismatch")
            release.remove(release.DEV)
            release.command("docker", "rename", rollback, release.DEV)
            release.command("docker", "start", release.DEV)
            if previous_static and previous_static.exists():
                if release.STATIC.exists():
                    shutil.rmtree(release.STATIC)
                previous_static.rename(release.STATIC)
            if release.inspect(release.DEV)["Id"] != report["devContainerId"]:
                raise GateError("Automatic rollback restored a different DEV container")
            release.wait(18082, BASELINE_SHA)
            release.smoke(18082)
            release.verify_https_local(BASELINE_SHA)
            rollback_status, rollback_headers, rollback_body = read_health(
                "https://" + DEV_DOMAIN + "/api/healthz"
            )
            if (
                rollback_status != 200
                or header_sha(rollback_headers) != BASELINE_SHA
                or rollback_body.get("status") != "ok"
            ):
                raise GateError("Automatic rollback public exact-SHA verification failed")
            print("VPS_B00106_BACKPORT=ROLLED_BACK_VERIFIED", file=sys.stderr)
        elif not complete:
            print("VPS_B00106_BACKPORT=NO_SWAP_ORIGINAL_DEV_PRESERVED", file=sys.stderr)
    finally:
        # Cleanup failures must not interrupt recovery or mask a rollback error.
        try:
            release.remove(canary)
        except Exception as exc:
            print("VPS_B00106_BACKPORT=CANARY_CLEANUP_FAILED " + type(exc).__name__,
                  file=sys.stderr)
        try:
            if tempstatic.exists():
                shutil.rmtree(tempstatic)
        except Exception as exc:
            print("VPS_B00106_BACKPORT=STATIC_CLEANUP_FAILED " + type(exc).__name__,
                  file=sys.stderr)


def execute() -> None:
    if fcntl is None:
        raise GateError("Deployment execution is supported only on the Linux VPS")
    release = load_release_module()
    with open(RELEASE_LOCK, "a+", encoding="utf-8") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        # Recheck all release gates after acquiring the shared deployment lock.
        report = preflight()
        source = prepare_candidate_source()
        release.SRC = source
        image = "core-ai-dev:b00106-" + CANDIDATE_SHA[:12]
        image_exists = subprocess.run(
            ["docker", "image", "inspect", image],
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=20,
        ).returncode == 0
        if image_exists:
            embedded = release.command(
                "docker", "run", "--rm", "--network", "none",
                "--entrypoint", "cat", image, "/app/.cst-build-sha", output=True,
            )
            if embedded != CANDIDATE_SHA:
                raise GateError("Existing B001-06 image has a different embedded SHA")
        else:
            dockerfile = release.prepare_offline_dockerfile()
            try:
                release.command(
                    "docker", "buildx", "build", "--builder", "cst-dev-build-limited",
                    "--progress", "plain", "--load",
                    "--build-context", "corepack=" + str(release.COREPACK_CACHE),
                    "--build-arg", "GITHUB_SHA=" + CANDIDATE_SHA,
                    "-t", image, "-f", dockerfile, ".", cwd=source,
                )
            finally:
                dockerfile.unlink(missing_ok=True)
            embedded = release.command(
                "docker", "run", "--rm", "--network", "none",
                "--entrypoint", "cat", image, "/app/.cst-build-sha", output=True,
            )
            if embedded != CANDIDATE_SHA:
                raise GateError("Built image provenance SHA mismatch")

        canary = "cst-dev-canary-" + CANDIDATE_SHA[:12]
        release.remove(canary)
        tempstatic = Path(tempfile.mkdtemp(prefix=".dev-aicore-b00106-next-", dir="/var/www"))
        rollback = None
        previous_static = None
        complete = False
        try:
            start_backport_container(release, canary, 18084, image, CANDIDATE_SHA, "false", "false")
            release.wait(18084, CANDIDATE_SHA)
            release.smoke(18084)
            verify_container_flags(canary)

            # Recheck PR approval, CI, public/local baseline, and PROD identity
            # after the canary but immediately before the live-container swap.
            latest = preflight()
            for key in ("devContainerId", "policyContainerId", "policyContainerName", "policyHostPort", "prodContainerId", "taskProdContainerId", "taskProdHealth", "prodSha", "baselineWorkerFlags"):
                if latest[key] != report[key]:
                    raise GateError("Release baseline changed during canary: " + key)

            release.command(
                "docker", "cp", canary + ":/app/artifacts/api-server/dist/public/.",
                str(tempstatic) + "/",
            )
            if not (tempstatic / "index.html").is_file() or not (tempstatic / "assets").is_dir():
                raise GateError("Verified candidate frontend artifacts are missing")
            release.preserve_issue159_approval_ui(tempstatic)
            release.preserve_gpt02_worker_approval_ui(tempstatic)
            tempstatic.chmod(0o755)
            for entry in tempstatic.rglob("*"):
                entry.chmod(0o755 if entry.is_dir() else 0o644)

            rollback_candidate = "core-ai-dev-prev-" + time.strftime("%Y%m%d%H%M%S", time.gmtime())
            release.command("docker", "rename", release.DEV, rollback_candidate)
            rollback = rollback_candidate
            release.command("docker", "stop", "--time", "15", rollback)
            start_backport_container(
                release, release.DEV, 18082, image, CANDIDATE_SHA,
                DEV_WORKER_FLAGS_OFF["AI_DEV_SAFE_WORKERS_ENABLED"],
                DEV_WORKER_FLAGS_OFF["AI_DISPATCHER_ENABLED"],
            )
            release.wait(18082, CANDIDATE_SHA)
            release.smoke(18082)
            verify_container_flags(release.DEV)

            previous_static = Path(
                "/var/www/.dev-aicore-prev-" + time.strftime("%Y%m%d%H%M%S", time.gmtime())
            )
            release.STATIC.rename(previous_static)
            tempstatic.rename(release.STATIC)
            release.verify_https_local(CANDIDATE_SHA)

            public_status, public_headers, public_body = read_health(
                "https://" + DEV_DOMAIN + "/api/healthz"
            )
            if (
                public_status != 200
                or header_sha(public_headers) != CANDIDATE_SHA
                or public_body.get("status") != "ok"
            ):
                raise GateError("Public DEV did not converge to the exact candidate SHA")

            after_prod = release.inspect(release.PROD)
            after_task = release.inspect("ai-task-production")
            task_public_status, _, task_public_body = read_health(
                "https://" + TASK_PROD_DOMAIN + "/api/healthz"
            )
            validate_task_prod_health(after_task, task_public_status, task_public_body)
            if after_prod["Id"] != report["prodContainerId"] or not release.check_prod():
                raise GateError("PROD AI Core identity or health changed during DEV release")
            if after_task["Id"] != report["taskProdContainerId"]:
                raise GateError("AI Task PROD identity changed during DEV release")
            prod_status, prod_headers, prod_body = read_health(
                "https://" + PROD_DOMAIN + "/api/healthz"
            )
            if (
                prod_status != 200
                or header_sha(prod_headers) != report["prodSha"]
                or prod_body.get("status") != "ok"
            ):
                raise GateError("Public PROD SHA or health changed during DEV release")

            policy_port_after = read_dev_model_route_port()
            policy_after, policy_env_after, policy_route_after = docker_routed_policy_container(policy_port_after)
            if (
                policy_after["Id"] != report["policyContainerId"]
                or policy_route_after["containerName"] != report["policyContainerName"]
                or policy_port_after != report["policyHostPort"]
            ):
                raise GateError("Nginx-routed DEV model gateway identity or route changed")
            validate_b00106_flags(policy_env_after)
            if (
                str(policy_env_after.get("AI_AGENT_RUNTIME_OPENAI_APPROVAL_MODE", "")).strip().lower() != "disabled"
                or str(policy_env_after.get("AI_AGENT_RUNTIME_OPENAI_APPROVED_SERVICE_IDS", "")).strip()
            ):
                raise GateError("Nginx-routed DEV model gateway is not OpenAI default-OFF after DEV release")
            receipt = write_receipt(report, rollback, report["prodSha"])
            complete = True
            print(
                "VPS_B00106_BACKPORT=PASS"
                + " candidate_sha=" + CANDIDATE_SHA
                + " baseline_sha=" + BASELINE_SHA
                + " prod_unchanged=PASS"
                + " openai=OFF reviewer_issuance=OFF otp=OFF event13=OFF"
                + " b00106_worker_dispatch=OFF rollback=" + rollback
                + " receipt=" + str(receipt)
            )
        finally:
            finalize_backport(release, canary, complete, rollback,
                              previous_static, tempstatic, report)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    group = parser.add_mutually_exclusive_group(required=True)
    group.add_argument("--preflight", action="store_true", help="Read-only checks; never deploys")
    group.add_argument("--execute", action="store_true", help="Deploy the one pinned candidate to DEV")
    parser.add_argument(
        "--owner-approved", action="store_true",
        help="Required explicit Owner authorization for the one-shot DEV deployment",
    )
    args = parser.parse_args()
    if args.preflight and args.owner_approved:
        parser.error("--owner-approved is only valid with --execute")
    if args.execute and not args.owner_approved:
        parser.error("--execute requires --owner-approved")
    try:
        if args.preflight:
            report = preflight()
            print(json.dumps({"decision": "PREFLIGHT_PASS", **report}, indent=2, sort_keys=True))
            return 0
        print("PREFLIGHT_AND_EXECUTION_GATES_REQUIRED exact candidate, independent approval, CI and baseline")
        execute()
        return 0
    except (GateError, OSError, ValueError, TypeError, KeyError, subprocess.SubprocessError) as error:
        print("VPS_B00106_BACKPORT=BLOCKED " + str(error), file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
