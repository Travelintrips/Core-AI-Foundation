import json
import http.client
import fcntl
import stat
import uuid
import re
import socket
import ssl
import threading
import os
import random
import pathlib
import sys
import time
import urllib.error
import urllib.request
import urllib.parse

API_BASE = os.environ.get("AI_CORE_BASE_URL", "https://aicore.cstlogistic.co.id/api").rstrip("/")
TOKEN = os.environ.get("AI_CORE_SCOPED_AGENT_TOKEN", "").strip()
CLIENT_ID = os.environ["AI_CORE_EXTERNAL_AGENT_CLIENT_ID"].strip()
RUNTIME = os.environ["AI_CORE_EXTERNAL_AGENT_RUNTIME"].strip().lower()
RECONNECT_BASE_SECONDS = max(2, min(60, int(os.environ.get("AI_CORE_AGENT_RECONNECT_BASE_SECONDS", "5"))))
LEASE_SECONDS = max(30, min(300, int(os.environ.get("AI_CORE_AGENT_WORK_LEASE_SECONDS", "120"))))
TIMEOUT_SECONDS = max(10, min(300, int(os.environ.get("AI_CORE_AGENT_WORK_TIMEOUT_SECONDS", "120"))))
OPENHANDS_URL = os.environ.get("OPENHANDS_INTERNAL_URL", "http://openhands:8000").rstrip("/")
OPENHANDS_KEY = os.environ.get("OPENHANDS_LOCAL_BACKEND_API_KEY", "").strip()
N8N_WORK_URL = os.environ.get(
    "N8N_AGENT_WORK_WEBHOOK_URL",
    "http://n8n:5678/webhook/ai-core-external-work",
).strip()
OPENCLAW_URL = os.environ.get(
    "OPENCLAW_INTERNAL_URL",
    "http://openclaw:18789",
).rstrip("/")
OPENCLAW_TOKEN = os.environ.get("OPENCLAW_GATEWAY_TOKEN", "").strip()
OPENCLAW_AGENT_ID = os.environ.get("OPENCLAW_AGENT_ID", "main").strip() or "main"
REGISTER_PRESENCE = os.environ.get("AI_CORE_AGENT_REGISTER_PRESENCE", "false").strip().lower() == "true"
HEARTBEAT_SECONDS = max(15, min(120, int(os.environ.get("AI_CORE_AGENT_HEARTBEAT_SECONDS", "60"))))
STATE_DIR = os.environ.get("AI_CORE_AGENT_STATE_DIR", "").strip()


def save_state(name, value):
    if not STATE_DIR:
        return
    directory = pathlib.Path(STATE_DIR)
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    target = directory / name
    temporary = directory / (name + ".tmp")
    with open(temporary, "w", encoding="utf-8", opener=lambda p, f: os.open(p, f, 0o600)) as handle:
        json.dump(value, handle)
        handle.flush()
        os.fsync(handle.fileno())
    os.replace(temporary, target)
    descriptor = os.open(directory, os.O_RDONLY)
    try:
        os.fsync(descriptor)
    finally:
        os.close(descriptor)


def load_pending():
    if not STATE_DIR:
        return None
    path = pathlib.Path(STATE_DIR) / "pending-result.json"
    if not path.exists():
        return None
    with path.open(encoding="utf-8") as handle:
        pending = json.load(handle)
    if pending.get("clientId") != CLIENT_ID or pending.get("runtime") != RUNTIME:
        raise RuntimeError("Pending result belongs to a different worker; refusing new claims")
    return pending


def healthcheck():
    if not STATE_DIR:
        return 1
    try:
        with (pathlib.Path(STATE_DIR) / "health.json").open(encoding="utf-8") as handle:
            health = json.load(handle)
        fresh = 0 <= time.time() - health["updatedAt"] <= TIMEOUT_SECONDS + 120
        return 0 if fresh and health["state"] in ("idle", "executing", "ready") else 1
    except (OSError, ValueError, KeyError, TypeError):
        return 1


def mark_health(state):
    save_state("health.json", {"clientId": CLIENT_ID, "state": state, "updatedAt": time.time()})


class WorkStreamEnded(ConnectionError):
    """Normal server-side SSE EOF; the caller should reconnect without claiming work."""


def work_events():
    """Only ready/work_available wake the queue. Keepalives never cause claims."""
    url = API_BASE + "/ai/agent-runtime/work/stream?" + urllib.parse.urlencode({"clientId": CLIENT_ID})
    request = urllib.request.Request(url, headers={
        "Authorization": "Bearer " + TOKEN, "Accept": "text/event-stream",
    })
    with urllib.request.urlopen(request, timeout=45) as response:
        if "text/event-stream" not in response.headers.get("Content-Type", ""):
            raise RuntimeError("Expected an authenticated work event stream")
        event, data = "", []
        for raw in response:
            if len(raw) > 8192:
                raise RuntimeError("Work event line too large")
            line = raw.decode("utf-8").rstrip("\r\n")
            mark_health("idle")
            if not line:
                if event in ("ready", "work_available"):
                    payload = json.loads("\n".join(data))
                    if payload.get("clientId") != CLIENT_ID:
                        raise RuntimeError("Work event worker mismatch")
                    yield payload
                event, data = "", []
            elif line.startswith("event:"):
                event = line[6:].strip()
            elif line.startswith("data:"):
                data.append(line[5:].strip())
                if sum(map(len, data)) > 16384:
                    raise RuntimeError("Work event data too large")
    raise WorkStreamEnded("Work event stream ended; reconnecting")


def _request(method, url, body=None, headers=None, timeout=None):
    data = None if body is None else json.dumps(body).encode("utf-8")
    request = urllib.request.Request(
        url,
        data=data,
        method=method,
        headers={
            "accept": "application/json",
            **({"content-type": "application/json"} if body is not None else {}),
            **(headers or {}),
        },
    )
    try:
        with urllib.request.urlopen(request, timeout=timeout or TIMEOUT_SECONDS) as response:
            raw = response.read().decode("utf-8", errors="replace")
            payload = json.loads(raw) if raw else {}
            return int(response.status), payload
    except urllib.error.HTTPError as exc:
        raw = exc.read().decode("utf-8", errors="replace")
        try:
            payload = json.loads(raw) if raw else {}
        except json.JSONDecodeError:
            payload = {"error": {"message": raw[:4000]}}
        return int(exc.code), payload


