#!/usr/bin/env python3
"""Fail-closed VPS DEV deployment; PROD stays on its current image and database."""
import fcntl
import json
import os
import re
import secrets
import stat
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import urlopen

from dev_rollback_identity import restore_original

from gpt02_superadmin_reader_mount_gate import (
    CANONICAL_PUBLICATION_FLAG,
    get_canonical_publication_mounts,
    get_custody_mounts,
    get_reader_mounts,
    get_worker_issuer_mounts,
    validate_canonical_publication_configuration,
    validate_canonical_publication_environment,
    validate_custody_configuration,
    validate_release_environment,
    validate_worker_issuer_configuration,
    validate_worker_issuer_environment,
)

REPO = "https://github.com/Travelintrips/Core-AI-Foundation.git"
SRC = Path("/opt/cst-vps-dev-release/source")
ENV = Path("/opt/core-ai-dev/.env.dev")
STATIC = Path("/var/www/dev-aicore")
DOMAIN = "dev.cstlogistic.co.id"
PROD = "ai-core-prod-api"
DEV = "core-ai-dev"
DEV_NETWORK = "ai-core-workers_control"
# Separate egress-only IPv6 bridge for the independently provisioned DEV Owner reader.
# Never join Task189's unrelated network or touch PROD networking.
GPT02_READER_IPV6_NETWORK = "gpt02-owner-reader-dev-v6"
GPT02_READER_IPV6_BRIDGE = "br-gpt02-1782"
GPT02_READER_IPV6_SUBNET = "fd76:190:ac:53::/64"
GPT02_READER_IPV4_SUBNET = "192.168.96.0/20"
GPT02_OWNER_PAGE_SOURCE = Path("/opt/gpt02-owner-approval-page-20261125.html")
EXPECTED_DEV_PROJECT = "xssrfshdrtdfupgqwfdw"
HANDOFF_DIR = Path("/var/lib/gpt02-custody-handoff-dev")
HANDOFF_PROOF_DIR = Path("/var/lib/gpt02-worker-proof-public-dev")
HANDOFF_FLAG = "GPT02_DEV_CUSTODY_HANDOFF_ENABLED"


def command(*args, output=False, cwd=None):
    p = subprocess.run([str(x) for x in args], cwd=cwd, check=True,
                       text=True, capture_output=output)
    return p.stdout.strip() if output else None


def inspect(name):
    return json.loads(command("docker", "inspect", name, output=True))[0]


def endpoint(port, path="/api/healthz", timeout=7):
    try:
        with urlopen("http://127.0.0.1:" + str(port) + path, timeout=timeout) as r:
            return r.status, dict(r.headers), r.read(4 * 1024 * 1024)
    except HTTPError as err:
        return err.code, dict(err.headers), err.read(4 * 1024 * 1024)
    except Exception:
        return 0, {}, b""


def check(port, sha):
    code, headers, data = endpoint(port)
    try:
        return code == 200 and headers.get("X-CST-Commit-SHA", "") == sha and json.loads(data).get("status") == "ok"
    except Exception:
        return False


def wait(port, sha):
    for i in range(45):
        if check(port, sha):
            return
        time.sleep(2)
    raise RuntimeError("DEV candidate failed exact-sha health check on port " + str(port))


def smoke(port):
    status, _, html = endpoint(port, "/")
    if status != 200 or b"<html" not in html.lower():
        raise RuntimeError("DEV frontend HTML is not available")
    status, _, _ = endpoint(port, "/api/dev-center/jobs")
    if status not in (401, 403):
        raise RuntimeError("DEV anonymous authorization boundary failed with status " + str(status))


