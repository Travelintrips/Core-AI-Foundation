#!/usr/bin/env python3
"""Read-only, fixed-scope context resolver for GPT02-1782 native attempts.

This module grants no execution authority and performs no writes, network calls,
credential reads, service actions or freshness-based close admission. Consumers
pin this source; it never embeds its own hash or a consumer hash.
"""
from __future__ import annotations

import hashlib
import json
import os
import re
import stat
from dataclasses import dataclass
from pathlib import Path
from types import MappingProxyType
from typing import Mapping

ROOT = Path("/var/lib/gpt02-1782-reader-attempts-dev")
SCOPE = "GPT02-1782-CST-DEV"
PROJECT = "xssrfshdrtdfupgqwfdw"
JOB_ID = "GPT02-1782"
ISSUE = "Travelintrips/Core-AI-Foundation#1782"
CONTEXT_SCHEMA = "gpt02-reader-attempt-context/v1"
POINTER_SCHEMA = "gpt02-reader-attempt-pointer/v1"
FENCE_SCHEMA = "gpt02-reader-attempt-intent-fence/v1"
TERMINAL_SCHEMA = "gpt02-reader-attempt-terminal/v1"
CLOSED_SHA256 = "65279449b8db413e3ff2f23c33290a87d4d47077235cdf1375cf119ed98e3e1c"
GATE = b"""return 503 \'{"error":"GPT02_LEDGER_READER_NOT_PROVISIONED"}\';"""
CLOSED_BYTES = 50813
MAX_CONTEXT_BYTES = 32768
MAX_RECORD_BYTES = 16384
MAX_GENERATIONS = 256
MAX_SAFE_INTEGER = (1 << 53) - 1
UUID = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$")
SHA = re.compile(r"^[0-9a-f]{64}$")
NONCE = re.compile(r"^[A-Za-z0-9_-]{43}$")
SOURCE_HASH_KEYS = frozenset({
    "context", "boot", "primary", "readiness", "fallback", "negative", "budget",
    "wrapper", "loader", "mountGate", "custodianUnit", "readerLoaderUnit",
    "custodianBundle", "custodianDropIn", "fallbackService", "fallbackTimer",
    "nativeObservation",
})
PREDECESSOR_HASH_KEYS = frozenset({
    "legacySnapshot", "historicalSnapshot", "openerSource", "issuerSource",
    "issuerAttempt", "issuerResult", "b004Snippet", "b005Snippet",
})
CONTEXT_FIELDS = frozenset({
    "schema", "scope", "project", "jobId", "issue", "generationId",
    "canonicalIntentId", "canonicalClaimId", "canonicalNonce",
    "workerAttestationSha256", "credentialId", "credentialBinding",
    "createdAtMs", "workerNotBeforeMs", "workerExpiresAtMs",
    "snapshotSha256", "snapshotBytes", "sourceHashes", "predecessorHashes",
})
POINTER_FIELDS = frozenset({"schema", "scope", "generationId", "contextSha256"})
CODES = frozenset({
    "ARGUMENT_INVALID", "ROOT_REQUIRED", "UNSAFE_DIRECTORY", "UNSAFE_FILE",
    "READ_CHANGED", "READ_LIMIT", "JSON_INVALID", "SCHEMA_INVALID",
    "SCOPE_INVALID", "CONTEXT_INVALID", "CONTEXT_DIGEST_MISMATCH",
    "SNAPSHOT_INVALID", "COORDINATION_UNRESOLVED", "OTHER_GENERATION_ACTIVE",
    "INTENT_FENCE_INVALID", "GENERATION_ALREADY_RETIRED", "REGISTRY_LIMIT",
    "ORPHANED_GENERATION", "IO_UNAVAILABLE",
})


class ContextError(RuntimeError):
    def __init__(self, code: str):
        self.code = code if code in CODES else "IO_UNAVAILABLE"
        super().__init__(self.code)


@dataclass(frozen=True)
class FileRecord:
    data: bytes
    identity: tuple[int, ...]


@dataclass(frozen=True)
class AttemptContext:
    generation_id: str
    context_sha256: str
    snapshot_path: Path
    snapshot_sha256: str
    snapshot_bytes: bytes
    document: Mapping
    coordination: str  # MATCH or UNRESOLVED; OTHER is always rejected.