def _ai_core(method, path, body=None):
    return _request(
        method,
        API_BASE + path,
        body,
        headers={"authorization": "Bearer " + TOKEN},
        timeout=30,
    )


def heartbeat_presence():
    if not REGISTER_PRESENCE:
        return
    status, payload = _ai_core(
        "POST",
        "/ai/agent-runtime/presence/" + CLIENT_ID + "/heartbeat",
        {"health": "healthy", "version": "external-agent-supervisor",
         "details": {"runtime": RUNTIME, "workerMode": "bounded"}},
    )
    if status < 200 or status >= 300:
        raise RuntimeError("AI Core presence heartbeat HTTP " + str(status))


def claim_work():
    try:
        status, payload = _ai_core(
            "POST",
            "/ai/agent-runtime/work/claim",
            {"clientId": CLIENT_ID, "leaseSeconds": LEASE_SECONDS},
        )
        if status == 204:
            return None
        if status != 200:
            raise RuntimeError("AI Core claim rejected HTTP " + str(status))
        if not isinstance(payload, dict) or not all(payload.get(k) for k in ("commandId", "claimToken", "instruction")):
            raise RuntimeError("AI Core returned an invalid work claim")
        return payload
    except urllib.error.HTTPError as exc:
        if int(exc.code) == 204:
            return None
        raise


class ExternalAgentExecutionError(RuntimeError):
    def __init__(self, message, details=None):
        super().__init__(message)
        self.details = details or {}


def report_result(work, ok, message, details):
    status, _ = _ai_core(
        "POST",
        "/ai/agent-runtime/work/" + str(work["commandId"]) + "/result",
        {
            "clientId": CLIENT_ID,
            "claimToken": work["claimToken"],
            "status": "COMPLETED" if ok else "FAILED",
            "message": str(message)[:50000],
            "details": details,
        },
    )
    if not 200 <= status < 300:
        raise RuntimeError("AI Core result not acknowledged HTTP " + str(status))


def deliver_pending(pending):
    report_result(pending["work"], pending["ok"], pending["message"], pending["details"])
    if STATE_DIR:
        (pathlib.Path(STATE_DIR) / "pending-result.json").unlink()
    print("result accepted client=" + CLIENT_ID + " command=" + str(pending["work"]["commandId"]), flush=True)


def _openhands_headers():
    if not OPENHANDS_KEY:
        raise RuntimeError("OPENHANDS_LOCAL_BACKEND_API_KEY is required")
    return {"X-Session-API-Key": OPENHANDS_KEY}


def run_openhands(work):
    model = "openai/ai-core-agent"
    conversation_payload = {
        "workspace": {
            "working_dir": "/projects",
            "kind": "LocalWorkspace",
        },
        "initial_message": {
            "role": "user",
            "content": [{"type": "text", "text": str(work["instruction"])}],
            "run": True,
        },
        "max_iterations": 25,
        "stuck_detection": True,
        "autotitle": False,
        "agent": {
            "kind": "Agent",
            "llm": {
                "model": model,
                "api_key": TOKEN,
                "base_url": API_BASE + "/ai/agent-runtime/v1",
                "usage_id": "ai-core-openhands-worker",
                "is_subscription": False,
            },
            "tools": [
                {"name": "terminal", "params": {}},
                {"name": "file_editor", "params": {}},
                {"name": "task_tracker", "params": {}},
            ],
            "agent_context": {
                "system_message_suffix": (
                    "You are the OpenHands coding executor managed by AI Core. "
                    "Stay inside the mounted /projects workspace. "
                    "Never deploy to production or bypass AI Core approval gates."
                )
            },
        },
    }

    _, conversation = _request(
        "POST",
        OPENHANDS_URL + "/api/conversations",
        conversation_payload,
        headers=_openhands_headers(),
        timeout=30,
    )
    conversation_id = str(
        conversation.get("id")
        or conversation.get("conversation_id")
        or ""
    ).strip()
    if not conversation_id:
        raise RuntimeError("OpenHands did not return a conversation id")

    deadline = time.monotonic() + TIMEOUT_SECONDS
    last_response = ""
    while time.monotonic() < deadline:
        _, result = _request(
            "GET",
            OPENHANDS_URL
            + "/api/conversations/"
            + conversation_id
            + "/agent_final_response",
            headers=_openhands_headers(),
            timeout=30,
        )
        if isinstance(result, dict):
            last_response = str(result.get("response") or "").strip()
        if last_response:
            return last_response[:20000], {
                "runtime": "openhands-native-conversation",
                "model": model,
                "conversationId": conversation_id,
            }
        time.sleep(2)

    raise RuntimeError(
        "OpenHands conversation timed out before producing a final response"
    )


def run_n8n(work):
    _, result = _request(
        "POST",
        N8N_WORK_URL,
        {
            "commandId": work["commandId"],
            "instruction": work["instruction"],
            "clientId": CLIENT_ID,
        },
        timeout=TIMEOUT_SECONDS,
    )
    if isinstance(result, dict):
        message = str(result.get("message") or result.get("status") or "").strip()
    else:
        message = ""
    if not message:
        message = json.dumps(result, ensure_ascii=False)[:20000]
    return message, {"runtime": "n8n-webhook", "workflow": "AI Core External Work"}


def _openclaw_output_text(payload):
    if not isinstance(payload, dict):
        return ""
    direct = payload.get("output_text")
    if isinstance(direct, str) and direct.strip():
        return direct.strip()
    chunks = []
    for item in payload.get("output") or []:
        if not isinstance(item, dict):
            continue
        for part in item.get("content") or []:
            if not isinstance(part, dict):
                continue
            text = part.get("text")
            if isinstance(text, str) and text.strip():
                chunks.append(text.strip())
    return "\n".join(chunks).strip()