def env_guard():
    if not ENV.is_file():
        raise RuntimeError("Dedicated DEV credentials missing")
    keys = {}
    for line in ENV.read_text().splitlines():
        if line.strip() and not line.startswith("#") and "=" in line:
            k, v = line.split("=", 1)
            key = k.strip()
            # Docker --env-file passes quote/space characters literally. Keep
            # activation and public trust exact so the loader and API cannot
            # disagree about whether issuance is enabled with valid pins.
            literal_custody_keys = {
                HANDOFF_FLAG,
                CANONICAL_PUBLICATION_FLAG,
                "GPT02_DEV_CUSTODY_WORKER_ISSUER_ENABLED",
                "GPT02_DEV_CUSTODY_ATTESTOR_PUBLIC_KEY_SPKI_B64",
                "GPT02_DEV_CUSTODY_ATTESTOR_PUBLIC_KEY_SPKI_SHA256",
                "GPT02_DEV_CUSTODY_ISSUER_PUBLIC_KEY_SPKI_B64",
                "GPT02_DEV_CUSTODY_ISSUER_PUBLIC_KEY_SPKI_SHA256",
            }
            keys[key] = v if key in literal_custody_keys else v.strip().strip('"').strip("'")
    if keys.get("SUPABASE_URL_DEV", "").rstrip("/") != "https://" + EXPECTED_DEV_PROJECT + ".supabase.co":
        raise RuntimeError("Unexpected DEV database project reference")
    for k in ("SUPABASE_DATABASE_URL_DEV", "SUPABASE_SERVICE_ROLE_KEY_DEV", "SESSION_SECRET"):
        if not keys.get(k):
            raise RuntimeError("DEV credential absent: " + k)
    if keys.get("SUPABASE_URL", "") or keys.get("SUPABASE_SERVICE_ROLE_KEY", ""):
        raise RuntimeError("Production-style Supabase variables present in DEV environment")
    return keys


def prepare_reader_mounts(values):
    # A disabled feature performs no credential/CA inspection and starts no unit.
    if not validate_release_environment(values):
        return ()
    validate_custody_configuration(values)
    # Reject absent public evidence before asking systemd to load sealed input.
    custody_mounts = get_custody_mounts()
    command("systemctl", "start", "gpt02-owner-ledger-credential-loader.service")
    return get_reader_mounts(
        enabled=True, environment="development", production=False,
    ) + custody_mounts


def prepare_worker_issuer_mounts(values):
    # Independent of the Owner reader and its not-yet-issued custody proofs.
    if not validate_worker_issuer_environment(values):
        return ()
    validate_worker_issuer_configuration(values)
    command("systemctl", "start", "gpt02-reader-custody-worker-attestor-key-loader.service")
    return get_worker_issuer_mounts(
        enabled=True, environment="development", production=False,
    )



def verify_gpt02_reader_ipv6_network():
    """Refuse unpinned networks before attaching a DEV reader container."""
    try:
        data = json.loads(command("docker", "network", "inspect",
                                  GPT02_READER_IPV6_NETWORK, output=True))
        if not isinstance(data, list) or len(data) != 1:
            raise ValueError()
        net = data[0]
        subnets = {item["Subnet"] for item in net["IPAM"]["Config"]}
        if (net["Name"] != GPT02_READER_IPV6_NETWORK or net["Driver"] != "bridge"
                or net["Internal"] is not False or net["EnableIPv6"] is not True
                or net["Options"].get("com.docker.network.bridge.name") != GPT02_READER_IPV6_BRIDGE
                or subnets != {GPT02_READER_IPV6_SUBNET, GPT02_READER_IPV4_SUBNET}):
            raise ValueError()
        if any(container.get("Name") != DEV
               and not container.get("Name", "").startswith("cst-dev-canary-")
               and not container.get("Name", "").startswith(DEV + "-prev-")
               for container in net.get("Containers", {}).values()):
            raise ValueError()
    except (KeyError, TypeError, ValueError):
        raise RuntimeError("GPT02_READER_IPV6_NETWORK_UNTRUSTED") from None


def preserve_gpt02_worker_approval_ui(staged_static):
    """Retain the existing Owner login UI during validated DEV static swaps."""
    source = GPT02_OWNER_PAGE_SOURCE
    try:
        meta = source.lstat()
        if (not stat.S_ISREG(meta.st_mode) or source.is_symlink()
                or meta.st_uid != 0 or meta.st_gid != 0
                or stat.S_IMODE(meta.st_mode) != 0o600
                or not 1024 <= meta.st_size <= 8192):
            raise ValueError()
        content = source.read_bytes()
        if (b"Terbitkan sebagai Owner" not in content
                or b"custody-attestation" not in content
                or b"Authorization" in content):
            raise ValueError()
    except (OSError, ValueError):
        raise RuntimeError("GPT02_OWNER_UI_SOURCE_UNTRUSTED") from None
    target = staged_static / "gpt02-worker-attestation.html"
    if target.exists() or target.is_symlink():
        raise RuntimeError("GPT02_OWNER_UI_COLLISION")
    target.write_bytes(content)
    target.chmod(0o644)
    if target.read_bytes() != content:
        raise RuntimeError("GPT02_OWNER_UI_COPY_FAILED")


