"""Bounded kernel ingress fence for enumerated existing CST-DEV API fronts.

This is an enforcement adapter, NOT a complete recovery grant. It blocks
new TCP traffic to the identified container's API port at namespace input.
Isolated tests cover IPv4 and IPv6 loopback; other network paths are not
independently verified.
A separate reviewed coordinator must establish complete admission topology,
read persistent work stores, retain the fence over the replacement handoff,
and validate dev_baseline_recovery_admission before attempting cutover.
"""
import fcntl
import hashlib
import json
import os
import re
import stat
import subprocess
from contextlib import contextmanager
from dataclasses import dataclass

LOCK = "/run/lock/cst-vps-dev-release.lock"
NAME = "core-ai-dev"
NETWORK = "ai-core-workers_control"
TABLE = "cst_dev_recovery"
CHAIN = "admission"
PROJECT = "xssrfshdrtdfupgqwfdw"
OFF = ("AI_DEV_BACKGROUND_RUNTIME_ENABLED", "AI_CORE_DEV_CONTINUITY_ENABLED",
       "AI_CORE_DEV_BROWSER_WAKE_ENABLED", "AI_TASK_LEDGER_SYNC_ENABLED",
       "AI_DISPATCHER_ENABLED")
PORTS = (3000, 8080)
# Existing DEV HTTP admission fronts only. Never accept an arbitrary
# container name or port from a caller. A known name is not proof of safety.
TARGETS = (
    ("core-ai-dev", 18082),
    ("core-ai-dev-pr2080-canary", 18185),
    ("ai-engine-dev-oauth-web", 18098),
    ("cst-dev-mcp-gateway-oauth-aligned", 18117),
)
TARGET_PORTS = dict(TARGETS)
# A whole-port deny on mixed-purpose OAuth/MCP fronts may disrupt identity
# traffic. Until a reviewed route-scoped adapter exists, never mutate them.
WHOLE_PORT_SCOPE = frozenset((NAME, "core-ai-dev-pr2080-canary"))


class FenceDenied(RuntimeError):
    pass


def require(condition, reason):
    if not condition:
        raise FenceDenied(reason)


def run(args, *, data=None, pass_fds=()):
    # Never log Docker Config.Env or subprocess stderr (may contain secrets).
    result = subprocess.run(args, input=data, text=True, capture_output=True,
                            pass_fds=pass_fds, timeout=15, check=False)
    require(result.returncode == 0, "FENCE_COMMAND_FAILED:" + args[0])
    return result.stdout


def digest(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True,
                                     separators=(",", ":")).encode()).hexdigest()


@dataclass(frozen=True)
class Runtime:
    id: str
    image: str
    pid: int
    port: int
    namespace: tuple


def inspect_target(name=NAME):
    require(name in TARGET_PORTS, "FENCE_TARGET_NOT_ALLOWLISTED")
    raw = json.loads(run(["docker", "inspect", name]))
    require(len(raw) == 1, "FENCE_TARGET_AMBIGUOUS")
    c = raw[0]
    require(c["Name"] == "/" + name and c["State"]["Running"]
            and not c["State"]["Paused"] and not c["HostConfig"]["Privileged"]
            and c["HostConfig"]["NetworkMode"] == NETWORK
            and set(c["NetworkSettings"]["Networks"]) == {NETWORK}
            and not c["HostConfig"].get("CapAdd")
            and re.fullmatch(r"[a-f0-9]{64}", c["Id"])
            and re.fullmatch(r"sha256:[a-f0-9]{64}", c["Image"]),
            "FENCE_TARGET_IDENTITY_INVALID")
    env = dict(x.split("=", 1) for x in c["Config"]["Env"])
    require(env.get("APP_ENV") == env.get("NODE_ENV") == "development"
            and all(env.get(k) == "false" for k in OFF)
            and env.get("PORT") in {str(p) for p in PORTS},
            "FENCE_BACKGROUND_PROFILE_UNVERIFIED")
    # The actual DEV project URL and runtime role are checked by the separate
    # database census. Do not derive identity from a substring in credentials.
    from urllib.parse import urlsplit
    require(urlsplit(env.get("SUPABASE_URL_DEV", "")).hostname ==
            PROJECT + ".supabase.co", "FENCE_DEV_PROJECT_MISMATCH")
    port = int(env["PORT"])
    require(c["HostConfig"]["PortBindings"] ==
            {f"{port}/tcp": [{"HostIp": "127.0.0.1", "HostPort": str(TARGET_PORTS[name])}]},
            "FENCE_PORT_BINDING_MISMATCH")
    pid = c["State"]["Pid"]
    require(type(pid) is int and pid > 1, "FENCE_TARGET_PID_INVALID")
    ns = os.stat(f"/proc/{pid}/ns/net")
    host = os.stat("/proc/self/ns/net")
    require((ns.st_dev, ns.st_ino) != (host.st_dev, host.st_ino),
            "FENCE_HOST_NAMESPACE_DENIED")
    # No other Docker workload may share this namespace. A private namespace
    # cannot rule out non-Docker writers or other runtimes sharing the DB.
    for cid in run(["docker", "ps", "-q", "--no-trunc"]).splitlines():
        if cid == c["Id"]:
            continue
        require(re.fullmatch(r"[a-f0-9]{64}", cid), "FENCE_PEER_ID_INVALID")
        other = json.loads(run(["docker", "inspect", cid]))[0]
        p = other["State"]["Pid"]
        if p > 0:
            s = os.stat(f"/proc/{p}/ns/net")
            require((s.st_dev, s.st_ino) != (ns.st_dev, ns.st_ino),
                    "FENCE_SHARED_NAMESPACE_DENIED")
    return Runtime(c["Id"], c["Image"], pid, port, (ns.st_dev, ns.st_ino))