def run_openclaw(work):
    if not OPENCLAW_TOKEN:
        raise RuntimeError("OPENCLAW_GATEWAY_TOKEN is required")
    status, result = _request(
        "POST",
        OPENCLAW_URL + "/v1/responses",
        {
            "model": "openclaw/" + OPENCLAW_AGENT_ID,
            "input": str(work["instruction"]),
            "user": "ai-core-external-agent",
        },
        headers={
            "authorization": "Bearer " + OPENCLAW_TOKEN,
            "x-openclaw-agent-id": OPENCLAW_AGENT_ID,
        },
        timeout=TIMEOUT_SECONDS,
    )
    if status < 200 or status >= 300:
        error_obj = result.get("error") if isinstance(result, dict) else None
        if isinstance(error_obj, dict):
            detail = str(error_obj.get("message") or error_obj.get("type") or "").strip()
            upstream_error = {
                "message": error_obj.get("message"),
                "type": error_obj.get("type"),
                "code": error_obj.get("code"),
                "param": error_obj.get("param"),
            }
        else:
            detail = str(error_obj or result or "").strip()
            upstream_error = {
                "message": detail or None,
                "type": None,
                "code": None,
                "param": None,
            }
        raise ExternalAgentExecutionError(
            ("OpenClaw returned HTTP " + str(status) + (": " + detail if detail else ""))[:3000],
            {
                "runtime": "openclaw-responses",
                "agentId": OPENCLAW_AGENT_ID,
                "httpStatus": status,
                "upstreamError": upstream_error,
            },
        )
    response_status = result.get("status") if isinstance(result, dict) else None
    message = _openclaw_output_text(result)
    if response_status != "completed" or not message:
        raise ExternalAgentExecutionError(
            "OpenClaw did not return a completed text response",
            {"runtime": "openclaw-responses", "responseStatus": response_status},
        )
    return message[:20000], {
        "runtime": "openclaw-responses",
        "agentId": OPENCLAW_AGENT_ID,
        "responseId": result.get("id"),
        "responseStatus": response_status,
        "commandId": str(work["commandId"]),
        "evidenceStage": "JOB_COMPLETED",
    }


def execute(work):
    if RUNTIME == "openhands":
        return run_openhands(work)
    if RUNTIME == "n8n":
        return run_n8n(work)
    if RUNTIME == "openclaw":
        return run_openclaw(work)
    raise RuntimeError("Unsupported external agent runtime: " + RUNTIME)



# Disabled by default. The dedicated DEV consumer transports only a signed
# Owner envelope from the fixed broker to the fixed Publisher. It never
# forwards arbitrary work instructions or signs any evidence.
CUSTODY_HANDOFF_HOST = "dev.cstlogistic.co.id"
CUSTODY_PUBLISHER_HOST = "dev.cstlogistic.co.id"
CUSTODY_PUBLISHER_CA_BUNDLE = "/etc/ssl/certs/ca-certificates.crt"
CUSTODY_HANDOFF_API = "/api/gpt02-reader-custody/publisher-handoff"
CUSTODY_HANDOFF_TARGET = {
    "audience": "CST-DEV/GPT02/READER-CUSTODY/WORKER-ATTESTATION/v2",
    "project": "xssrfshdrtdfupgqwfdw",
    "scope": "GPT02_READER_CREDENTIAL_CUSTODY_CST_DEV",
    "principal": "openclaw-vps-main",
    "service": "openclaw-vps-dev-consumer",
    "issuer": "CST_DEV_AGENT_CREDENTIAL_ADMIN",
}


def custody_handoff_enabled():
    return (
        os.environ.get("GPT02_DEV_CUSTODY_HANDOFF_ENABLED") == "true"
        and API_BASE in ("http://core-ai-dev:3000/api", "https://dev.cstlogistic.co.id/api")
        and CLIENT_ID == "openclaw-vps-main"
        and STATE_DIR == "/var/lib/consumer-state"
        and RUNTIME == "openclaw"
        and bool(TOKEN)
    )


class CustodyPublisherConnection(http.client.HTTPSConnection):
    def connect(self):
        # Keep normal certificate chain and hostname validation. Connect
        # directly to the known control bridge, not to an envelope-supplied URL.
        raw = socket.create_connection(("172.20.0.1", 18892), timeout=5)
        try:
            self.sock = self._context.wrap_socket(raw, server_hostname=CUSTODY_PUBLISHER_HOST)
        except Exception:
            raw.close()
            raise


def custody_publisher_tls_context(path=CUSTODY_PUBLISHER_CA_BUNDLE, owner=(0, 0)):
    # The consumer image's bundled root set is incomplete. Mount the host's
    # standard public CA bundle read-only; never mount a private CA/key or
    # disable normal chain/hostname validation.
    for parent in pathlib.Path(path).parents:
        meta = parent.lstat()
        if (not stat.S_ISDIR(meta.st_mode) or meta.st_uid not in (0, owner[0])
                or meta.st_mode & 0o022):
            raise ValueError("CUSTODY_PUBLISHER_CA_BUNDLE_UNSAFE")
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    try:
        before = os.fstat(fd)
        if (not stat.S_ISREG(before.st_mode) or (before.st_uid, before.st_gid) != owner
                or stat.S_IMODE(before.st_mode) != 0o644 or before.st_nlink != 1
                or not 1 <= before.st_size <= 1024 * 1024):
            raise ValueError("CUSTODY_PUBLISHER_CA_BUNDLE_UNSAFE")
        with os.fdopen(fd, "rb", closefd=False) as handle:
            data = handle.read(1024 * 1024 + 1)
        after = os.fstat(fd)
        if (len(data) != before.st_size or len(data) > 1024 * 1024
                or before.st_size != after.st_size or before.st_mtime_ns != after.st_mtime_ns
                or before.st_ctime_ns != after.st_ctime_ns):
            raise ValueError("CUSTODY_PUBLISHER_CA_BUNDLE_UNSAFE")
        pem = data.decode("ascii")
        if not re.fullmatch(r"(?:-----BEGIN CERTIFICATE-----\r?\n[A-Za-z0-9+/=\r\n]+-----END CERTIFICATE-----\r?\n?)+", pem):
            raise ValueError("CUSTODY_PUBLISHER_CA_BUNDLE_INVALID")
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
        context.minimum_version = ssl.TLSVersion.TLSv1_2
        context.load_verify_locations(cadata=pem)
        if not context.check_hostname or context.verify_mode != ssl.CERT_REQUIRED:
            raise ValueError("CUSTODY_PUBLISHER_TLS_POLICY_UNAVAILABLE")
        return context
    finally:
        os.close(fd)


