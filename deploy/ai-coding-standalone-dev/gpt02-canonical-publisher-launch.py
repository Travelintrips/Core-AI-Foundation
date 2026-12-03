#!/usr/bin/env python3
"""Separate, disabled-by-default canonical publisher. No key/token generation.

Uses an already installed immutable Node image and existing genuine TLS files.
Never rebuilds or changes the pilot Publisher, Gateway, OpenClaw, or DELL.
The private reader/issuer credentials and Docker socket stay outside the child.
"""
import base64
import hashlib
import json
import os
import re
import stat
import subprocess
import sys
from pathlib import Path

DOCKER = "/usr/bin/docker"
NAME = "gpt02-canonical-worker-publisher-dev"
NETWORK = "ai-core-workers_control"
GATEWAY = "172.20.0.1"
PROGRAM_DIR = Path("/usr/local/libexec/cst-dev")
PROGRAMS = ("gpt02-canonical-publisher-server.mjs", "gpt02-canonical-worker-publisher.mjs", "gpt02-worker-proof-publisher.mjs")
TLS_DIR = Path("/etc/gpt02-dev/publisher-tls")
CUSTODY_DIR = Path("/run/credentials/gpt02-reader-custody")
SYSTEMD_PUBLIC_CUSTODY_VIEW = Path("/run/gpt02-canonical-public-custody")
STATE_DIR = Path("/var/lib/gpt02-canonical-worker-publisher-dev")
PUBLIC_NAMES = tuple(f"GPT02_DEV_CUSTODY_{p}_PUBLIC_KEY_SPKI_{f}" for p in ("ATTESTOR", "ISSUER") for f in ("B64", "SHA256"))
SAFE = frozenset({"CANONICAL_DISABLED", "CANONICAL_IMAGE_NOT_PINNED", "CANONICAL_TRUST_INVALID", "CANONICAL_IMAGE_NOT_PRESENT",
                  "CANONICAL_NETWORK_NOT_PINNED", "CANONICAL_PATH_UNSAFE", "CANONICAL_ROOT_REQUIRED", "CANONICAL_ARGUMENTS_INVALID"})


def deny(code):
    raise RuntimeError(code)


def trusted(path, *, directory=False, modes=(0o600,), max_bytes=16384):
    try:
        for parent in path.parents:
            meta = parent.lstat()
            if not stat.S_ISDIR(meta.st_mode) or meta.st_uid != 0 or meta.st_gid != 0 or meta.st_mode & 0o022:
                deny("CANONICAL_PATH_UNSAFE")
        meta = path.lstat()
        if meta.st_uid != 0 or meta.st_gid != 0 or stat.S_IMODE(meta.st_mode) not in modes:
            deny("CANONICAL_PATH_UNSAFE")
        if directory:
            if not stat.S_ISDIR(meta.st_mode):
                deny("CANONICAL_PATH_UNSAFE")
        elif not stat.S_ISREG(meta.st_mode) or meta.st_nlink != 1 or not 1 <= meta.st_size <= max_bytes:
            deny("CANONICAL_PATH_UNSAFE")
    except OSError:
        deny("CANONICAL_PATH_UNSAFE")


def public_config(env):
    if (env.get("APP_ENV") != "development" or env.get("NODE_ENV") != "development"
            or env.get("GPT02_CANONICAL_PUBLISHER_LAUNCH_ENABLED") != "true"):
        deny("CANONICAL_DISABLED")
    image = env.get("GPT02_CANONICAL_PUBLISHER_IMAGE_ID", "")
    if not re.fullmatch(r"sha256:[a-f0-9]{64}", image):
        deny("CANONICAL_IMAGE_NOT_PINNED")
    pins = []
    for purpose in ("ATTESTOR", "ISSUER"):
        try:
            value = env.get(f"GPT02_DEV_CUSTODY_{purpose}_PUBLIC_KEY_SPKI_B64", "")
            der = base64.b64decode(value, validate=True)
            fingerprint = env.get(f"GPT02_DEV_CUSTODY_{purpose}_PUBLIC_KEY_SPKI_SHA256", "")
            if (len(der) != 44 or not der.startswith(bytes.fromhex("302a300506032b6570032100"))
                    or base64.b64encode(der).decode() != value or hashlib.sha256(der).hexdigest() != fingerprint):
                deny("CANONICAL_TRUST_INVALID")
            pins.append(fingerprint)
        except (ValueError, TypeError):
            deny("CANONICAL_TRUST_INVALID")
    if pins[0] == pins[1]:
        deny("CANONICAL_TRUST_INVALID")
    return image


def run_inspect(*args):
    return subprocess.run([DOCKER, *args], check=True, text=True, capture_output=True, timeout=10, env={"PATH": "/usr/bin:/bin"}).stdout


