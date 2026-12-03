#!/usr/bin/env python3
"""CST-DEV GPT02-1782 public custody and CLOSED Nginx readiness, READ ONLY.

A replacement for the expired v9 *diagnostic*, not an Owner authorization or
one-shot operator. Never authenticates a reader, opens Nginx, arms a timer,
changes a lease, reads sealed credentials, or issues an attestation/receipt.
A valid public proof is NOT current worker-token or Owner-session validation.
"""
from __future__ import annotations

import base64
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import sys
from datetime import datetime, timezone
import time

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat, load_der_public_key

PROJECT = "xssrfshdrtdfupgqwfdw"
PRINCIPAL = "openclaw-vps-main"
ROLE = "gpt02_owner_ledger_reader_1782_dev"
SCOPE = "GPT02_READER_CREDENTIAL_CUSTODY_CST_DEV"
READER_PATH = "/run/credentials/gpt02-owner-ledger-reader/reader.json"
BOOT_SHA = "e448d371230bfebb6c8b713f7d09ab0e83c1682ff18806068666951742ddd76b"
# The reviewed boot source owns the full-file canonical Nginx integrity rule. This read-only
# diagnostic invokes only that PINNED boot source's pure canonical_closed check.
# No duplicated or separately relaxed upstream allowlist is maintained here.
GATE = b"""return 503 '{"error":"GPT02_LEDGER_READER_NOT_PROVISIONED"}';"""
LOCATION = b"location ^~ /api/gpt02-owner-ledger/ {"
PROXY = b"proxy_pass http://127.0.0.1:18082;"
COMMENT = b"# GPT02-1782 bounded Owner GET test: automatic rollback armed"
MIN_REMAINING_MS = 4 * 60_000
MAX_WINDOW_MS = 24 * 60 * 60_000
MAX_WORKER_WINDOW_MS = 60 * 60_000
MAX_SAFE_INTEGER = (1 << 53) - 1
UUID = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$")
SHA = re.compile(r"^[0-9a-f]{64}$")
SIG = re.compile(r"^[A-Za-z0-9_-]{86}$")
NONCE = re.compile(r"^[A-Za-z0-9_-]{43}$")
BASE64 = re.compile(r"^[A-Za-z0-9+/]+={0,2}$")

WORKER_TARGET = {
    "audience": "CST-DEV/GPT02/READER-CUSTODY/WORKER-ATTESTATION/v2",
    "project": PROJECT, "scope": SCOPE, "principal": PRINCIPAL,
    "service": "openclaw-vps-dev-consumer",
}
DBA_TARGET = {
    "audience": "CST-DEV/GPT02/READER-CUSTODY/DBA-RECEIPT/v2",
    "project": PROJECT, "scope": SCOPE, "principal": PRINCIPAL,
    "readerRole": ROLE, "runtimeCredentialPath": READER_PATH,
    "issuer": "CST_DEV_READER_CREDENTIAL_CUSTODIAN",
}
WORKER_FIELDS = (*WORKER_TARGET, "credentialId", "credentialBinding", "issuer", "nonce", "notBefore", "expiresAt")
DBA_FIELDS = (*DBA_TARGET, "credentialId", "credentialBinding", "workerAttestationSha256",
              "receiptId", "notBefore", "expiresAt")
HANDOFF_ACK_FLAG = "GPT02_DEV_CUSTODY_DBA_REQUIRE_HANDOFF_ACK"
PIN_NAMES = (
    "GPT02_DEV_CUSTODY_ATTESTOR_PUBLIC_KEY_SPKI_B64",
    "GPT02_DEV_CUSTODY_ATTESTOR_PUBLIC_KEY_SPKI_SHA256",
    "GPT02_DEV_CUSTODY_ISSUER_PUBLIC_KEY_SPKI_B64",
    "GPT02_DEV_CUSTODY_ISSUER_PUBLIC_KEY_SPKI_SHA256",
)
ALLOWED_ENV_NAMES = frozenset((*PIN_NAMES, "APP_ENV", "NODE_ENV", "SUPABASE_URL_DEV",
                                "GPT02_DEV_CUSTODY_DBA_PREPARATION_ENABLED", HANDOFF_ACK_FLAG))

# All paths are fixed. No CLI override can introduce a credential source.
VHOST = Path("/etc/nginx/sites-enabled/dev-ai-task.cstlogistic.co.id")
BOOT = Path("/usr/local/sbin/gpt02-1782-failclosed-boot-precheck.py")
BACKUP = Path("/etc/nginx/dev-ai-task.gpt02-1782-window-backup.conf")
CONFIG = Path("/etc/gpt02-dev/reader-custodian.env")
WORKER = Path("/run/credentials/gpt02-reader-custody/worker-attestation.json")
DBA = Path("/run/credentials/gpt02-reader-custody/issuer-receipt.json")
PUBLISHER = Path("/var/lib/gpt02-worker-proof-public-dev/worker-attestation.json")
MAILBOX = Path("/var/lib/gpt02-custody-handoff-dev/mailbox-v1.json")