def custody_handoff_http(publish=False, envelope=None):
    # Publisher and broker use fixed DEV HTTPS names. The consumer mounts only
    # the host's public CA bundle read-only, never a Publisher private key.
    if publish:
        context = custody_publisher_tls_context()
        conn = CustodyPublisherConnection(CUSTODY_PUBLISHER_HOST, timeout=8, context=context)
    else:
        conn = http.client.HTTPSConnection(CUSTODY_HANDOFF_HOST, timeout=8, context=ssl.create_default_context())
    try:
        headers = {"Authorization": "Bearer " + TOKEN, "Accept": "application/json", "Cache-Control": "no-store"}
        if publish:
            body = json.dumps(envelope, separators=(",", ":"), ensure_ascii=True).encode("ascii")
            if len(body) > 8192:
                raise ValueError("CUSTODY_HANDOFF_OVERSIZED")
            headers["Content-Type"] = "application/json"
            conn.request("POST", "/v1/worker-attestation", body, headers)
        else:
            conn.request("GET", CUSTODY_HANDOFF_API, headers=headers)
        res = conn.getresponse()
        raw = res.read(16385)
        if len(raw) > 16384:
            raise ValueError("CUSTODY_HANDOFF_OVERSIZED")
        if res.status == 204:
            return res.status, {}
        if res.status not in (200, 201):
            return res.status, {}
        if res.headers.get_content_type() != "application/json":
            raise ValueError("CUSTODY_HANDOFF_RESPONSE_INVALID")
        parsed = json.loads(raw.decode("utf-8", errors="strict"))
        return res.status, parsed
    finally:
        conn.close()


def valid_custody_envelope(envelope, now):
    if not isinstance(envelope, dict) or set(envelope) != {"receipt", "signature"}:
        return False
    r = envelope["receipt"]
    keys = set(CUSTODY_HANDOFF_TARGET) | {"credentialId", "credentialBinding", "nonce", "notBefore", "expiresAt"}
    if not isinstance(r, dict) or set(r) != keys or any(r.get(k) != v for k, v in CUSTODY_HANDOFF_TARGET.items()):
        return False
    if not all(isinstance(r.get(k), str) for k in ("credentialId", "credentialBinding", "nonce")):
        return False
    if not re.fullmatch(r"[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}", r["credentialId"]):
        return False
    if not re.fullmatch(r"[0-9a-f]{64}", r["credentialBinding"]) or not re.fullmatch(r"[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]", r["nonce"]):
        return False
    sig = envelope["signature"]
    if not isinstance(sig, str) or not re.fullmatch(r"[A-Za-z0-9_-]{85}[AQgw]", sig):
        return False
    start, end = r["notBefore"], r["expiresAt"]
    return type(start) is int and type(end) is int and 0 <= start <= now < end and end - start <= 3600000


