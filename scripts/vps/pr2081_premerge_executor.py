#!/usr/bin/env python3
"""Dedicated bounded review-only canary; never replaces shared DEV or PROD.

Source candidate only until distinct reviewed & approved installation.
No credential provisioning, native review dispatch, migrations or ACK signing.
"""
import argparse
import base64
import fcntl
import hashlib
import json
import os
import re
import signal
import stat
import subprocess
import time
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import urlparse, unquote
from urllib.request import build_opener, ProxyHandler, HTTPRedirectHandler
from urllib.error import HTTPError, URLError

import pr2081_premerge_admission as admission

NAME = "cst-pr2081-review-only"
NETWORK = "cst-pr2081-review-only"
BASELINE = "0f9f3508b359cdf03ff6271d53190d7ed19d6f68"
DEV_PROJECT = "xssrfshdrtdfupgqwfdw"
INSTALL = Path("/usr/local/sbin/cst-pr2081-premerge-executor.py")
CONFIG = Path("/etc/cst/pr2081-premerge-executor.json")
LOCK = Path("/run/lock/cst-vps-dev-release.lock")
PROTECTED = ("core-ai-dev", "ai-core-prod-api", "ai-task-production")
DOCKER = ("docker", "--host", "unix:///var/run/docker.sock")
SECRET_KEYS = {"SUPABASE_DATABASE_URL_DEV","SESSION_SECRET","CST_OWNER_REVIEW_GITHUB_READ_TOKEN",
               "CST_OWNER_REVIEWER_PUBLIC_KEY"}
FLAGS = {
    "APP_ENV": "development", "NODE_ENV": "development", "PORT": "3000",
    "AI_DEV_BACKGROUND_RUNTIME_ENABLED": "false",
    "AI_CORE_DEV_CONTINUITY_ENABLED": "false",
    "AI_DEV_SAFE_WORKERS_ENABLED": "false", "AI_DISPATCHER_ENABLED": "false",
    "AI_SCHEDULER_ENABLED": "false", "AI_INCIDENT_WATCHER_ENABLED": "false",
    "AI_PROVIDER_BILLING_MONITOR_ENABLED": "false", "AI_PRODUCTION_WORKERS_ALLOWED": "false",
    "OLLAMA_WORKER_RUNTIME_ENABLED": "false", "GCP_OLLAMA_AUTOSTART_ENABLED": "false",
    "GCP_OLLAMA_REMOTE_AUTOSTOP_ENABLED": "false", "GCP_CODING_WORKER_AUTOSTART_ENABLED": "false",
    "ZEROLLM_ENABLED": "false", "ZEROLLM_REQUIRED": "false",
    "CST_AUTOMATED_OWNER_REVIEW_ENABLED": "true", "CST_AUTOMATED_OWNER_REVIEW_DEVELOP_ENABLED": "true",
    "CST_AUTOMATED_OWNER_REVIEW_MULTIPART_ENABLED": "true",
    "CST_AUTOMATED_OWNER_REVIEW_CREDENTIAL_RENEWAL_ENABLED": "false",
    "CST_AUTOMATED_OWNER_REVIEW_REPOSITORIES": admission.REPO,
    "SUPABASE_URL_DEV": f"https://{DEV_PROJECT}.supabase.co",
}
require = admission.require
Denied = admission.Denied

class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None

def cmd(*args, env=None, timeout=15):
    return subprocess.run(args, env=env, timeout=timeout, check=True,
                          capture_output=True, text=True).stdout.strip()

def health(port, path="/api/healthz"):
    opener = build_opener(ProxyHandler({}), NoRedirect())
    try:
        with opener.open(f"http://127.0.0.1:{port}{path}", timeout=8) as response:
            data = response.read(262145)
            require(len(data) <= 262144, "HEALTH_RESPONSE_TOO_LARGE")
            return response.status, response.headers.get("X-CST-Commit-SHA"), data
    except HTTPError as exc:
        return exc.code, exc.headers.get("X-CST-Commit-SHA"), b""

def identity(name):
    cid, image, started, running = cmd(*DOCKER, "inspect", "--type", "container", name,
        "--format", "{{.Id}} {{.Image}} {{.State.StartedAt}} {{.State.Running}}").split()
    require(running == "true", "PROTECTED_RUNTIME_NOT_RUNNING")
    return (cid,image,started)

