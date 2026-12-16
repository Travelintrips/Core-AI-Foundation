"""AI Core local operator for the existing DEV release, invoked by root only."""
import fcntl
import hashlib
import json
import os
import stat
from pathlib import Path
import subprocess
import sys
import time
import traceback
from urllib.parse import urlsplit
from urllib.request import build_opener, ProxyHandler

OLD = "74d087dbd92f71841efe9f5900287ae928adb237555d5a6e993efcf67e60df0c"
NAME = "tenant-pos-dev-oauth-ea5b2ec"
NET = "tenant-pos-dev-isolated"
OUT = "tenant-pos-dev-egress"
IP = "172.28.0.3"
URL = "https://tenant-pos-dev.cstlogistic.co.id"
ROOT = "/opt/tenant-pos-dev/local-storage-main-20261213"
IMAGE = "sha256:0a7108bf6c7bf5de370ffb1a3ed6be93d405b43ff159f681a8d18c0e2bc2e402"
SHA = "ea5b2ec3a9f9be310d02e3919e316e847957c9c4"
CALLBACK = URL + "/api/auth/google/callback"
DB = {"DATABASE_URL", "SUPABASE_DATABASE_URL_DEV", "SUPABASE_PG_URL_DEV"}
ENV = dict(APP_ENV="development", NODE_ENV="development", PORT="19051",
           ENABLE_DEV_LOGIN="false", DEPLOY_COMMIT_SHA=SHA,
           TENANT_POS_BACKGROUND_MODE="on-demand", TENANT_POS_STORAGE_DRIVER="local",
           TENANT_POS_LOCAL_STORAGE_ROOT="/var/lib/tenant-pos/storage",
           TENANT_POS_LOCAL_STORAGE_MAX_FILE_BYTES="10485760")


def require(condition):
    if not condition:
        raise ValueError("DEV invariant failed")


def docker(*args, data=None):
    return subprocess.run(["/usr/bin/docker", *args], input=data, text=True,
                          env={"PATH": "/usr/bin:/bin", "HOME": "/nonexistent"},
                          capture_output=True, timeout=45, check=True).stdout.strip()


def inspect(cid):
    return json.loads(docker("container", "inspect", cid))[0]


def config(old, lines):
    require(old["Id"] == OLD and old["Image"] == IMAGE and old["State"]["Running"])
    require(old["NetworkSettings"]["Networks"][NET]["IPAddress"] == IP)
    env = dict(v.split("=", 1) for v in old["Config"]["Env"])
    require(ENV.items() <= env.items() and bool(env["SESSION_SECRET"]))
    for key in DB:
        require(urlsplit(env[key]).hostname == "tenant-pos-dev-postgres")
    google = dict(line.split("=", 1) for line in lines)
    require(len(lines) == 3 and set(google) == {
        "GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET", "GOOGLE_CALLBACK_URL"})
    require(google["GOOGLE_CALLBACK_URL"] == CALLBACK and all(google.values()))
    values = {**ENV, **google, **{k: env[k] for k in DB | {"SESSION_SECRET"}}}
    require(all(len(v.splitlines()) == 1 and "\n" not in v and "\r" not in v
                for v in values.values()))
    return "".join(f"{k}={v}\n" for k, v in values.items())


def check(base, enabled=True):
    opener = build_opener(ProxyHandler({}))

    def read(path):
        with opener.open(base + "/api/" + path, timeout=4) as r:
            require(r.url == base + "/api/" + path)
            return json.load(r)

    health = read("healthz")
    require(health["ok"] and health["database"]["host"] == "tenant-pos-dev-postgres")
    auth = read("auth/google-enabled")
    require(auth["enabled"] is enabled)
    if enabled:
        require(auth["callbackUrl"] == CALLBACK and auth["clientSecretPresent"])


def ready(base, enabled=True):
    for _ in range(15):
        try:
            check(base, enabled)
            return
        except (OSError, ValueError):
            time.sleep(1)
    raise RuntimeError("health")


def activate():
    secret = Path("/etc/tenant-pos-dev/google-oauth.env")
    require(not secret.is_symlink() and secret.stat().st_uid == 0
            and secret.stat().st_mode & 0o777 == 0o600)
    bundle = Path(ROOT, "artifacts/api-server/dist/index.mjs")
    require(hashlib.sha256(bundle.read_bytes()).hexdigest() ==
            "e6188bf095c307c1ee71388ad16d01cfc46a489dd9c39a697efbae65a249cc75")
    data = config(inspect(OLD), secret.read_text().splitlines())
    check(URL, False)
    cid = docker("create", "--pull=never", "--name", NAME, "--network", OUT,
                 "--read-only", "--user", "21951:21951", "--cap-drop", "ALL",
                 "--security-opt", "no-new-privileges", "--memory", "512m",
                 "--pids-limit", "100", "--cpus", "0.5", "--tmpfs", "/tmp:size=64m,mode=1777",
                 "-w", "/workspace", "-v", ROOT + ":/workspace:ro", "-v", ROOT + ":" + ROOT + ":ro",
                 "-v", "/opt/tenant-pos-dev/repo:/opt/tenant-pos-dev/repo:ro",
                 "-v", "/var/lib/tenant-pos-dev/storage:/var/lib/tenant-pos/storage:rw",
                 "--env-file", "/dev/stdin", IMAGE, "node", "artifacts/api-server/dist/index.mjs",
                 data=data)
    try:
        docker("network", "connect", NET, cid)
        docker("start", cid)
        addr = inspect(cid)["NetworkSettings"]["Networks"][NET]["IPAddress"]
        require(addr.startswith("172.28.") and addr != IP)
        ready("http://" + addr + ":19051")
        docker("exec", cid, "node", "-e",
               "fetch('https://www.googleapis.com/oauth2/v3/certs',"
               "{signal:AbortSignal.timeout(8000)}).then(r=>process.exit(r.ok?0:1))")
        print("candidate_health_and_google_tls=PASS", flush=True)
        docker("network", "disconnect", NET, cid)
        docker("stop", OLD)
        docker("network", "connect", "--ip", IP, NET, cid)
        ready(URL)
        docker("update", "--restart=unless-stopped", cid)
        print("oauth_config_and_health=PASS", cid)
    except BaseException:
        docker("rm", "-f", cid)
        if not inspect(OLD)["State"]["Running"]:
            docker("start", OLD)
        ready(URL, False)
        print("previous_service=PASS")
        raise


