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
# The only acceptable shared baseline is the exact CI-green develop
# commit and immutable image produced by the verified recovery build.
BASELINE = admission.BASE
BASELINE_IMAGE = "sha256:f393f29ce111c57bcf7791f5e45125f5b672fbf6c6cbe52f6db73a2cc4ed2089"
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
    # Header alone is not sufficient: require the actual immutable image ID.
    require(snap["core-ai-dev"][1] == BASELINE_IMAGE,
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

def secure_installed_file(p):
    require(p.is_absolute() and p.resolve() == p and not p.is_symlink(),
            "INSTALL_PATH_NOT_CANONICAL")
    for part in (p,*p.parents):
        st = part.stat()
        require(st.st_uid == 0 and not (st.st_mode & 0o022),
                "INSTALL_NOT_ROOT_CONTROLLED")
    require(p.is_file(), "INSTALL_NOT_REGULAR_FILE")

def verify_distinct_objections(reviews, sha, issued):
    for r in reviews:
        if r.get("state") != "CHANGES_REQUESTED":
            continue
        if r.get("user", {}).get("login", "").lower() == admission.CUSTODIAN:
            continue
        require(isinstance(r.get("submitted_at"), str), "EXECUTOR_OBJECTION_TIME_INVALID")
        require(r.get("commit_id") != sha and admission.instant(r["submitted_at"]) < issued,
                "EXECUTOR_DISTINCT_OBJECTION")

def verify_local_install(cfg):
    # Local integrity proof only; this does not establish review authority.
    require(os.geteuid() == 0 and Path(__file__).resolve() == INSTALL,
            "EXECUTOR_NOT_INSTALLED_BY_CUSTODIAN")
    admission_path = Path("/usr/local/sbin/pr2081_premerge_admission.py")
    require(Path(admission.__file__) == admission_path, "ADMISSION_INSTALL_PATH_INVALID")
    installed = ((INSTALL, "executor_sha256", "scripts/vps/pr2081_premerge_executor.py"),
                 (admission_path, "admission_sha256", "scripts/vps/pr2081_premerge_admission.py"))
    for p, key, _ in installed:
        secure_installed_file(p)
        require(file_hash(p) == cfg[key], "INSTALL_HASH_MISMATCH")
    sha = cfg["approved_pr_head"]
    require(isinstance(sha, str) and bool(re.fullmatch(r"[a-f0-9]{40}", sha)),
            "EXECUTOR_APPROVED_HEAD_MISSING")
    return installed, sha

def verify_install(cfg):
    installed, sha = verify_local_install(cfg)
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
    require(r["state"] == "APPROVED" and r["commit_id"] == sha and
            r.get("author_association") in ("OWNER","MEMBER","COLLABORATOR"), "EXECUTOR_REVIEW_STALE")
    commit = admission.gh(f"{p}/commits/{sha}")
    require(commit["sha"] == sha, "EXECUTOR_SOURCE_PROOF_INVALID")
    issued = admission.instant(r["submitted_at"])
    require(admission.instant(commit["commit"]["committer"]["date"]) <= issued <= datetime.now(timezone.utc),
            "EXECUTOR_REVIEW_TIME_INVALID")
    verify_distinct_objections(reviews,sha,issued)
    checks = admission.complete_pages(admission.gh(f"{p}/commits/{sha}/check-runs?filter=all&per_page=100", True), "checks")
    for name, app in admission.MANDATORY.items():
        matching = [c for c in checks if c.get("name") == name]
        require(bool(matching), "EXECUTOR_REQUIRED_CHECK_MISSING")
        c = max(matching,key=lambda x:x["id"])
        require(c.get("head_sha") == sha and c["app"]["id"] == app and
                c["status"] == "completed" and c["conclusion"] == "success",
                "EXECUTOR_REQUIRED_CHECK_NOT_SUCCESS")

def verify_network(expected_cid=None):
    n = json.loads(cmd(*DOCKER, "network", "inspect", NETWORK,"--format","{{json .}}"))
    require(n["Driver"] == "bridge" and n["Scope"] == "local" and
            not n["Internal"] and set(n.get("Containers") or {}) == ({expected_cid} if expected_cid else set()) and
            (n.get("Labels") or {}).get("cst.scope") == NAME,
            "DEDICATED_NETWORK_NOT_READY")

def launch_args(port, seconds, env):
    require(0 < seconds <= 1800, "GRANT_DURATION_INVALID")
    require(type(port) is int and 18189 <= port <= 18199, "PORT_OUT_OF_SCOPE")
    require(set(env) == set(FLAGS) | SECRET_KEYS and all(env.get(k) == v for k,v in FLAGS.items()),
            "REVIEW_ONLY_FLAGS_INVALID")
    require(all(isinstance(env[k],str) and bool(env[k].strip()) and "\x00" not in env[k]
                for k in SECRET_KEYS), "REVIEW_ONLY_SECRET_INVALID")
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

def assert_candidate_metadata(meta, cid, port):
    require(meta["id"] == cid and meta["name"] == "/"+NAME and
            meta["image"] == admission.IMAGE and meta["running"] is True,
            "CANDIDATE_IDENTITY_MISMATCH")
    require(meta["labels"].get("cst.scope") == NAME and meta["labels"].get("cst.pr") == "2081",
            "CANDIDATE_SCOPE_MISMATCH")
    require(set(meta["networks"]) == {NETWORK} and all(m.get("Type") == "tmpfs" and m.get("Destination") == "/tmp" for m in meta["mounts"] or [])
            and meta["privileged"] is False and meta["readonly"] is True,
            "CANDIDATE_ISOLATION_MISMATCH")
    require(meta["ports"] == {"3000/tcp":[{"HostIp":"127.0.0.1","HostPort":str(port)}]},
            "CANDIDATE_PORT_MISMATCH")

def verify_candidate(cid, port):
    fmt = ('{"id":{{json .Id}},"name":{{json .Name}},"image":{{json .Image}},'
           '"running":{{json .State.Running}},"labels":{{json .Config.Labels}},'
           '"networks":{{json .NetworkSettings.Networks}},"mounts":{{json .Mounts}},'
           '"privileged":{{json .HostConfig.Privileged}},"readonly":{{json .HostConfig.ReadonlyRootfs}},'
           '"ports":{{json .NetworkSettings.Ports}}}')
    meta=json.loads(cmd(*DOCKER,"inspect","--type","container",cid,"--format",fmt))
    assert_candidate_metadata(meta,cid,port)
    verify_network(cid)

def cleanup_candidate(cid):
    require(bool(re.fullmatch(r"[a-f0-9]{64}",cid)), "CANDIDATE_ID_INVALID")
    # Automatic --rm may have removed it already. Regardless of rm exit
    # status, reconcile exact ID; a name is never used for destructive work.
    subprocess.run([*DOCKER,"rm","-f",cid],capture_output=True,timeout=20)
    remaining = cmd(*DOCKER,"ps","-aq","--no-trunc","--filter","id="+cid,timeout=10)
    require(not remaining.strip(), "CANDIDATE_CLEANUP_UNVERIFIED")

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
    except (URLError, TimeoutError, OSError, ValueError, TypeError, AttributeError, KeyError, IndexError):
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
            verify_candidate(cid,cfg["port"])
            verify_install(cfg)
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
                verify_candidate(cid,cfg["port"])
                verify_install(cfg)
                require(candidate_ready(cfg["port"]), "CANDIDATE_HEALTH_OR_AUTH_FAILED")
        finally:
            cleanup_ok = True
            try:
                if cid and re.fullmatch(r"[a-f0-9]{64}",cid):
                    # Delete only the exact container we started, not a name.
                    cleanup_candidate(cid)
            except Exception:
                cleanup_ok = False
            protected_ok = protected_snapshot() == before
            require(cleanup_ok or protected_ok, "CLEANUP_AND_PROTECTED_RUNTIME_UNVERIFIED")
            require(protected_ok, "PROTECTED_RUNTIME_CHANGED")
            require(cleanup_ok, "CANDIDATE_CLEANUP_UNVERIFIED")

def check_only():
    verify_baseline(protected_snapshot(),health(18082))
    evidence=admission.fetch()
    return {"decision":"READ_ONLY_PREFLIGHT_PASS", "activation_authorized":False,
            "evidence":evidence["decision"]}

def audit():
    results={}
    def probe(name, fn):
        try:
            fn()
            results[name]="PASS"
        except Denied as exc:
            results[name]=str(exc)
        except Exception:
            results[name]="EVIDENCE_UNAVAILABLE"
    probe("baseline",lambda:verify_baseline(protected_snapshot(),health(18082)))
    probe("grant",admission.fetch)
    def check_config():
        require(CONFIG.is_file(),"CONFIG_MISSING")
        config_env(read_secure_config())
    def check_install():
        require(INSTALL.is_file(),"INSTALL_MISSING")
        secure_installed_file(INSTALL)
        require(CONFIG.is_file(),"INSTALL_CONFIG_MISSING")
        verify_local_install(read_secure_config())
    probe("executor_install",check_install)
    # Authority is a separate remote proof, never inferred from local integrity.
    probe("executor_review_authority",lambda:verify_install(read_secure_config()))
    probe("private_config",check_config)
    probe("network",verify_network)
    return {"decision":"READ_ONLY_AUDIT","activation_authorized":False,
            "results":results}

def stop(_signum,_frame):
    raise Denied("SUPERVISOR_STOP_REQUESTED")

if __name__ == "__main__":
    parser=argparse.ArgumentParser()
    mode=parser.add_mutually_exclusive_group()
    mode.add_argument("--apply",action="store_true")
    mode.add_argument("--audit",action="store_true")
    args=parser.parse_args()
    signal.signal(signal.SIGTERM,stop)
    signal.signal(signal.SIGINT,stop)
    try:
        if args.apply:
            execute()
        elif args.audit:
            print(json.dumps(audit(),sort_keys=True))
        else:
            print(json.dumps(check_only()))
    except Denied as exc:
        print(json.dumps({"decision":"NO_GO","reason":str(exc),"activation_authorized":False}))
        raise SystemExit(2)
    except Exception:
        print(json.dumps({"decision":"NO_GO","reason":"EXECUTOR_EVIDENCE_OR_RUNTIME_ERROR",
                          "activation_authorized":False}))
        raise SystemExit(2)