def prepare_handoff_state(values, name):
    # The canary and historical containers never share the writable mailbox.
    # Provisioning the private directory is an explicit separate DEV action.
    flag = values.get(HANDOFF_FLAG, "false")
    if flag not in ("true", "false"):
        raise RuntimeError("GPT02_HANDOFF_FLAG_INVALID")
    if flag != "true" or name != DEV:
        return ("-e", HANDOFF_FLAG + "=false")
    if values.get("SUPABASE_URL_DEV", "").rstrip("/") != "https://" + EXPECTED_DEV_PROJECT + ".supabase.co":
        raise RuntimeError("GPT02_HANDOFF_PROJECT_INVALID")
    if values.get("GPT02_DEV_CUSTODY_WORKER_ISSUER_ENABLED") != "true":
        raise RuntimeError("GPT02_HANDOFF_ISSUER_NOT_READY")
    try:
        for root in (HANDOFF_DIR, HANDOFF_PROOF_DIR):
            for path in (root, *root.parents):
                meta = path.lstat()
                if not stat.S_ISDIR(meta.st_mode) or meta.st_uid != 0 or meta.st_gid != 0 or meta.st_mode & 0o022:
                    raise ValueError()
                if path == root and stat.S_IMODE(meta.st_mode) != 0o700:
                    raise ValueError()
    except (OSError, ValueError):
        raise RuntimeError("GPT02_HANDOFF_STATE_UNAVAILABLE") from None
    return ("--mount", f"type=bind,source={HANDOFF_DIR},target={HANDOFF_DIR}",
            "--mount", f"type=bind,source={HANDOFF_PROOF_DIR},target={HANDOFF_PROOF_DIR},readonly",
            "-e", HANDOFF_FLAG + "=true")



def prepare_canonical_publication_state(values, name):
    # This validates public custody only, before either existing key/credential
    # loader can run. Canary/rollback containers never gain canonical authority.
    enabled = validate_canonical_publication_environment(values)
    if not enabled or name != DEV:
        return ("-e", CANONICAL_PUBLICATION_FLAG + "=false")
    validate_canonical_publication_configuration(values)
    return get_canonical_publication_mounts(
        enabled=True, environment="development", production=False,
    ) + ("-e", CANONICAL_PUBLICATION_FLAG + "=true")


def deduplicate_exact_mounts(options, existing):
    """Drop only identical bind options; never broaden/replace another mount."""
    existing_mounts = {
        existing[index + 1] for index, value in enumerate(existing[:-1])
        if value == "--mount"
    }
    result = []
    for index in range(0, len(options), 2):
        flag, value = options[index:index + 2]
        if flag != "--mount" or value not in existing_mounts:
            result.extend((flag, value))
    return tuple(result)


def dispatcher_flags_for_container(name, sha):
    """Routine deployments must never start a worker or dispatcher."""
    if (type(name) is not str or type(sha) is not str or
            re.fullmatch(r"[a-f0-9]{40}", sha) is None):
        raise RuntimeError("DEV_RELEASE_TARGET_INVALID")
    if name in (DEV, "cst-dev-canary-" + sha[:12]):
        return ("AI_DEV_SAFE_WORKERS_ENABLED=false", "AI_DISPATCHER_ENABLED=false")
    raise RuntimeError("DEV_RELEASE_CONTAINER_NOT_ALLOWLISTED")