# Additive diagnostics only. Legacy booleans remain the safety decisions;
# NOT_EVALUATED is not a negative result or permission to skip a prerequisite.
PUBLIC_CHECK_NAMES = (
    "public_pins_valid", "worker_signature_valid", "worker_current_4min",
    "issuer_signature_valid", "issuer_current_4min", "issuer_worker_binding_valid",
    "dba_preparation_off", "publisher_lineage_verified", "public_custody_current",
)
CLOSED_CHECK_NAMES = (
    "closed_vhost_sha", "exactly_one_closed_gate", "boot_guard_sha",
    "rollback_backup_absent",
)
LIVE_CHECK_NAMES = (
    "reader_login_verified", "worker_token_authenticated",
    "owner_fresh_one_use_authorization_verified", "live_negative_http404_verified",
    "live_e2e_ready",
)


def _check_state(passed: bool) -> str:
    return "PASSED" if passed else "FAILED"


class PublicProofRejected(Exception):
    pass


def _unique(pairs):
    result = {}
    for name, value in pairs:
        if name in result:
            raise PublicProofRejected()
        result[name] = value
    return result


def _no_constant(_value):
    raise PublicProofRejected()


def _json_bytes(data: bytes) -> dict:
    doc = json.loads(data.decode("utf-8", "strict"), object_pairs_hook=_unique,
                     parse_constant=_no_constant)
    if type(doc) is not dict:
        raise PublicProofRejected()
    return doc


def _parse_pins(data: bytes) -> tuple[dict, bool]:
    values = {}
    for line in data.decode("utf-8", "strict").splitlines():
        if not line or line.startswith("#"):
            continue
        if "=" not in line or line != line.strip():
            raise PublicProofRejected()
        name, value = line.split("=", 1)
        if name in values or name not in ALLOWED_ENV_NAMES or value != value.strip():
            raise PublicProofRejected()
        values[name] = value
    if (values.get("APP_ENV") != "development" or
        values.get("NODE_ENV") != "development" or
        values.get("SUPABASE_URL_DEV") != f"https://{PROJECT}.supabase.co" or
        any(k not in values for k in PIN_NAMES) or
        values.get("GPT02_DEV_CUSTODY_DBA_PREPARATION_ENABLED") not in ("true", "false") or
        values.get(HANDOFF_ACK_FLAG, "false") not in ("true", "false")):
        raise PublicProofRejected()
    return values, values["GPT02_DEV_CUSTODY_DBA_PREPARATION_ENABLED"] == "false"


def _trust(values: dict, authority: str) -> Ed25519PublicKey:
    prefix = f"GPT02_DEV_CUSTODY_{authority}_PUBLIC_KEY_SPKI_"
    encoded, digest = values[prefix + "B64"], values[prefix + "SHA256"]
    if (len(encoded) != 60 or not BASE64.fullmatch(encoded) or
        not SHA.fullmatch(digest)):
        raise PublicProofRejected()
    der = base64.b64decode(encoded, validate=True)
    if base64.b64encode(der).decode() != encoded:
        raise PublicProofRejected()
    if hashlib.sha256(der).hexdigest() != digest:
        raise PublicProofRejected()
    key = load_der_public_key(der)
    if not isinstance(key, Ed25519PublicKey) or key.public_bytes(Encoding.DER, PublicFormat.SubjectPublicKeyInfo) != der:
        raise PublicProofRejected()
    return key


def _window(receipt: dict, now_ms: int) -> bool:
    start, end = receipt["notBefore"], receipt["expiresAt"]
    return (
        type(start) is int and type(end) is int and
        0 <= start < end <= MAX_SAFE_INTEGER and end - start <= MAX_WINDOW_MS and
        start <= now_ms and end - now_ms >= MIN_REMAINING_MS
    )


def _canonical(receipt: dict, fields: tuple[str, ...], target: dict) -> bytes:
    if type(receipt) is not dict or set(receipt) != set(fields):
        raise PublicProofRejected()
    if any(receipt[name] != expected for name, expected in target.items()):
        raise PublicProofRejected()
    # Matches the fixed JSON.stringify field order used by the TS verifier.
    return json.dumps({name: receipt[name] for name in fields}, separators=(",", ":"),
                      ensure_ascii=False, allow_nan=False).encode("utf-8")


def _signed(envelope_bytes: bytes, target: dict, fields: tuple[str, ...],
            key: Ed25519PublicKey, now_ms: int) -> tuple[dict, str, bool]:
    obj = _json_bytes(envelope_bytes)
    if set(obj) != {"receipt", "signature"} or type(obj["signature"]) is not str:
        raise PublicProofRejected()
    receipt = obj["receipt"]
    canonical = _canonical(receipt, fields, target)
    signature = obj["signature"]
    if not SIG.fullmatch(signature):
        raise PublicProofRejected()
    binary = base64.urlsafe_b64decode(signature + "==")
    if len(binary) != 64 or base64.urlsafe_b64encode(binary).decode().rstrip("=") != signature:
        raise PublicProofRejected()
    key.verify(binary, canonical)
    return receipt, hashlib.sha256(canonical).hexdigest(), _window(receipt, now_ms)