@contextmanager
def release_lock():
    require(os.geteuid() == 0, "FENCE_ROOT_REQUIRED")
    fd = os.open(LOCK, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600)
    try:
        s = os.fstat(fd)
        require(stat.S_ISREG(s.st_mode) and s.st_uid == 0 and s.st_nlink == 1
                and not s.st_mode & 0o022, "FENCE_LOCK_FILE_UNTRUSTED")
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        current = os.stat(LOCK, follow_symlinks=False)
        require((s.st_dev, s.st_ino) == (current.st_dev, current.st_ino),
                "FENCE_LOCK_REPLACED")
        yield fd
    finally:
        os.close(fd)


def ruleset(port, attempt):
    require(port in PORTS and re.fullmatch(r"[a-f0-9]{32}", attempt),
            "FENCE_RULE_INPUT_INVALID")
    return (f"create table inet {TABLE}\n"
            f"create chain inet {TABLE} {CHAIN} {{ type filter hook input "
            "priority -300; policy accept; }\n"
            f"add rule inet {TABLE} {CHAIN} tcp dport {port} reject with tcp reset "
            f'comment "cst-dev-fence:{attempt}"\n')


def verify_rules(raw, port, attempt):
    # nft JSON uses exact match and reject expressions. Reject extra rules,
    # chains, policies, or unexpected attributes other than kernel handles.
    ruleset(port, attempt)
    records = json.loads(raw)["nftables"]
    actual = []
    for item in records:
        if set(item) == {"metainfo"}:
            continue
        require(len(item) == 1, "FENCE_RULE_READBACK_INVALID")
        kind, data = next(iter(item.items()))
        actual.append({kind: {k: v for k, v in data.items() if k != "handle"}})
    expected = [
        {"table": {"family": "inet", "name": TABLE}},
        {"chain": {"family": "inet", "table": TABLE, "name": CHAIN,
                   "type": "filter", "hook": "input", "prio": -300, "policy": "accept"}},
        {"rule": {"family": "inet", "table": TABLE, "chain": CHAIN,
                  "comment": "cst-dev-fence:" + attempt,
                  "expr": [{"match": {"op": "==", "left": {"payload":
                           {"protocol": "tcp", "field": "dport"}}, "right": port}},
                           {"reject": {"type": "tcp reset"}}]}}
    ]
    require(actual == expected, "FENCE_RULE_READBACK_MISMATCH")
    return digest(expected)