def protected_snapshot():
    return {n: identity(n) for n in PROTECTED}

def verify_baseline(snap, status):
    code, sha, data = status
    require(code == 200 and json.loads(data).get("status") == "ok", "BASELINE_UNHEALTHY")
    require(sha == BASELINE, "BASELINE_SHA_UNVERIFIED")
    # Header alone is not sufficient: require the reviewed image label.
    require(snap["core-ai-dev"][1] ==
            "sha256:568a34c4068c5c99b493bcea7971e2a85524e89b050e1912511364721c3df2dd",
            "BASELINE_IMAGE_MISMATCH")

def read_secure_config(path=CONFIG):
    flags = os.O_RDONLY | os.O_NOFOLLOW
    fd = os.open(path, flags)
    try:
        meta = os.fstat(fd)
        require(stat.S_ISREG(meta.st_mode) and meta.st_uid == 0 and
                stat.S_IMODE(meta.st_mode) == 0o600 and meta.st_nlink == 1,
                "CONFIG_NOT_ROOT_PRIVATE")
        raw = os.read(fd, 65537)
        require(len(raw) <= 65536, "CONFIG_TOO_LARGE")
        return json.loads(raw)
    finally:
        os.close(fd)

def config_env(cfg):
    keys = {"executor_sha256", "admission_sha256", "approved_pr_head", "port",
            "database_url", "session_secret", "github_read_token", "reviewer_public_key"}
    require(isinstance(cfg, dict) and set(cfg) == keys, "CONFIG_SCOPE_MISMATCH")
    require(type(cfg["port"]) is int and 18189 <= cfg["port"] <= 18199, "PORT_OUT_OF_SCOPE")
    for k in ("database_url", "session_secret", "github_read_token", "reviewer_public_key"):
        require(isinstance(cfg[k], str) and bool(cfg[k].strip()) and "\x00" not in cfg[k],
                "SCOPED_CONFIG_MISSING")
    db = urlparse(cfg["database_url"])
    role = unquote(db.username or "")
    require(db.scheme in ("postgres", "postgresql") and
            (db.hostname == f"db.{DEV_PROJECT}.supabase.co" or
             (bool(db.hostname and db.hostname.endswith(".pooler.supabase.com")) and
              role.endswith("." + DEV_PROJECT))) and
            bool(db.password), "DEV_DB_PROJECT_MISMATCH")
    require(role.split(".")[0].lower() not in ("postgres", "supabase_admin", "service_role"),
            "BROAD_DATABASE_ROLE_DENIED")
    require(len(cfg["session_secret"]) >= 32, "SESSION_SECRET_INVALID")
    require("-----BEGIN PUBLIC KEY-----" in cfg["reviewer_public_key"] and
            "PRIVATE KEY" not in cfg["reviewer_public_key"], "REVIEW_PUBLIC_KEY_INVALID")
    return {**FLAGS, "SUPABASE_DATABASE_URL_DEV": cfg["database_url"],
            "SESSION_SECRET": cfg["session_secret"],
            "CST_OWNER_REVIEW_GITHUB_READ_TOKEN": cfg["github_read_token"],
            "CST_OWNER_REVIEWER_PUBLIC_KEY": cfg["reviewer_public_key"]}