def _worker_nonce_valid(value: object) -> bool:
    if type(value) is not str or not NONCE.fullmatch(value):
        return False
    try:
        decoded = base64.urlsafe_b64decode(value + "=")
        return len(decoded) == 32 and base64.urlsafe_b64encode(decoded).decode().rstrip("=") == value
    except (ValueError, TypeError):
        return False


def verify_publisher_lineage(worker: bytes, publisher: bytes | None, mailbox: bytes | None,
                             attestor: Ed25519PublicKey, now_ms: int) -> bool:
    """Additive public evidence check; not a worker token, Owner session or grant."""
    try:
        if publisher is None or mailbox is None:
            return False
        canonical, digest, current = _signed(worker, WORKER_TARGET, WORKER_FIELDS, attestor, now_ms)
        published, published_digest, fresh = _signed(publisher, WORKER_TARGET, WORKER_FIELDS, attestor, now_ms)
        state = _json_bytes(mailbox)
        if (set(state) != {"version", "reservation", "pending", "verifiedAt", "readbackLost"} or
                type(state["version"]) is not int or state["version"] != 1 or
                state["reservation"] is not None or state["readbackLost"] is not False):
            return False
        item = state["pending"]
        if (type(item) is not dict or set(item) != {"ownerId", "envelope", "digest"} or
                type(item["ownerId"]) is not int or not 0 < item["ownerId"] <= MAX_SAFE_INTEGER):
            return False
        ack = state["verifiedAt"]
        return bool(
            current and fresh and _worker_nonce_valid(canonical["nonce"]) and
            canonical["expiresAt"] - canonical["notBefore"] <= MAX_WORKER_WINDOW_MS and
            canonical == published and digest == published_digest == item["digest"] and
            item["envelope"] == _json_bytes(worker) == _json_bytes(publisher) and
            type(ack) is int and canonical["notBefore"] <= ack < canonical["expiresAt"] and
            0 <= now_ms - ack <= 60_000
        )
    except Exception:
        return False


def verify_public_custody(config: bytes, worker: bytes, dba: bytes, now_ms: int,
                          *, publisher: bytes | None = None, mailbox: bytes | None = None) -> dict:
    """Pure public-signature checks; never assert live worker/login/Owner authority."""
    result = {
        "public_pins_valid": False,
        "worker_signature_valid": False,
        "worker_current_4min": False,
        "issuer_signature_valid": False,
        "issuer_current_4min": False,
        "issuer_worker_binding_valid": False,
        "dba_preparation_off": False,
        "public_custody_current": False,
    }
    states = {name: "NOT_EVALUATED" for name in ("configuration", *PUBLIC_CHECK_NAMES)}
    result["check_states"] = states
    current_check = "configuration"
    try:
        values, result["dba_preparation_off"] = _parse_pins(config)
        states["configuration"] = "PASSED"
        states["dba_preparation_off"] = _check_state(result["dba_preparation_off"])
        handoff_required = values.get(HANDOFF_ACK_FLAG, "false") == "true"
        if handoff_required:
            result["publisher_lineage_verified"] = False
        current_check = "public_pins_valid"
        attestor = _trust(values, "ATTESTOR")
        issuer = _trust(values, "ISSUER")
        if attestor.public_bytes(Encoding.DER, PublicFormat.SubjectPublicKeyInfo) == issuer.public_bytes(
                Encoding.DER, PublicFormat.SubjectPublicKeyInfo):
            raise PublicProofRejected()
        result["public_pins_valid"] = True
        states["public_pins_valid"] = "PASSED"
        current_check = "worker_signature_valid"
        w, digest, wc = _signed(worker, WORKER_TARGET, WORKER_FIELDS, attestor, now_ms)
        if not UUID.fullmatch(w["credentialId"]) or not SHA.fullmatch(w["credentialBinding"]) or w["issuer"] != "CST_DEV_AGENT_CREDENTIAL_ADMIN":
            raise PublicProofRejected()
        if not _worker_nonce_valid(w["nonce"]):
            raise PublicProofRejected()
        if (type(w["notBefore"]) is not int or type(w["expiresAt"]) is not int
                or not 0 < w["expiresAt"] - w["notBefore"] <= MAX_WORKER_WINDOW_MS):
            raise PublicProofRejected()
        result["worker_signature_valid"] = True
        states["worker_signature_valid"] = "PASSED"
        result["worker_current_4min"] = wc
        states["worker_current_4min"] = _check_state(wc)
        current_check = "issuer_signature_valid"
        d, _, dc = _signed(dba, DBA_TARGET, DBA_FIELDS, issuer, now_ms)
        if not UUID.fullmatch(d["receiptId"]):
            raise PublicProofRejected()
        result["issuer_signature_valid"] = True
        states["issuer_signature_valid"] = "PASSED"
        result["issuer_current_4min"] = dc
        states["issuer_current_4min"] = _check_state(dc)
        if handoff_required:
            current_check = "publisher_lineage_verified"
            result["publisher_lineage_verified"] = verify_publisher_lineage(worker, publisher, mailbox, attestor, now_ms)
            states["publisher_lineage_verified"] = _check_state(result["publisher_lineage_verified"])
        current_check = "issuer_worker_binding_valid"
        result["issuer_worker_binding_valid"] = (
            d["credentialId"] == w["credentialId"] and
            d["credentialBinding"] == w["credentialBinding"] and
            d["workerAttestationSha256"] == digest and
            type(d["notBefore"]) is int and type(d["expiresAt"]) is int and
            d["notBefore"] >= w["notBefore"] and d["expiresAt"] <= w["expiresAt"]
        )
        states["issuer_worker_binding_valid"] = _check_state(result["issuer_worker_binding_valid"])
    except (PublicProofRejected, ValueError, KeyError, TypeError, UnicodeError, OverflowError, Exception):
        # The attempted guard failed. Later checks remain NOT_EVALUATED rather
        # than being misreported as independent signature/login failures.
        # No source exception, path, signature, credential identifier or value is logged.
        states[current_check] = "FAILED"
    result["public_custody_current"] = all((
        result["public_pins_valid"], result["worker_signature_valid"],
        result["worker_current_4min"], result["issuer_signature_valid"],
        result["issuer_current_4min"], result["issuer_worker_binding_valid"],
        result.get("publisher_lineage_verified", True),
    ))
    # This aggregate was evaluated even when a prerequisite was not reached.
    states["public_custody_current"] = _check_state(result["public_custody_current"])
    return result


