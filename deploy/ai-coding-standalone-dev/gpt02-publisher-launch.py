#!/usr/bin/env python3
"""Fixed, isolated DEV Publisher launcher. Never mounts legacy custody or Docker socket."""
import base64
import hashlib
import json
import os
import re
import stat
import subprocess
from pathlib import Path

DOCKER = "/usr/bin/docker"
NAME = "gpt02-worker-proof-publisher-dev"
NETWORK = "ai-core-workers_control"
GATEWAY = "172.20.0.1"
PROGRAM = Path("/usr/local/libexec/cst-dev/gpt02-worker-proof-publisher.mjs")
TLS_DIR = Path("/etc/gpt02-dev/publisher-tls")
PROOF_DIR = Path("/var/lib/gpt02-worker-proof-public-dev")
REPLAY_DIR = Path("/var/lib/gpt02-worker-proof-publisher")
PUBLIC_KEY = "GPT02_DEV_CUSTODY_ATTESTOR_PUBLIC_KEY_SPKI_B64"
PUBLIC_PIN = "GPT02_DEV_CUSTODY_ATTESTOR_PUBLIC_KEY_SPKI_SHA256"


def deny(code):
    raise RuntimeError(code)


def trusted(path, *, directory=False, modes=(0o600,), max_bytes=16384):
    try:
        for p in path.parents:
            s = p.lstat()
            if not stat.S_ISDIR(s.st_mode) or s.st_uid != 0 or s.st_gid != 0 or s.st_mode & 0o022:
                deny("PUBLISHER_PATH_UNSAFE")
        s = path.lstat()
        if s.st_uid != 0 or s.st_gid != 0 or stat.S_IMODE(s.st_mode) not in modes:
            deny("PUBLISHER_PATH_UNSAFE")
        if directory:
            if not stat.S_ISDIR(s.st_mode):
                deny("PUBLISHER_PATH_UNSAFE")
        elif not stat.S_ISREG(s.st_mode) or s.st_nlink != 1 or not 1 <= s.st_size <= max_bytes:
            deny("PUBLISHER_PATH_UNSAFE")
    except OSError:
        deny("PUBLISHER_PATH_UNSAFE")


def image_from_env(env):
    if (env.get("APP_ENV") != "development" or env.get("NODE_ENV") != "development"
            or env.get("GPT02_PUBLISHER_LAUNCH_ENABLED") != "true"):
        deny("PUBLISHER_DISABLED")
    image = env.get("GPT02_PUBLISHER_IMAGE_ID", "")
    if not re.fullmatch(r"sha256:[a-f0-9]{64}", image):
        deny("PUBLISHER_IMAGE_NOT_PINNED")
    try:
        value = env.get(PUBLIC_KEY, "")
        der = base64.b64decode(value, validate=True)
        if (len(der) != 44 or not der.startswith(bytes.fromhex("302a300506032b6570032100"))
                or base64.b64encode(der).decode() != value
                or hashlib.sha256(der).hexdigest() != env.get(PUBLIC_PIN)):
            deny("PUBLISHER_TRUST_INVALID")
    except (ValueError, TypeError):
        deny("PUBLISHER_TRUST_INVALID")
    return image


def run_inspect(*args):
    return subprocess.run([DOCKER, *args], check=True, text=True, capture_output=True, timeout=10, env={"PATH":"/usr/bin:/bin"}).stdout


def build_command(env, inspect=run_inspect, inspect_path=trusted):
    image = image_from_env(env)
    if inspect("image", "inspect", "--format", "{{.Id}}", image).strip() != image:
        deny("PUBLISHER_IMAGE_NOT_PRESENT")
    try:
        networks = json.loads(inspect("network", "inspect", NETWORK))
        if len(networks) != 1:
            raise ValueError()
        n = networks[0]
        if (n["Name"] != NETWORK or n["Driver"] != "bridge"
                or not any(c.get("Gateway") == GATEWAY for c in n["IPAM"]["Config"])):
            raise ValueError()
    except (KeyError, TypeError, ValueError):
        deny("PUBLISHER_NETWORK_NOT_PINNED")
    inspect_path(PROGRAM, modes=(0o600,0o644), max_bytes=65536)
    inspect_path(TLS_DIR, directory=True, modes=(0o700,))
    inspect_path(TLS_DIR / "server-key.pem", modes=(0o600,), max_bytes=8192)
    inspect_path(TLS_DIR / "server-cert.pem", modes=(0o644,), max_bytes=16384)
    for path in (PROOF_DIR, REPLAY_DIR):
        inspect_path(path, directory=True, modes=(0o700,))
    args = [DOCKER, "run", "--rm", "--name", NAME, "--pull=never",
            "--network", NETWORK, "--publish", GATEWAY + ":18892:18892",
            "--user", "0:0", "--read-only", "--cap-drop", "ALL",
            "--security-opt", "no-new-privileges:true", "--pids-limit", "32",
            "--memory", "128m", "--cpus", "0.5", "--ulimit", "core=0",
            "--ulimit", "nofile=128:128", "--tmpfs", "/tmp:rw,noexec,nosuid,nodev,size=8m",
            "--init", "--log-driver", "local", "--log-opt", "max-size=1m",
            "--log-opt", "max-file=2",
            "--mount", f"type=bind,source={PROGRAM},target=/app/publisher.mjs,readonly",
            "--mount", f"type=bind,source={TLS_DIR / 'server-key.pem'},target=/run/publisher-tls/publisher-tls-key.pem,readonly",
            "--mount", f"type=bind,source={TLS_DIR / 'server-cert.pem'},target=/run/publisher-tls/publisher-tls-cert.pem,readonly",
            "--mount", f"type=bind,source={PROOF_DIR},target={PROOF_DIR}",
            "--mount", f"type=bind,source={REPLAY_DIR},target={REPLAY_DIR}",
            "--env", "APP_ENV=development", "--env", "NODE_ENV=development",
            "--env", "GPT02_PUBLISHER_ENABLED=true", "--env", "GPT02_PUBLISHER_CONTAINER_MODE=true",
            "--env", "GPT02_PUBLISHER_BIND_ADDRESS=0.0.0.0", "--env", "GPT02_PUBLISHER_PORT=18892",
            "--env", "CREDENTIALS_DIRECTORY=/run/publisher-tls",
            "--env", PUBLIC_KEY, "--env", PUBLIC_PIN,
            "--entrypoint", "/usr/local/bin/node", image, "/app/publisher.mjs"]
    return args


def main():
    try:
        args = build_command(os.environ)
        # Only explicitly allowed public trust values are inherited by Docker.
        # No host environment file, legacy credentials, privileged namespace,
        # service token or socket is mounted/passed to the container.
        clean_env = {"PATH": "/usr/bin:/bin", PUBLIC_KEY: os.environ[PUBLIC_KEY], PUBLIC_PIN: os.environ[PUBLIC_PIN]}
        os.execve(DOCKER, args, clean_env)
    except RuntimeError as err:
        print(str(err) if re.fullmatch(r"PUBLISHER_[A-Z0-9_]+", str(err)) else "PUBLISHER_LAUNCH_DENIED", flush=True)
    except Exception:
        print("PUBLISHER_LAUNCH_DENIED", flush=True)
    return 78


if __name__ == "__main__":
    raise SystemExit(main())
