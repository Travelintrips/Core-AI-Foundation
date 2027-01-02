"""Lock-held recovery evidence adapter for R103, not a deployment executor.

Two separately provisioned DEV services must authenticate and attest actual
closed-world ingress/writer inventory and effect-time barrier/readback. The
reader never installs a fence, produces a signature, or creates a grant.
Nothing in this module can replace the existing recovery admission verifier.
"""
import hashlib
import json
import os
import re
import secrets
import socket
import stat
import struct
import subprocess
import time
from dataclasses import dataclass
from datetime import datetime, timezone, timedelta
from pathlib import Path

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey

from dev_baseline_recovery_admission import (TARGET_IMAGE, SHARED_FENCE_SCOPE,
    ZERO_COUNTS, digest_context, evaluate)
from dev_recovery_ingress_fence import inspect_target, release_lock
from pr2081_premerge_admission import (BASE, HEAD, REPO, Denied, require, instant,
    gh, complete_pages, MANDATORY)

RECOVERY_HEAD = "70344f36e76b52f583b05834a1f4bf95fad20dc0"
ROOT = Path("/run/cst-dev-recovery")
SCOPE = "CST_DEV_SHARED_RUNTIME_READBACK_V1"
SURFACES = frozenset((
    "primary_http", "canary_http", "oauth_route", "mcp_route",
    "persistent_admission", "host_file_lease", "command_redrive",
    "publication", "replacement_start_barrier",
))
MAX_REPLY = 32768
COMMON = frozenset(("scope", "kind", "challenge", "attempt", "repository",
                    "environment", "source", "base", "candidate", "image",
                    "runtimeId", "runtimeImage", "profileSha256",
                    "observedAt", "expiresAt"))
INVENTORY = COMMON | {"surfaces", "unlistedWriters", "inventorySha256"}
STATE = COMMON | {"inventorySha256", "fenceProofs", "counts", "rollbackSha256",
                  "rollbackVerified", "exclusive", "blocksNewWork"}


def canonical(value):
    return json.dumps(value, ensure_ascii=True, sort_keys=True,
                      separators=(",", ":"), allow_nan=False).encode("ascii")


def sha(value):
    return hashlib.sha256(canonical(value)).hexdigest()


def hex64(value):
    return isinstance(value, str) and re.fullmatch(r"[0-9a-f]{64}", value) is not None


def unique(pairs):
    result = {}
    for key, value in pairs:
        require(key not in result, "RECOVERY_DUPLICATE_JSON_KEY")
        result[key] = value
    return result


@dataclass(frozen=True)
class Witness:
    """Values must come from independently installed, root-private trust config."""
    uid: int
    gid: int
    public_key: bytes

    def __post_init__(self):
        require(type(self.uid) is int and self.uid > 0 and
                type(self.gid) is int and self.gid > 0 and
                type(self.public_key) is bytes and len(self.public_key) == 32,
                "RECOVERY_WITNESS_TRUST_INVALID")


def socket_read(kind, witness, request):
    """Real bounded AF_UNIX readback with socket identity and SO_PEERCRED.

    Fixed endpoint only. Custodian must provision root-owned protected
    parent and dedicated service-owned sockets; this client makes no files.
    """
    require(kind in ("inventory", "state"), "RECOVERY_WITNESS_KIND")
    directory = ROOT.lstat()
    require(stat.S_ISDIR(directory.st_mode) and directory.st_uid == 0
            and not directory.st_mode & 0o022, "RECOVERY_SOCKET_PARENT_UNTRUSTED")
    path = ROOT / (kind + ".sock")
    before = path.lstat()
    require(stat.S_ISSOCK(before.st_mode) and before.st_uid == witness.uid
            and before.st_gid == witness.gid and not before.st_mode & 0o077,
            "RECOVERY_SOCKET_UNTRUSTED")
    deadline = time.monotonic() + 5
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as stream:
        stream.settimeout(5)
        stream.connect(str(path))
        _, uid, gid = struct.unpack("3i", stream.getsockopt(
            socket.SOL_SOCKET, socket.SO_PEERCRED, struct.calcsize("3i")))
        require((uid, gid) == (witness.uid, witness.gid), "RECOVERY_PEER_MISMATCH")
        after = path.lstat()
        require((before.st_dev, before.st_ino, before.st_uid, before.st_gid, before.st_mode) ==
                (after.st_dev, after.st_ino, after.st_uid, after.st_gid, after.st_mode)
                and (directory.st_dev, directory.st_ino) ==
                (ROOT.lstat().st_dev, ROOT.lstat().st_ino), "RECOVERY_SOCKET_CHANGED")
        stream.sendall(canonical(request) + b"\n")
        stream.shutdown(socket.SHUT_WR)
        data = bytearray()
        while True:
            remaining = deadline - time.monotonic()
            require(remaining > 0, "RECOVERY_WITNESS_TIMEOUT")
            stream.settimeout(remaining)
            chunk = stream.recv(min(4096, MAX_REPLY + 1 - len(data)))
            if not chunk:
                break
            data.extend(chunk)
            require(len(data) <= MAX_REPLY, "RECOVERY_WITNESS_OVERSIZE")
    return bytes(data)