def _pinned_canonical_closed(vhost: bytes, boot: bytes) -> bool:
    """Reuse approved root boot precheck's *pure* closed-site verifier.

    The exact installed root script was read using _root_file, verified by SHA,
    and compiled in memory with __name__ != "__main__". Its service prestart
    entry point never runs, nor any file, network or database mutation.
    """
    if hashlib.sha256(boot).hexdigest() != BOOT_SHA:
        return False
    try:
        context = {"__name__": "gpt02_cst_dev_public_readonly_boot_source",
                   "__builtins__": __builtins__}
        exec(compile(boot, "<sha256-pinned-gpt02-closeout-boot-source>", "exec"), context)
        canonical = context.get("canonical_closed")
        return callable(canonical) and canonical(vhost) is True
    except Exception:
        return False


def verify_closed_files(vhost: bytes, boot: bytes, backup_absent: bool) -> dict:
    return {
        "closed_vhost_sha": _pinned_canonical_closed(vhost, boot),
        "exactly_one_closed_gate": vhost.count(GATE) == 1 and vhost.count(LOCATION) == 1 and
                                   vhost.count(PROXY) >= 1 and vhost.count(COMMENT) == 0,
        "boot_guard_sha": hashlib.sha256(boot).hexdigest() == BOOT_SHA,
        "rollback_backup_absent": backup_absent,
    }


def _root_file(path: Path, maximum: int, require_mode: int | None = None) -> bytes:
    """Walk the fixed absolute path with no-follow descriptors; compare before/after."""
    if not path.is_absolute() or ".." in path.parts:
        raise PublicProofRejected()
    ancestor = os.open("/", os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
    fd = None
    try:
        for part in path.parts[1:-1]:
            nxt = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC, dir_fd=ancestor)
            meta = os.fstat(nxt)
            if not stat.S_ISDIR(meta.st_mode) or meta.st_uid != 0 or meta.st_gid != 0 or meta.st_mode & 0o022:
                os.close(nxt)
                raise PublicProofRejected()
            os.close(ancestor)
            ancestor = nxt
        fd = os.open(path.name, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK, dir_fd=ancestor)
        first = os.fstat(fd)
        if (not stat.S_ISREG(first.st_mode) or first.st_uid != 0 or first.st_gid != 0 or
            first.st_nlink != 1 or not 0 < first.st_size <= maximum or
            (stat.S_IMODE(first.st_mode) != require_mode if require_mode is not None else bool(first.st_mode & 0o022))):
            raise PublicProofRejected()
        chunks = []
        total = 0
        while total <= maximum:
            data = os.read(fd, maximum + 1 - total)
            if not data:
                break
            chunks.append(data)
            total += len(data)
            if total > maximum:
                raise PublicProofRejected()
        last = os.fstat(fd)
        fields = ("st_dev", "st_ino", "st_mode", "st_uid", "st_gid", "st_nlink", "st_size", "st_mtime_ns", "st_ctime_ns")
        if total != first.st_size or any(getattr(last, name) != getattr(first, name) for name in fields):
            raise PublicProofRejected()
        return b"".join(chunks)
    finally:
        if fd is not None:
            os.close(fd)
        os.close(ancestor)