def start(name, port, image, sha, *, attempt_id):
    # Select the exact DEV/canary role BEFORE touching protected config.
    safe_worker_flag, dispatcher_flag = dispatcher_flags_for_container(name, sha)
    # Revalidate immediately before both canary and live container creation.
    # Loader units only consume separately authorized, externally sealed inputs.
    if (not re.fullmatch(r"sha256:[a-f0-9]{64}", image)
            or not re.fullmatch(r"[a-f0-9]{32}", attempt_id)
            or port != (18082 if name == DEV else 18084)):
        raise RuntimeError("DEV_RELEASE_TARGET_INVALID")
    values = env_guard()
    reader_ipv6 = validate_release_environment(values)
    if reader_ipv6:
        verify_gpt02_reader_ipv6_network()
    handoff_state = prepare_handoff_state(values, name)
    canonical_state = prepare_canonical_publication_state(values, name)
    worker_issuer_mounts = prepare_worker_issuer_mounts(values)
    reader_mounts = prepare_reader_mounts(values)
    canonical_state = deduplicate_exact_mounts(canonical_state, reader_mounts)
    command("docker", "run", "-d", "--name", name,
            "--restart", "unless-stopped",
            "--network", DEV_NETWORK,
            *reader_mounts,
            *worker_issuer_mounts,
            "--publish", "127.0.0.1:" + str(port) + ":3000",
            "--memory", "1536m", "--memory-swap", "1536m",
            "--cpus", "0.8", "--pids-limit", "256",
            "--security-opt", "no-new-privileges", "--cap-drop", "ALL",
            "--env-file", ENV,
            *handoff_state,
            *canonical_state,
            "-e", "APP_ENV=development", "-e", "NODE_ENV=development",
            "-e", "PORT=3000", "-e", "SERVE_STATIC_FRONTEND=true",
            "-e", "PUBLIC_APP_URL=https://" + DOMAIN,
            "-e", "ALLOWED_ORIGINS=https://" + DOMAIN,
            "-e", "AI_PRODUCTION_WORKERS_ALLOWED=false",
            "-e", safe_worker_flag,
            "-e", dispatcher_flag,
            "-e", "AI_SCHEDULER_ENABLED=false",
            "-e", "AI_INCIDENT_WATCHER_ENABLED=false",
            "-e", "AI_PROVIDER_BILLING_MONITOR_ENABLED=false",
            "-e", "GCP_OLLAMA_AUTOSTART_ENABLED=false",
            "-e", "GCP_CODING_WORKER_AUTOSTART_ENABLED=false",
            "-e", "OLLAMA_WORKER_RUNTIME_ENABLED=false",
            "--label", "cst.dev.commit=" + sha,
            "--label", "cst.dev.release-attempt=" + attempt_id, image)
    if reader_ipv6:
        command("docker", "network", "connect", GPT02_READER_IPV6_NETWORK, name)


def list_occupants(name):
    if name != DEV and not re.fullmatch(r"cst-dev-canary-[a-f0-9]{12}", name):
        raise RuntimeError("DEV_RELEASE_OCCUPANT_SCOPE_INVALID")
    return command("docker", "ps", "-a", "--no-trunc", "--filter",
                   "name=^/" + name + "$", "--format", "{{.ID}}",
                   output=True).splitlines()


def bound_candidate(name, image, sha, attempt_id, *, required=True):
    occupants = list_occupants(name)
    if not occupants and not required:
        return None
    if len(occupants) != 1 or not re.fullmatch(r"[a-f0-9]{64}", occupants[0]):
        raise RuntimeError("DEV_RELEASE_OCCUPANT_UNVERIFIED")
    cid = occupants[0]
    meta = inspect(cid)
    if (meta["Id"] != cid or meta["Name"] != "/" + name
            or meta["Image"] != image
            or (meta["Config"]["Labels"] or {}).get("cst.dev.commit") != sha
            or (meta["Config"]["Labels"] or {}).get("cst.dev.release-attempt") != attempt_id):
        raise RuntimeError("DEV_RELEASE_CANDIDATE_IDENTITY_UNVERIFIED")
    return cid


def remove_canary(name, image, sha, attempt_id):
    cid = bound_candidate(name, image, sha, attempt_id, required=False)
    if cid:
        command("docker", "rm", "-f", cid)


def restore_static(prevstatic, staged_identity):
    """Do not remove a static directory that is not this attempt's staging."""
    if not prevstatic.is_dir() or prevstatic.is_symlink():
        raise RuntimeError("DEV_RELEASE_STATIC_BACKUP_UNVERIFIED")
    if STATIC.exists() or STATIC.is_symlink():
        current = STATIC.lstat()
        if not stat.S_ISDIR(current.st_mode) or (current.st_dev, current.st_ino) != staged_identity:
            raise RuntimeError("DEV_RELEASE_STATIC_OCCUPANT_UNVERIFIED")
        shutil.rmtree(STATIC)
    prevstatic.rename(STATIC)


def cleanup_failed_attempt(canary, image, sha, attempt_id, tempstatic, failure):
    """Keep primary failure observable; independently attempt each cleanup."""
    errors = []
    for action in (lambda: remove_canary(canary, image, sha, attempt_id),
                   lambda: shutil.rmtree(tempstatic) if tempstatic.exists() else None):
        try:
            action()
        except Exception as exc:
            errors.append(exc)
    if errors:
        # The underlying deployment already failed. Never hide rollback failure
        # or delete a foreign container to make cleanup appear successful.
        for exc in errors:
            print("DEV_RELEASE_CLEANUP_FAILED=" + type(exc).__name__, file=sys.stderr)
        if failure is None:
            raise errors[0]
        for exc in errors:
            if hasattr(failure, "add_note"):
                failure.add_note("DEV_RELEASE_CLEANUP_FAILED=" + type(exc).__name__)