def file_hash(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()

def verify_install(cfg):
    # The live executable must be a separately approved root installation.
    require(os.geteuid() == 0 and Path(__file__).resolve() == INSTALL,
            "EXECUTOR_NOT_INSTALLED_BY_CUSTODIAN")
    admission_path = Path("/usr/local/sbin/pr2081_premerge_admission.py")
    require(Path(admission.__file__) == admission_path, "ADMISSION_INSTALL_PATH_INVALID")
    installed = ((INSTALL, "executor_sha256", "scripts/vps/pr2081_premerge_executor.py"),
                 (admission_path, "admission_sha256", "scripts/vps/pr2081_premerge_admission.py"))
    for p, key, _ in installed:
        st = p.stat()
        require(st.st_uid == 0 and not (st.st_mode & 0o022) and not p.is_symlink(),
                "INSTALL_NOT_ROOT_CONTROLLED")
        require(file_hash(p) == cfg[key], "INSTALL_HASH_MISMATCH")
    sha = cfg["approved_pr_head"]
    require(isinstance(sha, str) and bool(re.fullmatch(r"[a-f0-9]{40}", sha)),
            "EXECUTOR_APPROVED_HEAD_MISSING")
    # Exact supporting PR must be independently reviewed, not draft.
    p = f"repos/{admission.REPO}"
    pr = admission.gh(f"{p}/pulls/2085")
    for local, key, remote_path in installed:
        item = admission.gh(f"{p}/contents/{remote_path}?ref={sha}")
        require(item.get("encoding") == "base64" and item.get("type") == "file",
                "EXECUTOR_SOURCE_PROOF_INVALID")
        remote_bytes = base64.b64decode(item["content"])
        require(hashlib.sha256(remote_bytes).hexdigest() == cfg[key],
                "EXECUTOR_REVIEWED_SOURCE_MISMATCH")
    require(pr["state"] == "open" and pr["draft"] is False and
            pr["head"]["sha"] == sha and pr["head"]["repo"]["full_name"] == admission.REPO
            and pr["base"]["ref"] == "develop" and pr["mergeable_state"] == "clean",
            "EXECUTOR_PR_NOT_APPROVED_CLEAN")
    reviews = admission.complete_pages(admission.gh(f"{p}/pulls/2085/reviews?per_page=100", True), "reviews")
    author = pr["user"]["login"].lower()
    eligible = [r for r in reviews if r.get("user", {}).get("login", "").lower() == admission.CUSTODIAN
                and r["user"]["login"].lower() != author and
                r.get("state") in ("APPROVED", "CHANGES_REQUESTED", "DISMISSED")]
    require(bool(eligible), "EXECUTOR_DISTINCT_REVIEW_MISSING")
    r = max(eligible, key=lambda x:(x.get("submitted_at") or "", x["id"]))
    require(r["state"] == "APPROVED" and r["commit_id"] == sha and r.get("author_association") in ("OWNER","MEMBER","COLLABORATOR"), "EXECUTOR_REVIEW_STALE")
    checks = admission.complete_pages(admission.gh(f"{p}/commits/{sha}/check-runs?filter=all&per_page=100", True), "checks")
    for name, app in admission.MANDATORY.items():
        matching = [c for c in checks if c.get("name") == name]
        require(bool(matching), "EXECUTOR_REQUIRED_CHECK_MISSING")
        c = max(matching,key=lambda x:x["id"])
        require(c.get("head_sha") == sha and c["app"]["id"] == app and
                c["status"] == "completed" and c["conclusion"] == "success",
                "EXECUTOR_REQUIRED_CHECK_NOT_SUCCESS")

def verify_network():
    n = json.loads(cmd(*DOCKER, "network", "inspect", NETWORK,"--format","{{json .}}"))
    require(n["Driver"] == "bridge" and n["Scope"] == "local" and
            not n["Internal"] and not n.get("Containers") and
            (n.get("Labels") or {}).get("cst.scope") == NAME,
            "DEDICATED_NETWORK_NOT_READY")

def launch_args(port, seconds, env):
    require(0 < seconds <= 1800, "GRANT_DURATION_INVALID")
    require(type(port) is int and 18189 <= port <= 18199, "PORT_OUT_OF_SCOPE")
    require(set(env) == set(FLAGS) | SECRET_KEYS and all(env.get(k) == v for k,v in FLAGS.items()), "REVIEW_ONLY_FLAGS_INVALID")
    args = [*DOCKER, "run", "-d", "--rm", "--name", NAME, "--network", NETWORK,
            "--label", "cst.scope="+NAME, "--label", "cst.pr=2081", "--init",
            "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
            "--pids-limit", "128", "--memory", "1536m", "--cpus", "0.8",
            "--read-only", "--tmpfs", "/tmp:rw,nosuid,nodev,size=64m",
            "-p", f"127.0.0.1:{port}:3000"]
    for key in sorted(env):
        args += ["-e", key]
    # Container-local deadline survives loss of the supervising shell.
    # No alternative command is permitted; failure to find timeout fails closed.
    return args + [admission.IMAGE, "timeout", "--signal=TERM", "--kill-after=10s",
                   str(seconds)+"s", "node", "scripts/hostinger-start.cjs"]

def candidate_ready(port):
    try:
        code, sha, _ = health(port)
        if code != 200 or sha != admission.HEAD:
            return False
        code, sha, data = health(port, "/api/healthz/full")
        checks = json.loads(data).get("checks", {}) if code == 200 and sha == admission.HEAD else {}
        if any(checks.get(k, {}).get("status") != "ok" for k in ("db","schema")):
            return False
        code, _, _ = health(port, "/api/dev-center/jobs")
        return code in (401,403)
    except (URLError, TimeoutError, ValueError, TypeError, AttributeError):
        return False

def execute():
    # No launch from branch/worktree, no bypass of failed health or review.
    with open(LOCK, "a+") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        before = protected_snapshot()
        verify_baseline(before, health(18082))
        cfg = read_secure_config()
        verify_install(cfg)
        env = config_env(cfg)
        verify_network()
        evidence = admission.fetch()
        require(evidence["decision"] == "ADMISSION_EVIDENCE_PASS_ONLY", "RELEASE_EVIDENCE_MISSING")
        deadline = admission.instant(evidence["expires"])
        seconds = int((deadline-datetime.now(timezone.utc)).total_seconds())
        require(120 <= seconds <= 1800, "RELEASE_WINDOW_TOO_SHORT")
        # Fixed-name conflict cannot remove or take over any existing container.
        result = subprocess.run([*DOCKER,"ps","-aq","--filter",f"name=^/{NAME}$"],
                                check=True,capture_output=True,text=True,timeout=10)
        require(not result.stdout.strip(), "CANDIDATE_ALREADY_EXISTS")
        cid = None
        try:
            # Leave a margin for Docker startup and timeout kill grace.
            cid = cmd(*launch_args(cfg["port"],seconds-45,env), env={"PATH":"/usr/bin:/bin",**env},timeout=30)
            require(bool(re.fullmatch(r"[a-f0-9]{64}",cid)), "CANDIDATE_ID_INVALID")
            for _ in range(15):
                if candidate_ready(cfg["port"]):
                    break
                time.sleep(2)
            else:
                raise Denied("CANDIDATE_HEALTH_OR_AUTH_FAILED")
            require(protected_snapshot() == before, "PROTECTED_RUNTIME_CHANGED")
            print(json.dumps({"decision":"CANARY_READY_REVIEW_ONLY",
                              "head":admission.HEAD,"port":cfg["port"],
                              "activation_expires":evidence["expires"],"prod_authorized":False}),
                  flush=True)
            while datetime.now(timezone.utc) < deadline:
                time.sleep(10)
                require(protected_snapshot() == before, "PROTECTED_RUNTIME_CHANGED")
                verify_baseline(before,health(18082))
                fresh = admission.fetch()
                require(fresh["review_id"] == evidence["review_id"] and
                        fresh["expires"] == evidence["expires"], "RELEASE_GRANT_CHANGED")
                require(candidate_ready(cfg["port"]), "CANDIDATE_HEALTH_OR_AUTH_FAILED")
        finally:
            if cid and re.fullmatch(r"[a-f0-9]{64}",cid):
                # Delete only the exact container we started, not a name.
                subprocess.run([*DOCKER,"rm","-f",cid],capture_output=True,timeout=20)
            require(protected_snapshot() == before, "PROTECTED_RUNTIME_CHANGED")

def check_only():
    verify_baseline(protected_snapshot(),health(18082))
    evidence=admission.fetch()
    return {"decision":"READ_ONLY_PREFLIGHT_PASS", "activation_authorized":False,
            "evidence":evidence["decision"]}

def stop(_signum,_frame):
    raise Denied("SUPERVISOR_STOP_REQUESTED")

if __name__ == "__main__":
    parser=argparse.ArgumentParser()
    parser.add_argument("--apply",action="store_true")
    args=parser.parse_args()
    signal.signal(signal.SIGTERM,stop)
    signal.signal(signal.SIGINT,stop)
    try:
        if args.apply:
            execute()
        else:
            print(json.dumps(check_only()))
    except Denied as exc:
        print(json.dumps({"decision":"NO_GO","reason":str(exc),"activation_authorized":False}))
        raise SystemExit(2)
    except Exception:
        print(json.dumps({"decision":"NO_GO","reason":"EXECUTOR_EVIDENCE_OR_RUNTIME_ERROR",
                          "activation_authorized":False}))
        raise SystemExit(2)