def build_command(env, inspect=run_inspect, inspect_path=trusted, *, systemd_public_custody_view=False):
    image = public_config(env)
    if type(systemd_public_custody_view) is not bool:
        deny("CANONICAL_ARGUMENTS_INVALID")
    # systemd masks /run/credentials. Its unit exposes only this public subtree
    # through a fixed readonly alias for metadata inspection. Docker's daemon
    # still receives the original, fixed canonical host source/target paths.
    metadata_custody = SYSTEMD_PUBLIC_CUSTODY_VIEW if systemd_public_custody_view else CUSTODY_DIR
    if inspect("image", "inspect", "--format", "{{.Id}}", image).strip() != image:
        deny("CANONICAL_IMAGE_NOT_PRESENT")
    try:
        networks = json.loads(inspect("network", "inspect", NETWORK))
        if len(networks) != 1:
            raise ValueError()
        item = networks[0]
        if (item["Name"] != NETWORK or item["Driver"] != "bridge"
                or not any(c.get("Gateway") == GATEWAY for c in item["IPAM"]["Config"])):
            raise ValueError()
    except (KeyError, TypeError, ValueError):
        deny("CANONICAL_NETWORK_NOT_PINNED")
    for name in PROGRAMS:
        inspect_path(PROGRAM_DIR / name, modes=(0o600, 0o644), max_bytes=65536)
    inspect_path(TLS_DIR, directory=True, modes=(0o700,))
    inspect_path(TLS_DIR / "server-key.pem", max_bytes=8192)
    inspect_path(TLS_DIR / "server-cert.pem", modes=(0o644,), max_bytes=16384)
    for path in (metadata_custody, STATE_DIR):
        inspect_path(path, directory=True, modes=(0o700,))
    # Require the current independently issued receipt to exist, then protect
    # its bind mount read-only. The writer can replace only the worker proof;
    # it cannot replace/unlink this mount point without forbidden CAP_SYS_ADMIN.
    inspect_path(metadata_custody / "issuer-receipt.json")
    args = [DOCKER, "run", "--rm", "--name", NAME, "--pull=never", "--network", NETWORK,
            "--publish", GATEWAY + ":18893:18893", "--user", "0:0", "--read-only", "--cap-drop", "ALL",
            "--security-opt", "no-new-privileges:true", "--pids-limit", "24", "--memory", "128m", "--cpus", "0.5",
            "--ulimit", "core=0", "--ulimit", "nofile=128:128", "--tmpfs", "/tmp:rw,noexec,nosuid,nodev,size=8m",
            "--init", "--log-driver", "local", "--log-opt", "max-size=1m", "--log-opt", "max-file=2"]
    for name in PROGRAMS:
        args += ["--mount", f"type=bind,source={PROGRAM_DIR / name},target=/app/{name},readonly"]
    for name in ("server-key.pem", "server-cert.pem"):
        args += ["--mount", f"type=bind,source={TLS_DIR / name},target=/run/canonical-publisher-tls/{name},readonly"]
    args += ["--mount", f"type=bind,source={CUSTODY_DIR},target={CUSTODY_DIR}",
             "--mount", f"type=bind,source={CUSTODY_DIR / 'issuer-receipt.json'},target={CUSTODY_DIR / 'issuer-receipt.json'},readonly",
             "--mount", f"type=bind,source={STATE_DIR},target={STATE_DIR}",
             "--env", "APP_ENV=development", "--env", "NODE_ENV=development",
             "--env", "GPT02_DEV_CANONICAL_PUBLICATION_ENABLED=true", "--env", "GPT02_CANONICAL_PUBLISHER_CONTAINER_MODE=true",
             "--env", "CREDENTIALS_DIRECTORY=/run/canonical-publisher-tls"]
    for name in PUBLIC_NAMES:
        args += ["--env", name]
    return args + ["--entrypoint", "/usr/local/bin/node", image, "/app/gpt02-canonical-publisher-server.mjs"]


def parse_arguments(argv):
    if argv == []:
        return False
    if argv == ["--systemd-public-custody-view"]:
        return True
    deny("CANONICAL_ARGUMENTS_INVALID")


def main(argv=None):
    try:
        # Reject unknown arguments before config, identity or filesystem access.
        systemd_view = parse_arguments(sys.argv[1:] if argv is None else argv)
        # Feature gate precedes all path access, image inspection or TLS mount.
        public_config(os.environ)
        if os.geteuid() != 0 or os.getegid() != 0:
            deny("CANONICAL_ROOT_REQUIRED")
        args = build_command(os.environ, systemd_public_custody_view=systemd_view)
        clean = {"PATH": "/usr/bin:/bin", **{name: os.environ[name] for name in PUBLIC_NAMES}}
        os.execve(DOCKER, args, clean)
    except RuntimeError as error:
        print(str(error) if str(error) in SAFE else "CANONICAL_LAUNCH_DENIED", flush=True)
    except Exception:
        print("CANONICAL_LAUNCH_DENIED", flush=True)
    return 78


if __name__ == "__main__":
    raise SystemExit(main())