def verify_live():
    live = inspect(NAME)
    require(live["Image"] == IMAGE and live["State"]["Running"])
    require(live["Config"]["User"] == "21951:21951")
    networks = live["NetworkSettings"]["Networks"]
    require(set(networks) == {NET, OUT} and networks[NET]["IPAddress"] == IP)
    require(live["HostConfig"]["RestartPolicy"]["Name"] == "unless-stopped")
    env = dict(v.split("=", 1) for v in live["Config"]["Env"])
    require(ENV.items() <= env.items() and env["GOOGLE_CALLBACK_URL"] == CALLBACK)
    require(all(urlsplit(env[k]).hostname == "tenant-pos-dev-postgres" for k in DB))
    require(not inspect(OLD)["State"]["Running"])
    check(URL)
    return live["Id"]



# Proposed, fixed DEV intake location within the existing protected operator
# directory. This does not stage an artifact or modify the running service.
INTAKE_ROOT = Path("/usr/local/lib/ai-core-tenant-pos-dev")
INTAKE_DIR = "candidate-intake"
INTAKE_FILE = "tenant-pos-dev-dist-5c95696e.zip"


def _require_private_directory(fd):
    info = os.fstat(fd)
    require(stat.S_ISDIR(info.st_mode) and info.st_uid == 0
            and stat.S_IMODE(info.st_mode) == 0o700)


def _read_pinned_candidate():
    from tenant_pos_dev_candidate_intake import MAX_ZIP

    dir_flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
    file_flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK
    root = os.open(INTAKE_ROOT, dir_flags)
    try:
        _require_private_directory(root)
        stage = os.open(INTAKE_DIR, dir_flags, dir_fd=root)
        try:
            _require_private_directory(stage)
            candidate = os.open(INTAKE_FILE, file_flags, dir_fd=stage)
            try:
                info = os.fstat(candidate)
                require(stat.S_ISREG(info.st_mode) and info.st_uid == 0
                        and stat.S_IMODE(info.st_mode) == 0o600
                        and info.st_nlink == 1
                        and 0 < info.st_size <= MAX_ZIP)
                with os.fdopen(candidate, "rb", closefd=False) as source:
                    return source.read(MAX_ZIP + 1)
            finally:
                os.close(candidate)
        finally:
            os.close(stage)
    finally:
        os.close(root)


def intake_candidate():
    # Lazy import leaves existing verify/storage/activate operations unchanged
    # when the separately reviewed intake implementation is not installed.
    from tenant_pos_dev_candidate_intake import verify_pinned_bytes

    result = verify_pinned_bytes(_read_pinned_candidate())
    require(result.get("stage") == "ARTIFACT_VALIDATED"
            and result.get("environment") == "DEV"
            and all(result.get(k) is False for k in (
                "releaseAuthorized", "executorAccepted", "runtimeActivated",
                "prodAuthorized")))
    return result

def run(args):
    require(os.geteuid() == 0 and args in (["verify"], ["activate"], ["storage"], ["intake"]))
    with open(__file__, "rb") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        if args == ["intake"]:
            print(json.dumps(intake_candidate(), sort_keys=True))
            return
        if args == ["activate"] and inspect(OLD)["State"]["Running"]:
            activate()
        cid = verify_live()
        if args == ["storage"]:
            script = Path(__file__).with_name("tenant_pos_dev_storage_smoke.mjs")
            result = docker("exec", "-i", cid, "node", "--import", "tsx",
                            "--input-type=module", data=script.read_text())
            require(result.endswith("storage_roundtrip=PASS"))
            print(result)
        print("verified", cid[:12])


if __name__ == "__main__":
    try:
        run(sys.argv[1:])
        if sys.argv[1:] == ["intake"]:
            print("ai_core_tenant_dev_intake=ARTIFACT_VALIDATED")
        else:
            print("ai_core_tenant_dev=PASS")
    except Exception as exc:
        print("ai_core_tenant_dev=FAIL", type(exc).__name__, [f.lineno for f in traceback.extract_tb(exc.__traceback__)][:5])
        sys.exit(1)