def inspect(now_ms: int | None = None) -> dict:
    states = {name: "NOT_EVALUATED" for name in (
        "execution_context", "clock", "closed_inputs_read", "configuration",
        "publisher_inputs_read", "custody_inputs_read",
        *CLOSED_CHECK_NAMES, *PUBLIC_CHECK_NAMES, *LIVE_CHECK_NAMES,
    )}
    result = {
        "scope": "GPT02-1782-CST-DEV",
        "reader_login_verified": False,
        "worker_token_authenticated": False,
        "owner_fresh_one_use_authorization_verified": False,
        "live_negative_http404_verified": False,
        "live_e2e_ready": False,
        "action": "RETAIN_NGINX_503",
        "check_states": states,
    }
    if os.geteuid() != 0 or os.getegid() != 0 or sys.argv[1:]:
        states["execution_context"] = "FAILED"
        result["readiness"] = "BLOCKED"
        return result
    states["execution_context"] = "PASSED"
    now_ms = int(time.time() * 1000) if now_ms is None else now_ms
    if type(now_ms) is not int or not 0 <= now_ms <= MAX_SAFE_INTEGER:
        states["clock"] = "FAILED"
        result["readiness"] = "BLOCKED"
        return result
    states["clock"] = "PASSED"
    current_check = "generation_coordination"
    try:
        context = current_generation()
        if context is not None:
            return inspect_generation(context.generation_id, context.context_sha256, phase="opening")
        current_check = "closed_inputs_read"
        closed = verify_closed_files(_root_file(VHOST, 200_000), _root_file(BOOT, 24576, 0o700),
                                     not os.path.lexists(BACKUP))
        states["closed_inputs_read"] = "PASSED"
        states.update({name: _check_state(passed) for name, passed in closed.items()})
        result.update(closed)
        current_check = "configuration"
        config = _root_file(CONFIG, 8192, 0o600)
        values, _ = _parse_pins(config)
        states["configuration"] = "PASSED"
        publisher = mailbox = None
        if values.get(HANDOFF_ACK_FLAG, "false") == "true":
            try:
                publisher = _root_file(PUBLISHER, 8192, 0o600)
                mailbox = _root_file(MAILBOX, 16384, 0o600)
                states["publisher_inputs_read"] = "PASSED"
            except Exception:
                states["publisher_inputs_read"] = "FAILED"
                pass  # A missing or unsafe input cannot establish lineage.
        current_check = "custody_inputs_read"
        worker = _root_file(WORKER, 8192, 0o600)
        dba = _root_file(DBA, 8192, 0o600)
        states["custody_inputs_read"] = "PASSED"
        current_check = None
        evidence = verify_public_custody(config, worker, dba, now_ms,
                                         publisher=publisher, mailbox=mailbox)
        states.update(evidence["check_states"])
        result.update(evidence)
        result["check_states"] = states
        result["readiness"] = "PUBLIC_EVIDENCE_CURRENT_ONLY" if (
            all(closed.values()) and evidence["public_custody_current"] and
            evidence["dba_preparation_off"]) else "BLOCKED"
    except Exception:
        if current_check is not None:
            states[current_check] = "FAILED"
        result["readiness"] = "BLOCKED"
    return result