def verified(raw, kind, witness, request, now):
    require(type(raw) is bytes and 0 < len(raw) <= MAX_REPLY,
            "RECOVERY_WITNESS_SIZE")
    packet = json.loads(raw, object_pairs_hook=unique)
    require(type(packet) is dict and set(packet) == {"statement", "signature"},
            "RECOVERY_WITNESS_SHAPE")
    stmt, signature = packet["statement"], packet["signature"]
    require(type(stmt) is dict and set(stmt) == (INVENTORY if kind == "inventory" else STATE)
            and isinstance(signature, str) and re.fullmatch(r"[0-9a-f]{128}", signature),
            "RECOVERY_WITNESS_SHAPE")
    try:
        Ed25519PublicKey.from_public_bytes(witness.public_key).verify(
            bytes.fromhex(signature), b"CST-DEV-RECOVERY-READBACK-V1\x00" + canonical(stmt))
    except InvalidSignature:
        raise Denied("RECOVERY_WITNESS_SIGNATURE_INVALID") from None
    require(all(stmt.get(k) == v for k, v in request.items()),
            "RECOVERY_WITNESS_BINDING")
    observed, expires = instant(stmt["observedAt"]), instant(stmt["expiresAt"])
    require(observed <= now < expires and now - observed <= timedelta(seconds=30)
            and expires - observed <= timedelta(minutes=5), "RECOVERY_WITNESS_STALE")
    require(hex64(stmt["runtimeId"]) and hex64(stmt["profileSha256"])
            and isinstance(stmt["runtimeImage"], str)
            and re.fullmatch(r"sha256:[0-9a-f]{64}", stmt["runtimeImage"]),
            "RECOVERY_WITNESS_RUNTIME")
    return stmt


def official_inputs():
    """Use the existing authenticated GitHub and immutable DEV health path.

    If the real fence also blocks the approved read-only health endpoint,
    denial is intentional; a reviewed read-only path is then required.
    """
    from pr2081_premerge_executor import health
    repo = f"repos/{REPO}"
    pr = gh(f"{repo}/pulls/2085")
    require(pr.get("head", {}).get("sha") == RECOVERY_HEAD,
            "RECOVERY_SUPPORT_HEAD_CHANGED")
    develop = gh(f"{repo}/git/ref/heads/develop")["object"]["sha"]
    rules = gh(f"{repo}/rules/branches/develop")
    required = {}
    for rule in rules:
        if rule.get("type") == "required_status_checks":
            require(rule["parameters"].get("strict_required_status_checks_policy") is True,
                    "RECOVERY_RULESET_NOT_STRICT")
            for item in rule["parameters"]["required_status_checks"]:
                name, app = item["context"], item.get("integration_id")
                require(type(app) is int and app > 0 and
                        required.get(name, app) == app, "RECOVERY_CHECK_APP_UNPINNED")
                required[name] = app
    require(all(required.get(k) == v for k, v in MANDATORY.items()),
            "RECOVERY_REQUIRED_CHECKS_MISSING")
    checks = complete_pages(gh(f"{repo}/commits/{RECOVERY_HEAD}/check-runs?filter=all&per_page=100", True),
                            "checks")
    for name, app in required.items():
        matching = [c for c in checks if c.get("name") == name]
        require(bool(matching), "RECOVERY_REQUIRED_CHECK_MISSING")
        latest = max(matching, key=lambda c: c["id"])
        require(latest.get("head_sha") == RECOVERY_HEAD and
                latest.get("app", {}).get("id") == app and
                latest.get("status") == "completed" and latest.get("conclusion") == "success",
                "RECOVERY_REQUIRED_CHECK_NOT_SUCCESS")
    reviews = complete_pages(gh(f"{repo}/pulls/2085/reviews?per_page=100", True), "reviews")
    image = subprocess.run(["docker", "image", "inspect",
                           "core-ai-dev:pr2081-baseline-r83-f7be6a707cb3",
                           "--format", "{{.Id}}"], capture_output=True, text=True,
                           check=True, timeout=10).stdout.strip()
    code, health_sha, body = health(18082)
    require(code == 200 and json.loads(body).get("status") == "ok",
            "RECOVERY_RUNTIME_HEALTH_UNVERIFIED")
    require(pr == gh(f"{repo}/pulls/2085") and
            develop == gh(f"{repo}/git/ref/heads/develop")["object"]["sha"],
            "RECOVERY_GITHUB_CONTEXT_CHANGED")
    return dict(current_develop=develop, candidate_image=image, health_sha=health_sha,
                pr=pr, reviews=reviews, source_ci_verified=True)