def digest(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def open_comment(gid: str, sha256: str) -> bytes:
    """A generation discriminator; never part of the context's own hash."""
    return ("# GPT02-1782 native reader attempt " + generation_id(gid) +
            " context " + context_digest(sha256) +
            ": automatic rollback armed").encode("ascii")


def expected_opened(context: AttemptContext) -> bytes:
    """Pure exact transformation. This function grants no permission to write."""
    closed = context.snapshot_bytes
    if (digest(closed) != CLOSED_SHA256 or len(closed) != CLOSED_BYTES or
            closed.count(GATE) != 1):
        raise ContextError("SNAPSHOT_INVALID")
    return closed.replace(GATE, open_comment(context.generation_id,
                                             context.context_sha256), 1)


def _unique(pairs):
    result = {}
    for name, value in pairs:
        if name in result:
            raise ContextError("JSON_INVALID")
        result[name] = value
    return result


def _not_number(_value):
    raise ContextError("JSON_INVALID")


def json_object(data: bytes) -> dict:
    try:
        value = json.loads(data.decode("utf-8", "strict"),
                           object_pairs_hook=_unique,
                           parse_constant=_not_number, parse_float=_not_number)
    except ContextError:
        raise
    except (ValueError, UnicodeError, RecursionError):
        raise ContextError("JSON_INVALID") from None
    if type(value) is not dict:
        raise ContextError("JSON_INVALID")
    return value


def canonical_bytes(value: dict) -> bytes:
    try:
        return (json.dumps(value, sort_keys=True, separators=(",", ":"),
                           ensure_ascii=True, allow_nan=False) + "\n").encode("ascii")
    except (TypeError, ValueError, RecursionError):
        raise ContextError("JSON_INVALID") from None


def _text(pattern, value) -> bool:
    return type(value) is str and pattern.fullmatch(value) is not None


def _millis(value) -> bool:
    return type(value) is int and 0 <= value <= MAX_SAFE_INTEGER


def generation_id(value: str) -> str:
    if not _text(UUID, value):
        raise ContextError("ARGUMENT_INVALID")
    return value


def context_digest(value: str) -> str:
    if not _text(SHA, value):
        raise ContextError("ARGUMENT_INVALID")
    return value


def generation_path(value: str) -> Path:
    return ROOT / "generations" / generation_id(value)


def snapshot_path(value: str) -> Path:
    return generation_path(value) / "closed-vhost.conf"


def pointer_document(value: str, sha256: str) -> dict:
    return {"schema": POINTER_SCHEMA, "scope": SCOPE,
            "generationId": generation_id(value),
            "contextSha256": context_digest(sha256)}


def validate_pointer(value: dict) -> tuple[str, str]:
    if (type(value) is not dict or set(value) != POINTER_FIELDS or
            value.get("schema") != POINTER_SCHEMA or value.get("scope") != SCOPE):
        raise ContextError("SCHEMA_INVALID")
    return generation_id(value["generationId"]), context_digest(value["contextSha256"])


def validate_context(value: dict) -> dict:
    if type(value) is not dict or set(value) != CONTEXT_FIELDS:
        raise ContextError("SCHEMA_INVALID")
    if (value["schema"] != CONTEXT_SCHEMA or value["scope"] != SCOPE or
            value["project"] != PROJECT or value["jobId"] != JOB_ID or value["issue"] != ISSUE):
        raise ContextError("SCOPE_INVALID")
    gid = generation_id(value["generationId"])
    if value["canonicalIntentId"] != gid:
        raise ContextError("CONTEXT_INVALID")
    for name in ("canonicalClaimId", "credentialId"):
        generation_id(value[name])
    for name in ("workerAttestationSha256", "credentialBinding"):
        context_digest(value[name])
    nonce = value["canonicalNonce"]
    # Canonical unpadded base64url for 32 native random bytes.
    if not _text(NONCE, nonce) or nonce[-1] not in "AEIMQUYcgkosw048":
        raise ContextError("CONTEXT_INVALID")
    if (not all(_millis(value[name]) for name in
                ("createdAtMs", "workerNotBeforeMs", "workerExpiresAtMs")) or
            not value["workerNotBeforeMs"] <= value["createdAtMs"] < value["workerExpiresAtMs"] or
            not 0 < value["workerExpiresAtMs"] - value["workerNotBeforeMs"] <= 3_600_000):
        raise ContextError("CONTEXT_INVALID")
    if (value["snapshotSha256"] != CLOSED_SHA256 or
            type(value["snapshotBytes"]) is not int or value["snapshotBytes"] != CLOSED_BYTES):
        raise ContextError("SNAPSHOT_INVALID")
    for name, keys in (("sourceHashes", SOURCE_HASH_KEYS),
                       ("predecessorHashes", PREDECESSOR_HASH_KEYS)):
        mapping = value[name]
        if (type(mapping) is not dict or set(mapping) != keys or
                not all(_text(SHA, item) for item in mapping.values())):
            raise ContextError("CONTEXT_INVALID")
    return value


def _frozen(value):
    if type(value) is dict:
        return MappingProxyType({key: _frozen(item) for key, item in value.items()})
    if type(value) is list:
        return tuple(_frozen(item) for item in value)
    return value


def _identity(meta) -> tuple[int, ...]:
    return tuple(getattr(meta, field) for field in (
        "st_dev", "st_ino", "st_mode", "st_uid", "st_gid", "st_nlink",
        "st_size", "st_mtime_ns", "st_ctime_ns"))


def _directory(meta, exact_mode: int | None = None) -> None:
    if (not stat.S_ISDIR(meta.st_mode) or meta.st_uid != 0 or meta.st_gid != 0 or
            meta.st_mode & 0o022 or
            (exact_mode is not None and stat.S_IMODE(meta.st_mode) != exact_mode)):
        raise ContextError("UNSAFE_DIRECTORY")


def open_directory(path: Path, *, exact_mode: int | None = None) -> int:
    """Open a protected absolute directory by no-follow descriptor traversal."""
    if not path.is_absolute() or ".." in path.parts:
        raise ContextError("ARGUMENT_INVALID")
    descriptor = None
    try:
        descriptor = os.open("/", os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
        _directory(os.fstat(descriptor))
        for part in path.parts[1:]:
            child = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW |
                            os.O_CLOEXEC, dir_fd=descriptor)
            try:
                _directory(os.fstat(child))
            except BaseException:
                os.close(child)
                raise
            os.close(descriptor)
            descriptor = child
        _directory(os.fstat(descriptor), exact_mode)
        result, descriptor = descriptor, None
        return result
    except FileNotFoundError:
        raise
    except ContextError:
        raise
    except OSError:
        raise ContextError("IO_UNAVAILABLE") from None
    finally:
        if descriptor is not None:
            os.close(descriptor)


def read_root_file(path: Path, *, limit: int = MAX_RECORD_BYTES, mode: int = 0o600) -> FileRecord:
    """Read public source/state only; callers never pass a credential path."""
    if type(limit) is not int or limit <= 0 or limit > 1_000_000:
        raise ContextError("ARGUMENT_INVALID")
    parent = descriptor = None
    try:
        parent = open_directory(path.parent)
        descriptor = os.open(path.name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK |
                             os.O_CLOEXEC, dir_fd=parent)
        first = os.fstat(descriptor)
        if (not stat.S_ISREG(first.st_mode) or first.st_uid != 0 or first.st_gid != 0 or
                first.st_nlink != 1 or stat.S_IMODE(first.st_mode) != mode or
                not 0 < first.st_size <= limit):
            raise ContextError("UNSAFE_FILE")
        chunks, size = [], 0
        while size <= limit:
            chunk = os.read(descriptor, min(65536, limit + 1 - size))
            if not chunk:
                break
            chunks.append(chunk)
            size += len(chunk)
        if size > limit:
            raise ContextError("READ_LIMIT")
        after = os.fstat(descriptor)
        current = os.stat(path.name, dir_fd=parent, follow_symlinks=False)
        if size != first.st_size or _identity(first) != _identity(after) or _identity(first) != _identity(current):
            raise ContextError("READ_CHANGED")
        return FileRecord(b"".join(chunks), _identity(first))
    except FileNotFoundError:
        raise
    except ContextError:
        raise
    except OSError:
        raise ContextError("IO_UNAVAILABLE") from None
    finally:
        if descriptor is not None:
            os.close(descriptor)
        if parent is not None:
            os.close(parent)


def _protected_root() -> bool:
    try:
        fd = open_directory(ROOT, exact_mode=0o700)
    except FileNotFoundError:
        return False
    os.close(fd)
    return True


def _pointer(name: str) -> tuple[str, str] | None:
    try:
        record = read_root_file(ROOT / name)
    except FileNotFoundError:
        return None
    return validate_pointer(json_object(record.data))


def _intent_fence(gid: str, sha256: str) -> None:
    try:
        value = json_object(read_root_file(ROOT / "used-intents" / (gid + ".json")).data)
        expected = {"schema": FENCE_SCHEMA, "scope": SCOPE,
                    "generationId": gid, "contextSha256": sha256}
        if value != expected:
            raise ContextError("INTENT_FENCE_INVALID")
    except (FileNotFoundError, ContextError):
        raise ContextError("INTENT_FENCE_INVALID") from None


def _terminal_exists(gid: str, sha256: str) -> bool:
    try:
        value = json_object(read_root_file(generation_path(gid) / "terminal.json").data)
    except FileNotFoundError:
        return False
    # Terminal means reconciled safety only; it cannot grant a checkpoint or E2E.
    required = {"schema", "scope", "generationId", "contextSha256", "state",
                "closedAtMs", "evidenceSha256", "readerE2eVerified", "jobCheckpointChanged"}
    if (set(value) != required or value["schema"] != TERMINAL_SCHEMA or
            value["scope"] != SCOPE or value["generationId"] != gid or
            value["contextSha256"] != sha256 or value["state"] != "TERMINAL_CLOSED" or
            not _millis(value["closedAtMs"]) or not _text(SHA, value["evidenceSha256"]) or
            value["readerE2eVerified"] is not False or value["jobCheckpointChanged"] is not False):
        raise ContextError("COORDINATION_UNRESOLVED")
    return True


def _assert_no_orphan() -> None:
    """An empty/retired registry needs EXACTLY matching intent fences.

    A crash after the O_EXCL fence but before the generation directory must
    never be misclassified as an idle registry eligible for legacy admission.
    Unknown/extra filenames or missing directories fail closed.
    """
    generation_fd = fence_fd = None
    try:
        generation_fd = open_directory(ROOT / "generations", exact_mode=0o700)
        fence_fd = open_directory(ROOT / "used-intents", exact_mode=0o700)
        entries = os.listdir(generation_fd)
        fenced = os.listdir(fence_fd)
        if len(entries) > MAX_GENERATIONS or len(fenced) > MAX_GENERATIONS:
            raise ContextError("REGISTRY_LIMIT")
        for gid in entries:
            generation_id(gid)
        if set(fenced) != {gid + ".json" for gid in entries}:
            raise ContextError("ORPHANED_GENERATION")
        for gid in entries:
            generation_id(gid)
            child = os.open(gid, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW |
                            os.O_CLOEXEC, dir_fd=generation_fd)
            try:
                _directory(os.fstat(child), 0o700)
            finally:
                os.close(child)
            try:
                record = read_root_file(generation_path(gid) / "context.json",
                                        limit=MAX_CONTEXT_BYTES)
                value = validate_context(json_object(record.data))
                sha256 = digest(record.data)
                _intent_fence(gid, sha256)
                if value["generationId"] != gid or not _terminal_exists(gid, sha256):
                    raise ContextError("ORPHANED_GENERATION")
            except FileNotFoundError:
                raise ContextError("ORPHANED_GENERATION") from None
    except ContextError:
        raise
    except OSError:
        raise ContextError("COORDINATION_UNRESOLVED") from None
    finally:
        if fence_fd is not None:
            os.close(fence_fd)
        if generation_fd is not None:
            os.close(generation_fd)


def load_context(gid: str, sha256: str, *, coordination: str) -> AttemptContext:
    try:
        generation_id(gid)
        context_digest(sha256)
        if coordination not in ("MATCH", "UNRESOLVED") or not _protected_root():
            raise ContextError("COORDINATION_UNRESOLVED")
        descriptor = open_directory(generation_path(gid), exact_mode=0o700)
        os.close(descriptor)
        record = read_root_file(generation_path(gid) / "context.json", limit=MAX_CONTEXT_BYTES)
        if digest(record.data) != sha256:
            raise ContextError("CONTEXT_DIGEST_MISMATCH")
        value = validate_context(json_object(record.data))
        if value["generationId"] != gid:
            raise ContextError("CONTEXT_INVALID")
        path = snapshot_path(gid)
        snapshot = read_root_file(path, limit=200_000)
        if len(snapshot.data) != value["snapshotBytes"] or digest(snapshot.data) != value["snapshotSha256"]:
            raise ContextError("SNAPSHOT_INVALID")
        return AttemptContext(gid, sha256, path, value["snapshotSha256"],
                              snapshot.data, _frozen(value), coordination)

    except FileNotFoundError:
        raise ContextError("COORDINATION_UNRESOLVED") from None

def resolve_active(*, purpose: str = "inspect") -> AttemptContext | None:
    """Strict pointer resolution for inspection/opening/boot. No freshness grant."""
    if purpose not in ("inspect", "open", "boot"):
        raise ContextError("ARGUMENT_INVALID")
    if not _protected_root():
        return None
    try:
        active, pending = _pointer("active.json"), _pointer("pending.json")
        if active is None and pending is None:
            _assert_no_orphan()
            return None
        if active is None or pending is None or active != pending:
            raise ContextError("COORDINATION_UNRESOLVED")
        gid, sha256 = active
        context = load_context(gid, sha256, coordination="MATCH")
        _intent_fence(gid, sha256)
        if _terminal_exists(gid, sha256):
            raise ContextError("GENERATION_ALREADY_RETIRED")
        # Re-read both pointers after loading immutable files to reject a race.
        if _pointer("active.json") != active or _pointer("pending.json") != pending:
            raise ContextError("COORDINATION_UNRESOLVED")
        return context
    except FileNotFoundError:
        raise ContextError("COORDINATION_UNRESOLVED") from None


def resolve_bound(gid: str, sha256: str, *, purpose: str = "close") -> AttemptContext:
    """Bind a closer to its original snapshot even with damaged coordination.

    A valid other-generation pointer always refuses. Missing/corrupt pointers
    yield UNRESOLVED only after this bound context and snapshot verify. The
    caller must then require exact current open/closed bytes, close only, and
    report unresolved coordination. Boot must use resolve_active, never this.
    """
    if purpose != "close":
        raise ContextError("ARGUMENT_INVALID")
    context = load_context(gid, sha256, coordination="UNRESOLVED")
    observations = []
    for name in ("active.json", "pending.json"):
        try:
            pointer = _pointer(name)
        except (ContextError, FileNotFoundError):
            pointer = None
        if pointer is not None and pointer != (gid, sha256):
            raise ContextError("OTHER_GENERATION_ACTIVE")
        observations.append(pointer)
    # Terminal is safety only; an already retired bound unit has no new work.
    if _terminal_exists(gid, sha256):
        raise ContextError("GENERATION_ALREADY_RETIRED")
    if observations == [(gid, sha256), (gid, sha256)]:
        try:
            _intent_fence(gid, sha256)
        except ContextError:
            return context
        return AttemptContext(context.generation_id, context.context_sha256,
                              context.snapshot_path, context.snapshot_sha256,
                              context.snapshot_bytes, context.document, "MATCH")
    return context


def resolve_fenced_bound(gid: str) -> AttemptContext:
    """Resolve a UUID-only fallback instance through its permanent intent fence.

    The hash is never inferred from a mutable active pointer/current context.
    Missing/corrupt immutable binding fails closed.
    """
    generation_id(gid)
    try:
        value = json_object(read_root_file(ROOT / "used-intents" / (gid + ".json")).data)
    except (FileNotFoundError, ContextError):
        raise ContextError("INTENT_FENCE_INVALID") from None
    if (set(value) != {"schema", "scope", "generationId", "contextSha256"} or
            value["schema"] != FENCE_SCHEMA or value["scope"] != SCOPE or
            value["generationId"] != gid):
        raise ContextError("INTENT_FENCE_INVALID")
    sha256 = context_digest(value["contextSha256"])
    return resolve_bound(gid, sha256)


def inspect_registry() -> dict:
    """Bounded public statuses only. Default consumers must remain read-only."""
    result = {"scope": SCOPE, "action": "INSPECT_ONLY", "readerE2eVerified": False,
              "jobCheckpointChanged": False}
    try:
        context = resolve_active(purpose="inspect")
        if context is None:
            return {**result, "state": "IDLE_CLOSED_UNVERIFIED"}
        return {**result, "state": "GENERATION_RESERVED",
                "generationId": context.generation_id,
                "contextSha256": context.context_sha256,
                "coordination": context.coordination}
    except ContextError as error:
        return {**result, "state": "UNRESOLVED", "code": error.code}