def verify_https_local(sha):
    # Pin a local TLS connection to nginx without altering public DNS.
    header = tempfile.NamedTemporaryFile(delete=False)
    header.close()
    try:
        command("curl", "--fail", "--silent", "--show-error", "--max-time", "10",
                "--resolve", DOMAIN + ":443:127.0.0.1",
                "-D", header.name, "-o", "/dev/null",
                "https://" + DOMAIN + "/api/healthz")
        text = Path(header.name).read_text()
        match = re.search(r"(?im)^x-cst-commit-sha:\s*([0-9a-f]{40})\s*$", text)
        if not match or match.group(1) != sha:
            raise RuntimeError("Local nginx DEV exact-SHA verification failed")
        html = command("curl", "--fail", "--silent", "--show-error", "--max-time", "10",
                       "--resolve", DOMAIN + ":443:127.0.0.1",
                       "https://" + DOMAIN + "/", output=True)
        if "<html" not in html.lower():
            raise RuntimeError("Local nginx DEV frontend HTML not served")
        asset = re.search(r'/assets/[^" ]+\.js', html)
        if not asset:
            raise RuntimeError("Local nginx DEV frontend JS path missing")
        command("curl", "--fail", "--silent", "--show-error", "--max-time", "10",
                "--resolve", DOMAIN + ":443:127.0.0.1",
                "-o", "/dev/null", "https://" + DOMAIN + asset.group(0))
    finally:
        Path(header.name).unlink(missing_ok=True)