class RecoveryReadbackAdapter:
    """Consume independent live statements under the existing release lock.

    The inventory authority must independently enumerate all actual DEV
    admissions, including non-DB effects and preserved OAuth/OTP routes;
    the state authority must observe the real held barriers, fresh unfiltered
    counts, and reviewed rollback, not echo expected values. Neither service
    or private key is provisioned by this component.
    """
    def __init__(self, inventory, state, *, reader=socket_read,
                 clock=lambda: datetime.now(timezone.utc)):
        require(isinstance(inventory, Witness) and isinstance(state, Witness)
                and inventory.uid != state.uid and inventory.gid != state.gid
                and inventory.public_key != state.public_key,
                "RECOVERY_WITNESSES_NOT_DISTINCT")
        self.inventory, self.state = inventory, state
        self.reader, self.clock = reader, clock

    def snapshot(self, attempt, runtime):
        require(isinstance(attempt, str) and re.fullmatch(r"[0-9a-f]{32}", attempt),
                "RECOVERY_ATTEMPT_INVALID")
        common = dict(scope=SCOPE, attempt=attempt, repository=REPO,
                      environment="CST-DEV", source=RECOVERY_HEAD, base=BASE,
                      candidate=HEAD, image=TARGET_IMAGE, runtimeId=runtime.id,
                      runtimeImage=runtime.image)
        results = []
        for kind, witness in (("inventory", self.inventory), ("state", self.state)):
            request = dict(common, kind=kind, challenge=secrets.token_hex(32))
            raw = self.reader(kind, witness, request)
            results.append(verified(raw, kind, witness, request, self.clock()))
        inv, state = results
        require(type(inv["surfaces"]) is list and len(inv["surfaces"]) == len(SURFACES)
                and set(inv["surfaces"]) == SURFACES
                and type(inv["unlistedWriters"]) is int and inv["unlistedWriters"] == 0
                and hex64(inv["inventorySha256"]) and
                inv["inventorySha256"] == state["inventorySha256"]
                and inv["profileSha256"] == state["profileSha256"],
                "RECOVERY_INVENTORY_INCOMPLETE")
        proofs = state["fenceProofs"]
        require(type(proofs) is dict and set(proofs) == SURFACES
                and all(hex64(v) for v in proofs.values())
                and len(set(proofs.values())) == len(SURFACES)
                and state["exclusive"] is True and state["blocksNewWork"] is True,
                "RECOVERY_FENCE_INCOMPLETE")
        counts = state["counts"]
        require(type(counts) is dict and set(counts) == ZERO_COUNTS
                and all(type(v) is int and v == 0 for v in counts.values()),
                "RECOVERY_WORK_NOT_QUIESCENT")
        require(state["rollbackVerified"] is True and hex64(state["rollbackSha256"]),
                "RECOVERY_ROLLBACK_UNVERIFIED")
        now = self.clock()
        observed = min(instant(x["observedAt"]) for x in results)
        expires = min(instant(x["expiresAt"]) for x in results)
        require(observed <= now < expires and now - observed <= timedelta(seconds=30),
                "RECOVERY_COMBINED_READBACK_STALE")
        receipt = sha(dict(common, inventorySha256=inv["inventorySha256"],
                           profileSha256=inv["profileSha256"], fenceProofs=proofs))
        context = dict(runtime_id=runtime.id, runtime_image=runtime.image,
                       runtime_profile_sha256=inv["profileSha256"],
                       fence_receipt_sha256=receipt,
                       rollback_receipt_sha256=state["rollbackSha256"])
        fence = dict(counts, receipt_sha256=receipt, exclusive=True,
                     blocks_new_work=True, scope=SHARED_FENCE_SCOPE,
                     complete_admission_coverage=True,
                     observed_at=observed.isoformat().replace("+00:00", "Z"),
                     expires_at=expires.isoformat().replace("+00:00", "Z"))
        return context, fence

    def admit(self, *, attempt, read_official_inputs=official_inputs):
        """Read-only admission; no activation. Provider must preserve fence
        after lock exit; future cutover must re-read under the same lock.
        read_official_inputs is the existing independently verified GitHub/
        immutable-image/health input provider, not request-supplied assertions.
        """
        with release_lock():
            runtime = inspect_target()
            before, _ = self.snapshot(attempt, runtime)
            inputs = read_official_inputs()
            require(type(inputs) is dict and set(inputs) == {
                "current_develop", "candidate_image", "health_sha", "pr",
                "reviews", "source_ci_verified"}, "RECOVERY_OFFICIAL_INPUTS_SHAPE")
            require(inspect_target() == runtime, "RECOVERY_RUNTIME_CHANGED")
            after, fence = self.snapshot(attempt, runtime)
            require(inspect_target() == runtime and before == after,
                    "RECOVERY_CONTEXT_CHANGED")
            return evaluate(context=before, current_context=after, fence=fence,
                            now=self.clock(), **inputs)