def reserve_custody_attempt(nonce, expires_at, now, *, state_dir=STATE_DIR, owner=(0, 0)):
    """One durable attempt per nonce, including after consumer restart.
    No envelope, token or credential is written; only nonce and expiry.
    The private subdirectory stays in the existing DEV consumer state volume.
    """
    nonce_pattern = r"[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]"
    if (not isinstance(nonce, str) or not re.fullmatch(nonce_pattern, nonce)
            or type(expires_at) is not int or not now < expires_at <= now + 3600000):
        raise ValueError("CUSTODY_ATTEMPT_INVALID")
    def regular(fd):
        meta = os.fstat(fd)
        if (not stat.S_ISREG(meta.st_mode) or (meta.st_uid, meta.st_gid) != owner
                or stat.S_IMODE(meta.st_mode) != 0o600 or meta.st_nlink != 1):
            raise ValueError("CUSTODY_ATTEMPT_STATE_UNSAFE")
        return meta
    rootfd = os.open(state_dir, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    directory = lockfd = None
    try:
        root = os.fstat(rootfd)
        if (root.st_uid, root.st_gid) != owner or root.st_mode & 0o022:
            raise ValueError("CUSTODY_ATTEMPT_STATE_UNSAFE")
        try:
            os.mkdir("gpt02-custody-handoff", 0o700, dir_fd=rootfd)
            os.fsync(rootfd)
        except FileExistsError:
            pass
        directory = os.open("gpt02-custody-handoff", os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=rootfd)
        info = os.fstat(directory)
        if (info.st_uid, info.st_gid) != owner or stat.S_IMODE(info.st_mode) != 0o700:
            raise ValueError("CUSTODY_ATTEMPT_STATE_UNSAFE")
        lockfd = os.open("attempts.lock", os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600, dir_fd=directory)
        regular(lockfd)
        fcntl.flock(lockfd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        ledger = {}
        try:
            fd = os.open("attempts.json", os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory)
        except FileNotFoundError:
            pass
        else:
            with os.fdopen(fd, "rb") as f:
                before = regular(f.fileno())
                raw = f.read(16385)
                after = regular(f.fileno())
                if (len(raw) > 16384 or len(raw) != before.st_size or before.st_size != after.st_size
                        or before.st_mtime_ns != after.st_mtime_ns or before.st_ctime_ns != after.st_ctime_ns):
                    raise ValueError("CUSTODY_ATTEMPT_STATE_UNSAFE")
                ledger = json.loads(raw.decode("utf-8", "strict"))
        if (not isinstance(ledger, dict) or len(ledger) > 64
                or any(not re.fullmatch(nonce_pattern, k) or type(v) is not int or not 0 <= v <= now + 3600000
                       for k, v in ledger.items())):
            raise ValueError("CUSTODY_ATTEMPT_STATE_UNSAFE")
        ledger = {k: v for k, v in ledger.items() if v > now}
        if nonce in ledger:
            return False
        if len(ledger) >= 64:
            raise ValueError("CUSTODY_ATTEMPT_LIMIT")
        ledger[nonce] = expires_at
        temporary = ".attempts-" + uuid.uuid4().hex + ".tmp"
        owned = False
        try:
            fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=directory)
            owned = True
            with os.fdopen(fd, "wb") as f:
                os.fchmod(f.fileno(), 0o600)
                f.write(json.dumps(ledger, separators=(",", ":")).encode("ascii"))
                f.flush()
                os.fsync(f.fileno())
                regular(f.fileno())
            os.replace(temporary, "attempts.json", src_dir_fd=directory, dst_dir_fd=directory)
            owned = False
            os.fsync(directory)
        finally:
            if owned:
                os.unlink(temporary, dir_fd=directory)
        return True
    finally:
        if lockfd is not None:
            os.close(lockfd)
        if directory is not None:
            os.close(directory)
        os.close(rootfd)


def custody_handoff_once(attempted, http=custody_handoff_http, clock=lambda: int(time.time() * 1000), reserve=None):
    if not custody_handoff_enabled():
        return "DISABLED"
    status, packet = http()
    if status == 204:
        return "IDLE"
    if status != 200 or not isinstance(packet, dict):
        return "BROKER_UNAVAILABLE"
    if any(packet.get(k) is not False for k in ("readerE2eVerified", "signingPermitted", "dispatchPermitted")):
        return "BROKER_CONTRACT_REJECTED"
    if packet.get("state") == "RUNTIME_READBACK_VERIFIED":
        return "RUNTIME_READBACK_REPORTED"
    envelope = packet.get("envelope")
    now = clock()
    if packet.get("state") != "PENDING_PUBLICATION" or not valid_custody_envelope(envelope, now):
        return "ENVELOPE_REJECTED"
    r = envelope["receipt"]
    for nonce, expiry in list(attempted.items()):
        if expiry <= now:
            del attempted[nonce]
    if r["nonce"] in attempted:
        return "AWAITING_RUNTIME_READBACK"
    if len(attempted) >= 64:
        return "ATTEMPT_LIMIT"
    # Record before the POST: a lost/ambiguous response must not trigger
    # an automatic second write. The host Publisher also consumes nonce
    # durably. Poll only for independent readback after this attempt.
    if reserve is not None and not reserve(r["nonce"], r["expiresAt"], now):
        attempted[r["nonce"]] = r["expiresAt"]
        return "AWAITING_RUNTIME_READBACK"
    attempted[r["nonce"]] = r["expiresAt"]
    status, reply = http(publish=True, envelope=envelope)
    if (status == 201 and isinstance(reply, dict)
            and reply.get("state") == "WORKER_ATTESTATION_PUBLISHED"
            and reply.get("dispatchPermitted") is False):
        return "PUBLISHER_ACCEPTED_AWAITING_RUNTIME_READBACK"
    return "PUBLISHER_REJECTED_OR_UNCERTAIN"


def custody_handoff_loop():
    attempted = {}
    last = None
    while custody_handoff_enabled():
        try:
            state = custody_handoff_once(attempted, reserve=reserve_custody_attempt)
        except Exception:
            state = "TRANSPORT_UNCERTAIN"
        if state != last:
            print("GPT02_CUSTODY_HANDOFF=" + state, flush=True)
            last = state
        time.sleep(15)



# Independent of work claims and the pilot handoff. This transports only an
# already authorized, public canonical intent; it never issues or signs proof.
CANONICAL_PENDING_API = "/api/gpt02-reader-custody/canonical-publication/pending"
CANONICAL_PUBLISHER_API = "/v1/canonical-worker-attestation"
CANONICAL_UUID_PATTERN = r"[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}"
CANONICAL_NONCE_PATTERN = r"[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]"


def canonical_publication_enabled():
    return (
        os.environ.get("GPT02_DEV_CANONICAL_PUBLICATION_ENABLED") == "true"
        and API_BASE in ("http://core-ai-dev:3000/api", "https://dev.cstlogistic.co.id/api")
        and CLIENT_ID == "openclaw-vps-main"
        and STATE_DIR == "/var/lib/consumer-state"
        and RUNTIME == "openclaw"
        and bool(TOKEN)
    )


class CanonicalPublisherConnection(http.client.HTTPSConnection):
    def connect(self):
        # The destination cannot be supplied by the intent or work queue.
        # Reuse genuine public CA validation and the fixed DEV TLS hostname.
        raw = socket.create_connection(("172.20.0.1", 18893), timeout=5)
        try:
            self.sock = self._context.wrap_socket(raw, server_hostname=CUSTODY_PUBLISHER_HOST)
        except Exception:
            raw.close()
            raise


def _canonical_json_object(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("CANONICAL_RESPONSE_INVALID")
        result[key] = value
    return result


def valid_canonical_publication_intent(intent):
    return (
        isinstance(intent, dict) and set(intent) == {"intentId", "nonce", "digest"}
        and isinstance(intent["intentId"], str)
        and re.fullmatch(CANONICAL_UUID_PATTERN, intent["intentId"]) is not None
        and isinstance(intent["nonce"], str)
        and re.fullmatch(CANONICAL_NONCE_PATTERN, intent["nonce"]) is not None
        and isinstance(intent["digest"], str)
        and re.fullmatch(r"[0-9a-f]{64}", intent["digest"]) is not None
    )


def canonical_publication_http(publish=False, intent=None):
    # No redirects, URL/query supplied by a response, or raw error bodies.
    # TOKEN is the already installed in-process identity, never persisted here.
    if publish and not valid_canonical_publication_intent(intent):
        raise ValueError("CANONICAL_INTENT_INVALID")
    if not publish and intent is not None:
        raise ValueError("CANONICAL_INTENT_INVALID")
    if publish:
        conn = CanonicalPublisherConnection(
            CUSTODY_PUBLISHER_HOST, timeout=8, context=custody_publisher_tls_context())
    else:
        conn = http.client.HTTPSConnection(
            CUSTODY_HANDOFF_HOST, timeout=8, context=ssl.create_default_context())
    try:
        headers = {"Authorization": "Bearer " + TOKEN, "Accept": "application/json", "Cache-Control": "no-store"}
        if publish:
            body = json.dumps(intent, separators=(",", ":"), ensure_ascii=True).encode("ascii")
            headers["Content-Type"] = "application/json"
            conn.request("POST", CANONICAL_PUBLISHER_API, body, headers)
        else:
            conn.request("GET", CANONICAL_PENDING_API, headers=headers)
        res = conn.getresponse()
        if res.status == 204:
            if res.read(1):
                raise ValueError("CANONICAL_RESPONSE_INVALID")
            return 204, {}
        if res.status not in (200, 201):
            return res.status, {}
        if (res.headers.get_content_type() != "application/json"
                or "no-store" not in {part.strip().lower() for part in res.headers.get("Cache-Control", "").split(",")}):
            raise ValueError("CANONICAL_RESPONSE_INVALID")
        raw = res.read(4097)
        if len(raw) > 4096:
            raise ValueError("CANONICAL_RESPONSE_OVERSIZED")
        return res.status, json.loads(raw.decode("utf-8", errors="strict"), object_pairs_hook=_canonical_json_object)
    finally:
        conn.close()


# A separate, disabled-by-default read-only source adapter. It is not called
# by the existing publication loop. In particular it cannot reserve a reader,
# write state, sign an issuer receipt, change credentials or dispatch work.
CANONICAL_VERIFIED_SOURCE_PREFIX = "/api/gpt02-reader-custody/canonical-publication/verified-source/"
CANONICAL_NATIVE_FIELDS = frozenset({
    "id", "version", "scope", "environment", "project_id", "principal",
    "canonical_path", "owner_id", "credential_id", "credential_binding",
    "nonce", "digest", "envelope", "issuance_audit_id", "ack_verified_at",
    "authorized_at", "expires_at", "state", "claim_id", "claimed_at",
    "verified_at",
})


def valid_canonical_verified_source(reply, intent_id, claim_id, *, observed_ms):
    """Response shape only. The source requires actual authenticated HTTPS.

    Neither a forged caller object nor this check grants reserve permission.
    The separately pinned Ed25519 worker+issuer verifier remains mandatory.
    """
    if (type(reply) is not dict or set(reply) != {
            "state", "intent", "readerE2eVerified", "signingPermitted", "dispatchPermitted"}
            or reply["state"] != "CANONICAL_VERIFIED_SOURCE_READBACK"
            or any(reply[k] is not False for k in (
                "readerE2eVerified", "signingPermitted", "dispatchPermitted"))
            or type(observed_ms) is not int):
        return False
    row = reply["intent"]
    if type(row) is not dict or set(row) != CANONICAL_NATIVE_FIELDS:
        return False
    if (row["id"] != intent_id or row["claim_id"] != claim_id
            or type(row["version"]) is not int or row["version"] != 1
            or row["scope"] != "GPT02_CANONICAL_WORKER_PUBLICATION_CST_DEV"
            or row["environment"] != "development"
            or row["project_id"] != "xssrfshdrtdfupgqwfdw"
            or row["principal"] != "openclaw-vps-main"
            or row["canonical_path"] != "/run/credentials/gpt02-reader-custody/worker-attestation.json"
            or row["state"] != "VERIFIED"):
        return False
    if any(type(row[k]) is not int or row[k] < 1 for k in ("owner_id", "issuance_audit_id")):
        return False
    for key in ("credential_id", "id", "claim_id"):
        if type(row[key]) is not str or re.fullmatch(CANONICAL_UUID_PATTERN, row[key]) is None:
            return False
    for key in ("credential_binding", "digest"):
        if type(row[key]) is not str or re.fullmatch(r"[a-f0-9]{64}", row[key]) is None:
            return False
    if type(row["nonce"]) is not str or re.fullmatch(CANONICAL_NONCE_PATTERN, row["nonce"]) is None:
        return False
    times=("ack_verified_at", "authorized_at", "claimed_at", "verified_at", "expires_at")
    if any(type(row[k]) is not int or row[k] <= 0 for k in times):
        return False
    if not (row["ack_verified_at"] <= row["authorized_at"] <= row["claimed_at"] <=
            row["verified_at"] <= observed_ms < row["expires_at"] and
            0 < row["expires_at"]-row["authorized_at"] <= 60_000):
        return False
    envelope = row["envelope"]
    if type(envelope) is not dict or set(envelope) != {"receipt", "signature"}:
        return False
    receipt = envelope["receipt"]
    if (type(receipt) is not dict or
            type(envelope["signature"]) is not str or
            re.fullmatch(r"[A-Za-z0-9_-]{86}", envelope["signature"]) is None or
            receipt.get("nonce") != row["nonce"] or
            receipt.get("credentialId") != row["credential_id"] or
            receipt.get("credentialBinding") != row["credential_binding"] or
            type(receipt.get("expiresAt")) is not int or
            receipt["expiresAt"] < row["expires_at"]):
        return False
    # Signature/digest are still independently verified by the native
    # pinned source; this is intentionally only structural input rejection.
    return True


def canonical_verified_source_http(intent_id, claim_id):
    """Use existing installed worker Bearer identity over fixed DEV HTTPS.

    No caller-controlled hostname, path, URL query, auth scope or response
    persistence. Never called by the automatic publisher loop.
    """
    if (not canonical_publication_enabled()
            or type(intent_id) is not str
            or re.fullmatch(CANONICAL_UUID_PATTERN, intent_id) is None
            or type(claim_id) is not str
            or re.fullmatch(CANONICAL_UUID_PATTERN, claim_id) is None):
        raise ValueError("CANONICAL_VERIFIED_SOURCE_DISABLED_OR_INVALID")
    path = CANONICAL_VERIFIED_SOURCE_PREFIX + intent_id + "/" + claim_id
    conn = http.client.HTTPSConnection(
        CUSTODY_HANDOFF_HOST, timeout=8, context=ssl.create_default_context())
    try:
        conn.request("GET", path, headers={
            "Authorization": "Bearer " + TOKEN,
            "Accept": "application/json", "Cache-Control": "no-store",
        })
        res = conn.getresponse()
        if res.status != 200:
            # Redirects, stale credentials and server errors cannot select
            # another URL. Do not read untrusted error bodies.
            return res.status, None
        if (res.headers.get_content_type() != "application/json" or
                "no-store" not in {
                    x.strip().lower() for x in res.headers.get(
                        "Cache-Control", "").split(",")}):
            raise ValueError("CANONICAL_VERIFIED_SOURCE_INVALID")
        raw = res.read(8193)
        if not raw or len(raw) > 8192:
            raise ValueError("CANONICAL_VERIFIED_SOURCE_INVALID")
        def deny_number(_):
            raise ValueError("CANONICAL_VERIFIED_SOURCE_INVALID")
        record = json.loads(raw.decode("utf-8", errors="strict"),
                            object_pairs_hook=_canonical_json_object,
                            parse_constant=deny_number, parse_float=deny_number)
        if not valid_canonical_verified_source(
                record, intent_id, claim_id, observed_ms=int(time.time()*1000)):
            raise ValueError("CANONICAL_VERIFIED_SOURCE_INVALID")
        return 200, record
    finally:
        conn.close()


def reserve_canonical_attempt(intent_id, nonce, *, state_dir=STATE_DIR, owner=(0, 0)):
    """Reserve exactly one send durably before touching the Publisher.

    Permanent bounded tombstones contain only public intent IDs/nonces and the
    reserved state. No token, digest, signed proof, or credential is persisted.
    An expired/rejected/uncertain attempt is never cleared automatically.
    """
    if (not isinstance(intent_id, str) or not re.fullmatch(CANONICAL_UUID_PATTERN, intent_id)
            or not isinstance(nonce, str) or not re.fullmatch(CANONICAL_NONCE_PATTERN, nonce)):
        raise ValueError("CANONICAL_ATTEMPT_INVALID")

    def regular(fd):
        meta = os.fstat(fd)
        if (not stat.S_ISREG(meta.st_mode) or (meta.st_uid, meta.st_gid) != owner
                or stat.S_IMODE(meta.st_mode) != 0o600 or meta.st_nlink != 1):
            raise ValueError("CANONICAL_ATTEMPT_STATE_UNSAFE")
        return meta

    rootfd = os.open(state_dir, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    directory = lockfd = None
    try:
        root = os.fstat(rootfd)
        if (root.st_uid, root.st_gid) != owner or root.st_mode & 0o022:
            raise ValueError("CANONICAL_ATTEMPT_STATE_UNSAFE")
        try:
            os.mkdir("gpt02-canonical-publication", 0o700, dir_fd=rootfd)
            os.fsync(rootfd)
        except FileExistsError:
            pass
        directory = os.open("gpt02-canonical-publication", os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=rootfd)
        meta = os.fstat(directory)
        if (meta.st_uid, meta.st_gid) != owner or stat.S_IMODE(meta.st_mode) != 0o700:
            raise ValueError("CANONICAL_ATTEMPT_STATE_UNSAFE")
        lockfd = os.open("attempts.lock", os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600, dir_fd=directory)
        regular(lockfd)
        fcntl.flock(lockfd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        ledger = {}
        try:
            fd = os.open("attempts.json", os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory)
        except FileNotFoundError:
            pass
        else:
            with os.fdopen(fd, "rb") as handle:
                before = regular(handle.fileno())
                raw = handle.read(16385)
                after = regular(handle.fileno())
                if (len(raw) > 16384 or len(raw) != before.st_size or before.st_size != after.st_size
                        or before.st_mtime_ns != after.st_mtime_ns or before.st_ctime_ns != after.st_ctime_ns):
                    raise ValueError("CANONICAL_ATTEMPT_STATE_UNSAFE")
                ledger = json.loads(raw.decode("utf-8", errors="strict"), object_pairs_hook=_canonical_json_object)
        if not isinstance(ledger, dict) or len(ledger) > 64:
            raise ValueError("CANONICAL_ATTEMPT_STATE_UNSAFE")
        nonces = set()
        for key, value in ledger.items():
            if (not re.fullmatch(CANONICAL_UUID_PATTERN, key)
                    or not isinstance(value, dict) or set(value) != {"nonce", "state"}
                    or not isinstance(value["nonce"], str) or not re.fullmatch(CANONICAL_NONCE_PATTERN, value["nonce"])
                    or value["state"] != "ATTEMPT_RESERVED" or value["nonce"] in nonces):
                raise ValueError("CANONICAL_ATTEMPT_STATE_UNSAFE")
            nonces.add(value["nonce"])
        if intent_id in ledger or nonce in nonces:
            return False
        if len(ledger) >= 64:
            raise ValueError("CANONICAL_ATTEMPT_LIMIT")
        ledger[intent_id] = {"nonce": nonce, "state": "ATTEMPT_RESERVED"}
        temporary = ".attempts-" + uuid.uuid4().hex + ".tmp"
        owned = False
        try:
            fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=directory)
            owned = True
            with os.fdopen(fd, "wb") as handle:
                os.fchmod(handle.fileno(), 0o600)
                handle.write(json.dumps(ledger, separators=(",", ":")).encode("ascii"))
                handle.flush()
                os.fsync(handle.fileno())
                regular(handle.fileno())
            os.replace(temporary, "attempts.json", src_dir_fd=directory, dst_dir_fd=directory)
            owned = False
            os.fsync(directory)
        finally:
            if owned:
                os.unlink(temporary, dir_fd=directory)
        return True
    finally:
        if lockfd is not None:
            os.close(lockfd)
        if directory is not None:
            os.close(directory)
        os.close(rootfd)


def valid_canonical_publication_reply(reply, intent):
    keys = {"state", "intentId", "claimId", "digest", "canonicalReadbackVerified",
            "readerE2eVerified", "dbaReceiptPublished", "signingPermitted", "dispatchPermitted"}
    return (
        isinstance(reply, dict) and set(reply) == keys
        and reply["state"] == "CANONICAL_PUBLICATION_VERIFIED"
        and reply["intentId"] == intent["intentId"] and reply["digest"] == intent["digest"]
        and isinstance(reply["claimId"], str) and re.fullmatch(CANONICAL_UUID_PATTERN, reply["claimId"]) is not None
        and reply["canonicalReadbackVerified"] is True
        and all(reply[key] is False for key in ("readerE2eVerified", "dbaReceiptPublished", "signingPermitted", "dispatchPermitted"))
    )


def canonical_publication_once(http=None):
    if not canonical_publication_enabled():
        return "DISABLED"
    http = http or canonical_publication_http
    try:
        status, intent = http()
    except Exception:
        return "BROKER_UNAVAILABLE"
    if status == 204:
        return "IDLE"
    if status != 200:
        return "BROKER_UNAVAILABLE"
    if not valid_canonical_publication_intent(intent):
        return "BROKER_CONTRACT_REJECTED"
    try:
        # This cannot be skipped by production callers. Persist first; even a
        # crash or lost POST response must not cause an automatic second send.
        if not reserve_canonical_attempt(intent["intentId"], intent["nonce"]):
            return "AWAITING_CANONICAL_VERIFICATION"
    except Exception:
        return "ATTEMPT_STATE_UNAVAILABLE"
    try:
        status, reply = http(publish=True, intent=intent)
    except Exception:
        return "PUBLISHER_REJECTED_OR_UNCERTAIN"
    if status == 201 and valid_canonical_publication_reply(reply, intent):
        return "CANONICAL_READBACK_REPORTED"
    return "PUBLISHER_REJECTED_OR_UNCERTAIN"


def canonical_publication_loop():
    last = None
    while canonical_publication_enabled():
        state = canonical_publication_once()
        if state != last:
            print("GPT02_CANONICAL_PUBLICATION=" + state, flush=True)
            last = state
        time.sleep(15)


def validate_runtime_route():
    if CLIENT_ID == "cst-owner-reviewer":
        if (RUNTIME != "openclaw" or OPENCLAW_AGENT_ID != "owner-review"
                or API_BASE != "http://core-ai-dev:3000/api"
                or OPENCLAW_URL != "http://openclaw:18789"):
            raise RuntimeError("OWNER_REVIEWER_ROUTE_MISMATCH")
        raise RuntimeError("OWNER_REVIEWER_BROWSER_CONSUMER_REQUIRED")
    elif OPENCLAW_AGENT_ID == "owner-review":
        raise RuntimeError("OWNER_REVIEWER_PRINCIPAL_MISMATCH")


def main():
    validate_runtime_route()
    if not TOKEN:
        raise RuntimeError("AI_CORE_SCOPED_AGENT_TOKEN is required")

    if custody_handoff_enabled():
        threading.Thread(target=custody_handoff_loop, name="gpt02-dev-custody-handoff", daemon=True).start()
    if canonical_publication_enabled():
        threading.Thread(target=canonical_publication_loop, name="gpt02-dev-canonical-publication", daemon=True).start()
    idle_streak = 0
    last_heartbeat = 0.0
    reviewer = CLIENT_ID == "cst-owner-reviewer"
    pending = load_pending()
    events = None
    draining = False
    while True:
        work = None
        try:
            if REGISTER_PRESENCE and time.monotonic() - last_heartbeat >= HEARTBEAT_SECONDS:
                heartbeat_presence()
                last_heartbeat = time.monotonic()
            if pending:
                mark_health("delivery_pending")
                deliver_pending(pending)
                pending = None
                mark_health("ready")
                continue
            if not reviewer and not draining:
                if events is None:
                    events = work_events()
                next(events)
                draining = True
                idle_streak = 0
            mark_health("idle")
            work = claim_work()
            if not work:
                draining = False
                if reviewer:
                    # The reviewer token intentionally has no event-stream or monitor access.
                    time.sleep(RECONNECT_BASE_SECONDS)
                continue
            idle_streak = 0
            print("claimed work client=" + CLIENT_ID + " command=" + str(work.get("commandId")), flush=True)
            mark_health("executing")
            try:
                message, details = execute(work)
                ok = True
            except Exception as exc:
                ok = False
                message = "External agent execution failed: " + str(exc)[:3000]
                details = {
                    "runtime": RUNTIME,
                    "errorType": exc.__class__.__name__,
                    "errorMessage": str(exc)[:3000],
                }
                if isinstance(exc, ExternalAgentExecutionError):
                    details.update(exc.details)
            pending = {"clientId": CLIENT_ID, "runtime": RUNTIME, "work": work,
                       "ok": ok, "message": message, "details": details}
            # Do not claim more work or report success until this exact result is accepted.
            # A crash during execution itself still requires server-side lease fencing.
            try:
                save_state("pending-result.json", pending)
            except Exception:
                mark_health("outbox_write_failed")
                raise SystemExit("Result outbox unavailable; stopping without a new claim")
        except WorkStreamEnded:
            if events is not None:
                events.close()
                events = None
            draining = False
            mark_health("idle")
            idle_streak = min(idle_streak + 1, 8)
            time.sleep(min(60, RECONNECT_BASE_SECONDS * (2 ** min(idle_streak - 1, 4))) * random.uniform(0.85, 1.15))
        except Exception as exc:
            if events is not None:
                events.close()
                events = None
            draining = False
            print(
                "external-agent worker error client="
                + CLIENT_ID
                + " error="
                + exc.__class__.__name__
                + ": "
                + str(exc)[:1000],
                flush=True,
            )
            mark_health("delivery_pending" if pending else "claim_error")
            idle_streak = min(idle_streak + 1, 8)
            time.sleep(min(60, RECONNECT_BASE_SECONDS * (2 ** min(idle_streak - 1, 4))) * random.uniform(0.85, 1.15))


if __name__ == "__main__":
    if "--healthcheck" in sys.argv:
        sys.exit(healthcheck())
    main()