def main(sha):
    if not re.fullmatch(r"[0-9a-f]{40}", sha):
        raise RuntimeError("Invalid immutable SHA")
    with open("/run/lock/cst-vps-dev-release.lock", "a+") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        env_guard()
        before_prod = inspect(PROD)
        before_task = inspect("ai-task-production")
        if not before_prod["State"]["Running"] or not check_prod():
            raise RuntimeError("PROD is not healthy before deployment")
        if not before_task["State"]["Running"]:
            raise RuntimeError("AI Task PROD is not running")
        original = inspect(DEV)
        if (not re.fullmatch(r"[a-f0-9]{64}", original["Id"])
                or not re.fullmatch(r"sha256:[a-f0-9]{64}", original["Image"])
                or original["Name"] != "/" + DEV or not original["State"]["Running"]):
            raise RuntimeError("DEV_RELEASE_ORIGINAL_UNVERIFIED")
        upstream = command("git", "ls-remote", REPO, "refs/heads/develop", output=True).split()[0]
        if upstream != sha:
            raise RuntimeError("Requested SHA is not the latest develop HEAD")
        SRC.parent.mkdir(parents=True, exist_ok=True)
        if not (SRC / ".git").is_dir():
            command("git", "clone", "--depth", "1", "--branch", "develop", REPO, SRC)
        else:
            command("git", "-C", SRC, "fetch", "--depth", "1", "origin", "develop")
        command("git", "-C", SRC, "checkout", "-f", "--detach", sha)
        if command("git", "-C", SRC, "rev-parse", "HEAD", output=True) != sha:
            raise RuntimeError("Downloaded DEV source SHA mismatch")
        image = "core-ai-dev:vps-" + sha[:12]
        if subprocess.run(["docker", "image", "inspect", image],
                          stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL).returncode != 0:
            command("docker", "buildx", "build", "--builder", "cst-dev-build-limited",
                    "--progress", "plain", "--load",
                    "--build-arg", "GITHUB_SHA=" + sha,
                    "-t", image, "-f", "deploy/hostinger-dev/Dockerfile", ".", cwd=SRC)
        image_id = command("docker", "image", "inspect", image, "--format", "{{.Id}}", output=True)
        if not re.fullmatch(r"sha256:[a-f0-9]{64}", image_id):
            raise RuntimeError("DEV_RELEASE_IMAGE_ID_INVALID")
        attempt_id = secrets.token_hex(16)
        embedded = command("docker", "run", "--rm", "--network", "none",
                           "--entrypoint", "cat", image_id, "/app/.cst-build-sha", output=True)
        if embedded != sha:
            raise RuntimeError("Image provenance SHA mismatch")
        canary = "cst-dev-canary-" + sha[:12]
        if list_occupants(canary):
            raise RuntimeError("DEV_RELEASE_CANARY_ALREADY_EXISTS")
        tempstatic = Path(tempfile.mkdtemp(prefix=".dev-aicore-next-", dir="/var/www"))
        rollback = None
        prevstatic = None
        static_moved = False
        complete = False
        try:
            start(canary, 18084, image_id, sha, attempt_id=attempt_id)
            canary_id = bound_candidate(canary, image_id, sha, attempt_id)
            wait(18084, sha)
            smoke(18084)
            command("docker", "cp", canary_id + ":/app/artifacts/api-server/dist/public/.", str(tempstatic) + "/")
            if not (tempstatic / "index.html").is_file() or not (tempstatic / "assets").is_dir():
                raise RuntimeError("Frontend artifacts missing from verified image")
            preserve_gpt02_worker_approval_ui(tempstatic)
            # tempfile.mkdtemp creates 0700 directories. Nginx serves this
            # directory as www-data, so make the vetted static tree readable.
            tempstatic.chmod(0o755)
            for entry in tempstatic.rglob("*"):
                if entry.is_dir():
                    entry.chmod(0o755)
                elif entry.is_file():
                    entry.chmod(0o644)
            current = inspect(original["Id"])
            if (current["Id"] != original["Id"] or current["Image"] != original["Image"]
                    or current["Name"] != "/" + DEV or not current["State"]["Running"]):
                raise RuntimeError("DEV_RELEASE_ORIGINAL_CHANGED")
            rollback = "core-ai-dev-prev-" + time.strftime("%Y%m%d%H%M%S", time.gmtime()) + "-" + attempt_id
            command("docker", "rename", original["Id"], rollback)
            command("docker", "stop", "--time", "15", original["Id"])
            start(DEV, 18082, image_id, sha, attempt_id=attempt_id)
            live_id = bound_candidate(DEV, image_id, sha, attempt_id)
            wait(18082, sha)
            smoke(18082)
            prevstatic = Path("/var/www/.dev-aicore-prev-" + attempt_id)
            if prevstatic.exists() or prevstatic.is_symlink():
                raise RuntimeError("DEV_RELEASE_STATIC_BACKUP_EXISTS")
            staged_identity = (tempstatic.stat().st_dev, tempstatic.stat().st_ino)
            STATIC.rename(prevstatic)
            static_moved = True
            tempstatic.rename(STATIC)
            verify_https_local(sha)
            if inspect(PROD)["Id"] != before_prod["Id"] or not check_prod():
                raise RuntimeError("PROD identity or health changed during DEV deploy")
            if inspect("ai-task-production")["Id"] != before_task["Id"]:
                raise RuntimeError("AI Task PROD identity changed")
            if bound_candidate(DEV, image_id, sha, attempt_id) != live_id:
                raise RuntimeError("DEV_RELEASE_CANDIDATE_CHANGED")
            remove_canary(canary, image_id, sha, attempt_id)
            complete = True
            print("VPS_DEV_RELEASE=PASS sha=" + sha + " nginx_sha=PASS prod_unchanged=PASS")
        finally:
            try:
                if not complete and rollback:
                    restore_original(inspect=inspect, command=command,
                                     list_occupants=list_occupants,
                                     original_id=original["Id"], original_image_id=original["Image"],
                                     live_name=DEV,
                                     rollback_name=rollback, candidate_image_id=image_id, candidate_sha=sha,
                                     attempt_id=attempt_id)
                    if static_moved:
                        restore_static(prevstatic, staged_identity)
                    print("VPS_DEV_RELEASE=ROLLED_BACK")
            finally:
                if not complete:
                    cleanup_failed_attempt(canary, image_id, sha, attempt_id,
                                           tempstatic, sys.exc_info()[1])
                elif tempstatic.exists():
                    shutil.rmtree(tempstatic)


def check_prod():
    status, _, data = endpoint(18088)
    try:
        return status == 200 and json.loads(data).get("status") == "ok"
    except Exception:
        return False


if __name__ == "__main__":
    try:
        main(sys.argv[1] if len(sys.argv) == 2 else "")
    except Exception as exc:
        print("VPS_DEV_RELEASE=BLOCKED " + str(exc), file=sys.stderr)
        sys.exit(1)