class IngressFence:
    """Use only inside release_lock(); no automatic un-fence on exception.

    The returned receipt binds actual kernel enforcement to one immutable
    runtime. It deliberately never says 'blocks_new_work' for shared DEV.
    """
    def __init__(self, locked_fd, attempt, name=NAME):
        self.locked_fd = locked_fd
        self.attempt = attempt
        self.name = name
        require(re.fullmatch(r"[a-f0-9]{32}", attempt), "FENCE_ATTEMPT_INVALID")
        self.runtime = inspect_target(self.name)
        self.ns = os.open(f"/proc/{self.runtime.pid}/ns/net", os.O_RDONLY | os.O_CLOEXEC)
        try:
            s = os.fstat(self.ns)
            require((s.st_dev, s.st_ino) == self.runtime.namespace,
                    "FENCE_NAMESPACE_CHANGED")
            self._verify_target()
        except BaseException:
            os.close(self.ns)
            raise

    def _verify_target(self):
        s = os.fstat(self.locked_fd)
        current = os.stat(LOCK, follow_symlinks=False)
        require((s.st_dev, s.st_ino) == (current.st_dev, current.st_ino),
                "FENCE_LOCK_REPLACED")
        # Verify the caller still owns the exclusive lock on this file
        # description; a second independent descriptor must not acquire it.
        fcntl.flock(self.locked_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        other = os.open(LOCK, os.O_RDWR | os.O_NOFOLLOW | os.O_CLOEXEC)
        try:
            try:
                fcntl.flock(other, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                pass
            else:
                raise FenceDenied("FENCE_LOCK_NOT_EXCLUSIVE")
        finally:
            os.close(other)
        require(inspect_target(self.name) == self.runtime, "FENCE_RUNTIME_CHANGED")

    def _nft(self, *args, data=None):
        return run(["nsenter", f"--net=/proc/self/fd/{self.ns}",
                    "nft", *args], data=data, pass_fds=(self.ns,))

    def acquire(self):
        require(self.name in WHOLE_PORT_SCOPE, "FENCE_MIXED_PURPOSE_PORT_DENIED")
        self._verify_target()
        # create (not add) denies an existing table; all commands atomic.
        self._nft("-f", "-", data=ruleset(self.runtime.port, self.attempt))
        return self.readback()

    def readback(self):
        self._verify_target()
        rule_digest = verify_rules(self._nft("-j", "list", "table", "inet", TABLE),
                                   self.runtime.port, self.attempt)
        self._verify_target()
        return {"scope": "CST_DEV_TARGET_TCP_INGRESS_ONLY",
                "runtime_id": self.runtime.id, "runtime_image": self.runtime.image,
                "namespace": list(self.runtime.namespace), "port": self.runtime.port,
                "attempt": self.attempt, "rule_digest": rule_digest,
                "transport_fenced": True}

    def abort_before_cutover(self, expected_receipt):
        # Explicit pre-cutover abort only. Never delete a foreign/changed rule
        # or reopen a replacement runtime. No context-manager automatic release.
        require(self.readback() == expected_receipt, "FENCE_ABORT_IDENTITY_MISMATCH")
        self._nft("delete", "table", "inet", TABLE)
        self._verify_target()
        listing = json.loads(self._nft("-j", "list", "tables"))["nftables"]
        require(not any(x.get("table", {}).get("name") == TABLE for x in listing),
                "FENCE_REMOVAL_UNVERIFIED")

    def close_handle(self):
        # Closing the descriptor does not remove the installed fence.
        os.close(self.ns)


def front_scope_plan():
    """Explicit scope classification, not runtime verification or receipt."""
    return {
        "whole_port_candidates": tuple(name for name, _ in TARGETS if name in WHOLE_PORT_SCOPE),
        "deferred_mixed_purpose": tuple(name for name, _ in TARGETS if name not in WHOLE_PORT_SCOPE),
    }


class IngressFenceGroup:
    """Fixed-front transport fencing; never certifies persistent work drain.

    Preflight every known front before writing a single rule. Missing,
    unsafe or changed runtime is a denial, not an exclusion. This is NOT
    a topology discovery or complete admission proof: a caller must
    independently prove no additional writers/admission paths exist.
    A partial/ambiguous acquire leaves installed rules in place for exact
    identity-bound reconciliation; it never automatically opens traffic.
    """
    def __init__(self, locked_fd, attempt):
        self.attempt = attempt
        self.fences = {}
        self.receipts = {}
        try:
            for name, _ in TARGETS:
                self.fences[name] = IngressFence(locked_fd, attempt, name)
            identities = [f.runtime.id for f in self.fences.values()]
            namespaces = [f.runtime.namespace for f in self.fences.values()]
            require(len(set(identities)) == len(TARGETS)
                    and len(set(namespaces)) == len(TARGETS),
                    "FENCE_GROUP_DUPLICATE_RUNTIME")
            self.verify_preflight()
        except BaseException:
            self.close_handles()
            raise

    def verify_preflight(self):
        require(tuple(self.fences) == tuple(n for n, _ in TARGETS),
                "FENCE_GROUP_INCOMPLETE")
        for fence in self.fences.values():
            fence._verify_target()
        # Intentionally do not install even the safe subset when any
        # required front is deferred. A partial live fence is not useful
        # to this recovery and can disrupt unrelated traffic.
        require(not front_scope_plan()["deferred_mixed_purpose"],
                "FENCE_MIXED_PURPOSE_PORT_DENIED")

    def acquire(self):
        self.verify_preflight()
        for name, fence in self.fences.items():
            require(name not in self.receipts, "FENCE_GROUP_ALREADY_ACQUIRED")
            self.receipts[name] = fence.acquire()
        return self.readback()

    def readback(self):
        self.verify_preflight()
        require(tuple(self.receipts) == tuple(self.fences), "FENCE_GROUP_PARTIAL")
        readback = {name: fence.readback() for name, fence in self.fences.items()}
        require(readback == self.receipts, "FENCE_GROUP_RECEIPT_CHANGED")
        return {"scope": "CST_DEV_ENUMERATED_HTTP_TRANSPORT_ONLY",
                "attempt": self.attempt, "front_receipts": readback}

    def close_handles(self):
        for fence in self.fences.values():
            fence.close_handle()
        self.fences.clear()