# Public generation reports never replace installed Owner/worker authentication.
CUSTODIAN_UNIT = "gpt02-reader-custodian.service"
CUSTODIAN_FRAGMENT = "/etc/systemd/system/" + CUSTODIAN_UNIT
CUSTODIAN_DROPIN = CUSTODIAN_FRAGMENT + ".d/10-readonly-reader-namespace-bind.conf"
AUDIT_ROOT = Path("/var/lib/gpt02-reader-custodian-audit")
NATIVE_ROLE_OID = "512501"
ISO_MS = re.compile(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$")


def _integer(value):
    return type(value) is int and 0 <= value <= MAX_SAFE_INTEGER


def _iso_ms(value):
    if type(value) is not str or not ISO_MS.fullmatch(value):
        raise PublicProofRejected()
    parsed = datetime.strptime(value, "%Y-%m-%dT%H:%M:%S.%fZ").replace(tzinfo=timezone.utc)
    return int(parsed.timestamp()) * 1000 + parsed.microsecond // 1000









NATIVE_OBSERVATION = Path("/usr/local/sbin/gpt02_1782_native_custodian_observation_readonly.py")
NATIVE_OBSERVATION_SHA256 = "8b3bba88070d98d887020c16660173d0f8d091278d8f56ec6ae65d5c024e95ba"


def load_native_observation():
    data = _root_file(NATIVE_OBSERVATION, 16384, 0o700)
    if hashlib.sha256(data).hexdigest() != NATIVE_OBSERVATION_SHA256:
        raise PublicProofRejected()
    scope = {"__name__": "gpt02_native_observation_verified", "__file__": str(NATIVE_OBSERVATION)}
    exec(compile(data, str(NATIVE_OBSERVATION), "exec"), scope)
    return scope


def reconcile_custodian_invocation(native_iid, started_at_ms, completed_at_ms, prior_iid):
    return load_native_observation()["reconcile_custodian_invocation"](
        native_iid, started_at_ms, completed_at_ms, prior_iid)


def verify_lease_anchor(anchor, context, now_ms, monotonic_ns, boot_id):
    fields = {"schema", "scope", "generationId", "contextSha256", "createdAtMs",
              "deadlineAtMs", "monotonicNs", "bootId", "operatorObservations"}
    if (type(anchor) is not dict or set(anchor) != fields or
            anchor["schema"] != "gpt02-reader-attempt-lease-anchor/v1" or
            anchor["scope"] != "GPT02-1782-CST-DEV" or
            anchor["generationId"] != context.generation_id or
            anchor["contextSha256"] != context.context_sha256 or
            not all(_integer(anchor[key]) for key in ("createdAtMs", "deadlineAtMs", "monotonicNs")) or
            type(monotonic_ns) is not int or not _integer(now_ms) or
            anchor["bootId"] != boot_id or not UUID.fullmatch(boot_id) or
            anchor["deadlineAtMs"] != anchor["createdAtMs"] + 90000 or
            now_ms < anchor["createdAtMs"] or monotonic_ns < anchor["monotonicNs"] or
            anchor["deadlineAtMs"] - now_ms < 35000 or
            abs((now_ms - anchor["createdAtMs"]) - (monotonic_ns - anchor["monotonicNs"]) / 1_000_000) > 3000):
        raise PublicProofRejected()
    observed = anchor["operatorObservations"]
    if (type(observed) is not dict or set(observed) != {"nativeLoginAtMs", "ownerCheckAtMs", "classification"} or
            observed["classification"] != "OPERATOR_OBSERVATIONS_ONLY" or
            not all(_integer(observed[key]) and -3000 <= anchor["createdAtMs"] - observed[key] <= 60000
                    for key in ("nativeLoginAtMs", "ownerCheckAtMs"))):
        raise PublicProofRejected()
    return True


def verify_native_lease_audit(audit, receipt, worker_digest, config_values, anchor, result, now_ms):
    fields = {"event", "nativeInvocationId", "leaseObservation", "envelope", "workerAttestationSha256",
              "attestorPublicKeySha256", "issuerPublicKeySha256", "project", "readerRole",
              "tlsVerified", "readOnlyVerified", "columnSelectVerified", "readerE2eVerified",
              "credentialGenerationChecked", "authorizationGranted", "dispatchPermitted"}
    if (type(audit) is not dict or set(audit) != fields or
            audit["event"] != "gpt02_reader_custody_dba_receipt_prepared" or
            audit["project"] != PROJECT or audit["readerRole"] != ROLE or
            audit["nativeInvocationId"] != result["nativeInvocationId"] or
            audit["envelope"] != receipt or audit["workerAttestationSha256"] != worker_digest or
            audit["attestorPublicKeySha256"] != config_values[PIN_NAMES[1]] or
            audit["issuerPublicKeySha256"] != config_values[PIN_NAMES[3]] or
            any(audit[key] is not True for key in ("tlsVerified", "readOnlyVerified", "columnSelectVerified")) or
            any(audit[key] is not False for key in ("readerE2eVerified", "credentialGenerationChecked",
                                                   "authorizationGranted", "dispatchPermitted"))):
        raise PublicProofRejected()
    lease = audit["leaseObservation"]
    expected = {"schemaVersion": 1, "roleOid": NATIVE_ROLE_OID, "role": ROLE,
                "canLogin": True, "connectionLimit": 1, "transactionTimeoutMs": 15000,
                "idleSessionTimeoutMs": 5000}
    if (type(lease) is not dict or set(lease) != {*expected, "observedAt", "validUntil"} or
            any(type(lease[key]) is not type(value) or lease[key] != value for key, value in expected.items())):
        raise PublicProofRejected()
    observed, expiry = _iso_ms(lease["observedAt"]), _iso_ms(lease["validUntil"])
    if (not result["startedAtMs"] - 3000 <= observed <= result["completedAtMs"] + 3000 or
            observed > now_ms + 3000 or observed < anchor["createdAtMs"] - 3000 or
            not now_ms + 35000 <= expiry <= anchor["deadlineAtMs"]):
        raise PublicProofRejected()
    return True


def _generation_boot():
    data = _root_file(BOOT, 24576, 0o700)
    if hashlib.sha256(data).hexdigest() != BOOT_SHA:
        raise PublicProofRejected()
    scope = {"__name__": "gpt02_readonly_generation_boot", "__file__": str(BOOT)}
    exec(compile(data, str(BOOT), "exec"), scope)
    return scope


def current_generation():
    boot = _generation_boot()
    return boot["load_attempt_context"]().resolve_active(purpose="inspect")


def inspect_generation(gid, context_sha, *, phase="opening"):
    """Read-only phase checks. A true result is not execution/Owner authority."""
    report = {"scope": "GPT02-1782-CST-DEV", "phase": phase,
              "generationId": gid, "contextSha256": context_sha,
              "generation_phase_ready": False, "readerE2eVerified": False,
              "jobCheckpointChanged": False, "owner_fresh_one_use_authorization_verified": False,
              "live_e2e_ready": False, "action": "RETAIN_NGINX_503"}
    stage = "GENERATION_CONTEXT"
    try:
        if phase not in ("reservation", "opening") or os.geteuid() != 0 or os.getegid() != 0:
            raise PublicProofRejected()
        boot = _generation_boot()
        module = boot["load_attempt_context"]()
        context = module.resolve_active(purpose="open")
        if (context is None or context.generation_id != gid or context.context_sha256 != context_sha):
            raise PublicProofRejected()
        boot["verify_context_sources"](context)
        stage = "GENERATION_SOURCES"
        if context.document["sourceHashes"]["nativeObservation"] != NATIVE_OBSERVATION_SHA256:
            raise PublicProofRejected()
        sources = {
            "primary": "/usr/local/sbin/gpt02_owner_ledger_nginx_restore_guard.py",
            "readiness": "/usr/local/sbin/gpt02_owner_ledger_fresh_readiness_readonly.py",
            "fallback": "/usr/local/sbin/gpt02_1782_close_only_fallback.py",
            "negative": "/usr/local/sbin/gpt02_1782_negative_window_v10_readonly.py",
            "budget": "/usr/local/sbin/gpt02_1782_primary_timer_budget_readonly.py",
        }
        for key, name in sources.items():
            if hashlib.sha256(_root_file(Path(name), 65536, 0o700)).hexdigest() != context.document["sourceHashes"][key]:
                raise PublicProofRejected()
        for key, name in (("custodianUnit", CUSTODIAN_FRAGMENT), ("custodianDropIn", CUSTODIAN_DROPIN)):
            if hashlib.sha256(_root_file(Path(name), 8192, 0o644)).hexdigest() != context.document["sourceHashes"][key]:
                raise PublicProofRejected()
        stage = "GENERATION_CLOSED_SNAPSHOT"
        current = _root_file(VHOST, 200000, 0o600)
        if current != context.snapshot_bytes or not boot["canonical_closed"](current):
            raise PublicProofRejected()
        if hashlib.sha256(_root_file(BACKUP, 200000, 0o600)).hexdigest() != context.document["predecessorHashes"]["legacySnapshot"]:
            raise PublicProofRejected()
        stage = "GENERATION_WORKER_LINEAGE"
        now = int(time.time() * 1000)
        config = _root_file(CONFIG, 8192, 0o600)
        values, preparation_off = _parse_pins(config)
        attestor, issuer = _trust(values, "ATTESTOR"), _trust(values, "ISSUER")
        if (not preparation_off or values.get(HANDOFF_ACK_FLAG) != "true" or
                attestor.public_bytes(Encoding.DER, PublicFormat.SubjectPublicKeyInfo) ==
                issuer.public_bytes(Encoding.DER, PublicFormat.SubjectPublicKeyInfo)):
            raise PublicProofRejected()
        worker = _root_file(WORKER, 8192, 0o600)
        w, worker_digest, worker_current = _signed(worker, WORKER_TARGET, WORKER_FIELDS, attestor, now)
        if (not worker_current or w["issuer"] != "CST_DEV_AGENT_CREDENTIAL_ADMIN" or
                not _worker_nonce_valid(w["nonce"]) or
                worker_digest != context.document["workerAttestationSha256"] or
                any(w[field] != context.document[target] for field, target in (
                    ("credentialId", "credentialId"), ("credentialBinding", "credentialBinding"),
                    ("nonce", "canonicalNonce"), ("notBefore", "workerNotBeforeMs"),
                    ("expiresAt", "workerExpiresAtMs")))):
            raise PublicProofRejected()
        publisher = _root_file(PUBLISHER, 8192, 0o600)
        mailbox = _root_file(MAILBOX, 16384, 0o600)
        if not verify_publisher_lineage(worker, publisher, mailbox, attestor, now):
            raise PublicProofRejected()
        if phase == "opening":
            stage = "GENERATION_NATIVE_CUSTODY"
            folder = module.generation_path(gid)
            result = module.json_object(module.read_root_file(folder / "custodian-result.json").data)
            fields = {"schema", "scope", "generationId", "contextSha256", "state", "startedAtMs",
                      "completedAtMs", "priorInvocationId", "nativeInvocationId", "wrapperExitCode",
                      "receiptId", "receiptSha256", "auditSha256", "preparationRestored", "unitTerminal",
                      "journalEvidence", "readerE2eVerified"}
            if (set(result) != fields or result["schema"] != "gpt02-reader-attempt-custodian-result/v1" or
                    result["scope"] != report["scope"] or result["generationId"] != gid or
                    result["contextSha256"] != context_sha or result["state"] != "CUSTODY_VERIFIED" or
                    type(result["wrapperExitCode"]) is not int or result["wrapperExitCode"] != 0 or
                    result["preparationRestored"] is not True or result["readerE2eVerified"] is not False or
                    not all(_integer(result[key]) for key in ("startedAtMs", "completedAtMs")) or
                    not result["startedAtMs"] <= result["completedAtMs"] <= now):
                raise PublicProofRejected()
            module.generation_id(result["receiptId"])
            dba = _root_file(DBA, 8192, 0o600)
            receipt = _json_bytes(dba)
            if (hashlib.sha256(dba).hexdigest() != result["receiptSha256"] or
                    receipt["receipt"]["receiptId"] != result["receiptId"] or
                    receipt["receipt"]["notBefore"] < result["startedAtMs"]):
                raise PublicProofRejected()
            evidence = verify_public_custody(config, worker, dba, now, publisher=publisher, mailbox=mailbox)
            if not evidence["public_custody_current"] or not evidence["dba_preparation_off"]:
                raise PublicProofRejected()
            audit_data = _root_file(AUDIT_ROOT / (result["receiptId"] + ".json"), 16384, 0o600)
            if hashlib.sha256(audit_data).hexdigest() != result["auditSha256"]:
                raise PublicProofRejected()
            stage = "GENERATION_LEASE_BOUNDS"
            anchor = module.json_object(module.read_root_file(folder / "lease-anchor.json").data)
            with open("/proc/sys/kernel/random/boot_id", "r", encoding="ascii") as source:
                boot_id = source.read(64).strip()
            verify_lease_anchor(anchor, context, now, time.monotonic_ns(), boot_id)
            if result["startedAtMs"] < anchor["createdAtMs"]:
                raise PublicProofRejected()
            verify_native_lease_audit(_json_bytes(audit_data), receipt, worker_digest, values, anchor, result, now)
            stage = "GENERATION_NATIVE_JOURNAL"
            native = reconcile_custodian_invocation(result["nativeInvocationId"], result["startedAtMs"],
                                                    result["completedAtMs"], result["priorInvocationId"])
            if result["unitTerminal"] != native["unitTerminal"]:
                raise PublicProofRejected()
            historic = result["journalEvidence"]
            fresh = native["journalEvidence"]
            if (type(historic) is not dict or set(historic) != set(fresh) or
                    any(historic[key] != fresh[key] for key in
                        ("schema", "unit", "nativeInvocationId", "startAtUs", "deactivatedAtUs", "jobDoneAtUs", "bootId"))):
                raise PublicProofRejected()
            # Slow observation cannot turn an expired or shortened lease into READY.
            now = int(time.time() * 1000)
            verify_lease_anchor(anchor, context, now, time.monotonic_ns(), boot_id)
            verify_native_lease_audit(_json_bytes(audit_data), receipt, worker_digest, values, anchor, result, now)
        stage = "GENERATION_FINAL_READBACK"
        latest = module.resolve_active(purpose="open")
        if (latest is None or latest.generation_id != gid or latest.context_sha256 != context_sha or
                _root_file(VHOST, 200000, 0o600) != current or
                _root_file(CONFIG, 8192, 0o600) != config or _root_file(WORKER, 8192, 0o600) != worker or
                _root_file(PUBLISHER, 8192, 0o600) != publisher or _root_file(MAILBOX, 16384, 0o600) != mailbox):
            raise PublicProofRejected()
        if phase == "opening" and (_root_file(DBA, 8192, 0o600) != dba or
                _root_file(AUDIT_ROOT / (result["receiptId"] + ".json"), 16384, 0o600) != audit_data):
            raise PublicProofRejected()
        report["generation_phase_ready"] = True
        report["readiness"] = "GENERATION_PUBLIC_PHASE_CURRENT_ONLY"
    except Exception:
        report["readiness"] = "BLOCKED"
        report["blocked_check"] = stage
    return report


def main() -> int:
    args = sys.argv[1:]
    if len(args) == 6 and args[0] == "--generation" and args[2] == "--context-sha" and args[4] == "--phase":
        result = inspect_generation(args[1], args[3], phase=args[5])
        print(json.dumps(result, sort_keys=True, separators=(",", ":")))
        return 0 if result["generation_phase_ready"] else 2
    result = inspect()
    # Whitelist fixed public status keys; never emit identities, tokens, paths or hashes.
    print(json.dumps(result, sort_keys=True, separators=(",", ":")))
    return 0 if result["readiness"] == "PUBLIC_EVIDENCE_CURRENT_ONLY" else 2


if __name__ == "__main__":
    raise SystemExit(main())
