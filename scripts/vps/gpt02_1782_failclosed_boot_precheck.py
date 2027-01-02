#!/usr/bin/env python3
"""GPT02-1782 fail-closed startup precheck; install only with Owner approval.

Preserves the originally pinned COMPLETE closed Nginx vhost byte-for-byte,
except the four verified upstream transitions, reviewed PR252/PR254 closed
snapshots, or exact reviewed B001-04 / proposed B001-05 vhost/include pins.
B001-05 is source-only until explicit Owner activation. Unknown edits remain denied.
This is strictly narrower than accepting arbitrary unrelated config edits.
Never loads credentials, connects to PostgreSQL, starts services or opens gate.
"""
import hashlib
import fcntl
import types
import os
from pathlib import Path
import stat
import sys
import tempfile

GATE = b"""return 503 '{"error":"GPT02_LEDGER_READER_NOT_PROVISIONED"}';"""
COMMENT = b"# GPT02-1782 bounded Owner GET test: automatic rollback armed"
LOCATION = b"location ^~ /api/gpt02-owner-ledger/ {"
PROXY = b"proxy_pass http://127.0.0.1:18082;"
ORIGINAL_CLOSED_SHA256 = "e34dde83f676dec15d27b56241b830cbffe7cb3ba0b07e6699f011d48fb651ed"
# Exact whole-file closed states reviewed on 27 Nov 2026 from the verified
# 48,092-byte prior backup through AI Task DEV PR252 preview and cutover.
# The protected Owner Ledger location is byte-identical in all three states.
# Do not accept arbitrary dashboard edits or normalize arbitrary directives.
PR252_CLOSED_SNAPSHOTS = frozenset((
    "df256e23dae4cf20dbd23c33f3c259e341d86719363ccd1e0b0b80a3dff6777c",
    "1d8b8fd3492845c6fd0586d0fc43ff9fb366f5f62772eb4d968c84e0c3b31846",
))

# Exact reviewed DEV PR254 whole-file snapshot. Removing the two route
# additions from this snapshot reproduces the pinned PR252 cutover digest.
# Never normalize movable route blocks: their placement is security-relevant.
PR254_CLOSED_SNAPSHOTS = frozenset((
    "c374469b7acfc95ed63179a184d10bd0503bd48e8da4e43dae0d08d3f2d51d06",
))
PR254_PASSIVE_SYNC_BLOCK = b"""    # Issue 249: prospective authenticated passive DEV ping sync (PR 254).
    location = /api/bridge/jobs {
        limit_except POST {
            deny all;
        }
        proxy_pass http://127.0.0.1:18181/api/bridge/dev-passive-sync/jobs;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header Authorization $http_authorization;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_read_timeout 12s;
        proxy_send_timeout 12s;
        proxy_buffering off;
    }"""

PR254_SOURCE_EVENT_BLOCK = b"""        # Only the canonical UUID-shaped result observation path. The
        # existing producer auth and server-side DEV cutoff/evidence apply.
        location ~ "^/api/bridge/jobs/([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})/source-event$" {
            limit_except POST { deny all; }
            rewrite "^/api/bridge/jobs/([0-9a-f-]+)/source-event$" /api/bridge/dev-passive-sync/jobs/$1/source-event break;
            proxy_pass http://127.0.0.1:18181;
        }"""
ACTIVE = Path("/etc/nginx/sites-enabled/dev-ai-task.cstlogistic.co.id")
# Keep the historical PR254 backup immutable. A bounded window snapshots the
# CURRENT reviewed closed vhost here, including the independently approved PR280 include.
BACKUP = Path("/etc/nginx/dev-ai-task.gpt02-1782-window-backup.conf")

# Recorded independent AI Task DEV releases: 17:05:43 UTC default cutover;
# 17:51:29 UTC three read-only bridge-admin routes. The approved values are
# only the exact original upstream and exact already-tested new upstream.
NEW_PROXY = b"proxy_pass http://127.0.0.1:18181;"
ALLOWED_UPSTREAM_TRANSITIONS = (
    (b"    location = /api/bridge/admin/jobs {",
     b"proxy_pass http://127.0.0.1:18296;"),
    (b"    location = /api/bridge/admin/sessions {",
     b"proxy_pass http://127.0.0.1:18296;"),
    (b"    location ^~ /api/bridge/admin/jobs/ {",
     b"proxy_pass http://127.0.0.1:18296;"),
    (b"    location / {",
     b"proxy_pass http://127.0.0.1:18501;"),
)


# Exact reviewed PR280 B001-04 closed vhost: only a blank line and the
# fixed include below differ from the trusted PR254 baseline. The include's
# bytes and root-owned regular-file metadata are part of this admission.
B00104_CLOSED_SHA256 = "bdefed9bf4f35c6dc12a5c1bcb0d51dc7960c22fa02f843603fef6396a97ba60"
B00104_SNIPPET_SHA256 = "dbdd62263288ad8e7738924a7f8097cf43910ed1e9e7657de70a9fc88c9fd6e7"
B00104_SNIPPET_SIZE = 3268
B00104_SNIPPET = Path("/etc/nginx/snippets/ai-task-dev-batch001-recovery.conf")
B00104_INCLUDE = b"    include /etc/nginx/snippets/ai-task-dev-batch001-recovery.conf;"



# Proposed B001-05 addition: the exact B001-04 vhost plus one adjacent include.
# Admission pins both independent snippets; it never authorizes arbitrary includes.
B00105_CLOSED_SHA256 = "65279449b8db413e3ff2f23c33290a87d4d47077235cdf1375cf119ed98e3e1c"
B00105_SNIPPET_SHA256 = "f79c2640e992f44dc94d3860232ed8d8943a968f5e3eb2d3d6185a9bf92b4f95"
B00105_SNIPPET_SIZE = 3348
B00105_SNIPPET = Path("/etc/nginx/snippets/ai-task-dev-b00105-failed-recovery.conf")
B00105_INCLUDE = b"    include /etc/nginx/snippets/ai-task-dev-b00105-failed-recovery.conf;"

# Exact PR488-derived closed candidate after removing the successor OTP include.
# Admission is byte-exact and still requires both independently pinned B00104/B00105 snippets.
PR488_RECONCILED_CLOSED_SHA256 = "afd4b981ec636d9738940d324ada4b65e2cd0444bd16605b99adb07f61ccc424"
B00106_SUCCESSOR_OTP_INCLUDE = b"    include /etc/nginx/snippets/ai-task-dev-b00106-successor-otp.conf;"


def _pinned_snippet(path, expected_size, expected_sha256):
    """Read one exact root-owned include without following a symlink or blocking on a FIFO."""
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC)
    except OSError:
        return False
    try:
        before = os.fstat(fd)
        if (not stat.S_ISREG(before.st_mode) or before.st_uid != 0 or
            before.st_gid != 0 or stat.S_IMODE(before.st_mode) not in (0o600, 0o644) or
            before.st_nlink != 1 or before.st_size != expected_size):
            return False
        data = os.read(fd, expected_size + 1)
        after = os.fstat(fd)
        current = os.stat(path, follow_symlinks=False)
        fields = ("st_dev", "st_ino", "st_mode", "st_uid", "st_gid", "st_nlink",
                  "st_size", "st_mtime_ns", "st_ctime_ns")
        identity = tuple(getattr(before, field) for field in fields)
        if (tuple(getattr(after, field) for field in fields) != identity or
            tuple(getattr(current, field) for field in fields) != identity):
            return False
        return (len(data) == expected_size and
                hashlib.sha256(data).hexdigest() == expected_sha256)
    except (OSError, ValueError):
        return False
    finally:
        os.close(fd)


def pinned_b00104_snippet(path):
    return _pinned_snippet(path, B00104_SNIPPET_SIZE, B00104_SNIPPET_SHA256)


def pinned_b00105_snippet(path):
    return _pinned_snippet(path, B00105_SNIPPET_SIZE, B00105_SNIPPET_SHA256)


def canonical_closed(data: bytes, snippet=B00104_SNIPPET, failed_snippet=B00105_SNIPPET) -> bool:
    """True only for closed snapshots; B001-05 requires both exact include files."""
    if (len(data) > 200000 or data.count(GATE) != 1 or
        data.count(LOCATION) != 1 or data.count(PROXY) < 1 or
        data.count(COMMENT) != 0):
        return False

    digest = hashlib.sha256(data).hexdigest()
    if digest == PR488_RECONCILED_CLOSED_SHA256:
        # Exact PR488-derived vhost: B001-04 and B001-05 remain pinned,
        # B001-06 successor OTP HTTP include is explicitly absent. The digest
        # binds every route, upstream, ordering and other byte in the vhost.
        return (data.count(B00104_INCLUDE) == 1 and
                data.count(B00105_INCLUDE) == 1 and
                data.count(B00106_SUCCESSOR_OTP_INCLUDE) == 0 and
                data.count(PR254_PASSIVE_SYNC_BLOCK) == 1 and
                data.count(PR254_SOURCE_EVENT_BLOCK) == 1 and
                pinned_b00104_snippet(snippet) and
                pinned_b00105_snippet(failed_snippet))
    if digest == B00105_CLOSED_SHA256:
        return (data.count(B00104_INCLUDE) == 1 and
                data.count(B00105_INCLUDE) == 1 and
                data.count(PR254_PASSIVE_SYNC_BLOCK) == 1 and
                data.count(PR254_SOURCE_EVENT_BLOCK) == 1 and
                pinned_b00104_snippet(snippet) and
                pinned_b00105_snippet(failed_snippet))
    if digest == B00104_CLOSED_SHA256:
        return (data.count(B00104_INCLUDE) == 1 and
                data.count(PR254_PASSIVE_SYNC_BLOCK) == 1 and
                data.count(PR254_SOURCE_EVENT_BLOCK) == 1 and
                pinned_b00104_snippet(snippet))
    if digest in PR254_CLOSED_SNAPSHOTS:
        return (data.count(PR254_PASSIVE_SYNC_BLOCK) == 1 and
                data.count(PR254_SOURCE_EVENT_BLOCK) == 1)
    if PR254_PASSIVE_SYNC_BLOCK in data or PR254_SOURCE_EVENT_BLOCK in data:
        return False
    if digest in PR252_CLOSED_SNAPSHOTS:
        return True
    original = data
    for marker, prior_proxy in ALLOWED_UPSTREAM_TRANSITIONS:
        if original.count(marker) != 1:
            return False
        start = original.index(marker)
        end = original.find(b"\n    }", start)
        if end == -1:
            return False
        block = original[start:end]
        # Each selected location must contain exactly ONE of the two allowed
        # proxy values; do not normalize an extra duplicated directive.
        if block.count(prior_proxy) + block.count(NEW_PROXY) != 1:
            return False
        if block.count(NEW_PROXY) == 1:
            replaced = block.replace(NEW_PROXY, prior_proxy, 1)
            original = original[:start] + replaced + original[end:]
    return hashlib.sha256(original).hexdigest() == ORIGINAL_CLOSED_SHA256


def guarded(active=ACTIVE, backup=BACKUP, snippet=B00104_SNIPPET, failed_snippet=B00105_SNIPPET):
    if active.is_symlink() or not active.is_file():
        return "BLOCK_ACTIVE_NOT_REGULAR", 2
    data = active.read_bytes()
    if len(data) > 200000:
        return "BLOCK_ACTIVE_SIZE", 2
    active_closed = canonical_closed(data, snippet, failed_snippet)
    if active_closed and not os.path.lexists(backup):
        return "PASS_GATE_CLOSED", 0
    if backup.is_symlink() or not backup.is_file():
        return "BLOCK_MISSING_BACKUP", 2
    meta = backup.stat()
    if (not stat.S_ISREG(meta.st_mode) or meta.st_uid != 0 or
        meta.st_gid != 0 or stat.S_IMODE(meta.st_mode) != 0o600 or
        meta.st_size > 200000 or meta.st_nlink != 1):
        return "BLOCK_UNTRUSTED_BACKUP", 2
    original = backup.read_bytes()
    if not canonical_closed(original, snippet, failed_snippet):
        return "BLOCK_INVALID_BASELINE", 2
    if active_closed:
        # A window snapshot binds both directions: never silently boot an older
        # closed snapshot that dropped the independently approved current include.
        if ((B00104_INCLUDE in data or B00104_INCLUDE in original) and
                data != original):
            return "BLOCK_WINDOW_BASELINE_MISMATCH", 2
        return "PASS_GATE_CLOSED", 0
    if data != original.replace(GATE, COMMENT, 1):
        return "BLOCK_UNEXPECTED_ACTIVE_CHANGE", 2
    mode = stat.S_IMODE(active.stat().st_mode)
    fd, tmp = tempfile.mkstemp(prefix=".gpt02-boot-restore-", dir=str(active.parent))
    try:
        os.fchmod(fd, mode)
        os.write(fd, original)
        os.fsync(fd)
        os.close(fd)
        fd = -1
        os.replace(tmp, active)
        directory = os.open(active.parent, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(directory)
        finally:
            os.close(directory)
    finally:
        if fd >= 0:
            os.close(fd)
        if os.path.exists(tmp):
            os.unlink(tmp)
    if active.read_bytes() != original:
        return "BLOCK_RESTORE_READBACK", 2
    return "PASS_RESTORED_GATE", 0


# Fixed, source-pinned read-only generation resolver. Legacy pure canonical
# admission above is unchanged; no pointer failure can select the old snapshot.
LIVE_BOOT = Path("/usr/local/sbin/gpt02-1782-failclosed-boot-precheck.py")
LIVE_CONTEXT = Path("/usr/local/sbin/gpt02_1782_attempt_context.py")
CONTEXT_SOURCE_SHA256 = "66fb302b4b4b22fba5d9dc19f6cfecd1e702b3c950834afbe3edd6a984f76287"
MAX_CONTEXT_SOURCE = 32768
MAX_BOOT_SOURCE = 24576


def _source_bytes(path, maximum, *, live):
    fd = None
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC)
        before = os.fstat(fd)
        if (not stat.S_ISREG(before.st_mode) or before.st_nlink != 1 or
                not 0 < before.st_size <= maximum or
                (live and (before.st_uid != 0 or before.st_gid != 0 or
                           stat.S_IMODE(before.st_mode) != 0o700))):
            raise RuntimeError("ATTEMPT_SOURCE_UNSAFE")
        data = os.read(fd, maximum + 1)
        after = os.fstat(fd)
        named = os.stat(path, follow_symlinks=False)
        fields = ("st_dev", "st_ino", "st_mode", "st_uid", "st_gid", "st_nlink",
                  "st_size", "st_mtime_ns", "st_ctime_ns")
        identity = tuple(getattr(before, key) for key in fields)
        if (len(data) != before.st_size or
                tuple(getattr(after, key) for key in fields) != identity or
                tuple(getattr(named, key) for key in fields) != identity):
            raise RuntimeError("ATTEMPT_SOURCE_CHANGED")
        return data
    finally:
        if fd is not None:
            os.close(fd)


def load_attempt_context():
    """Compile only the verified buffer; never execute a resolver CLI."""
    origin = Path(__file__).absolute()
    live = origin == LIVE_BOOT
    if origin.is_symlink() or (not live and origin.name != "gpt02_1782_failclosed_boot_precheck.py"):
        raise RuntimeError("ATTEMPT_BOOT_PATH_INVALID")
    path = LIVE_CONTEXT if live else origin.with_name("gpt02_1782_attempt_context.py")
    data = _source_bytes(path, MAX_CONTEXT_SOURCE, live=live)
    if hashlib.sha256(data).hexdigest() != CONTEXT_SOURCE_SHA256:
        raise RuntimeError("ATTEMPT_CONTEXT_SOURCE_DRIFT")
    name = "gpt02_verified_context_" + CONTEXT_SOURCE_SHA256
    module = types.ModuleType(name)
    module.__file__ = str(path)
    previous = sys.modules.get(name)
    sys.modules[name] = module
    try:
        exec(compile(data, str(path), "exec"), module.__dict__)
    finally:
        if previous is None:
            sys.modules.pop(name, None)
        else:
            sys.modules[name] = previous
    return module


def verify_context_sources(context):
    origin = Path(__file__).absolute()
    own = _source_bytes(origin, MAX_BOOT_SOURCE, live=origin == LIVE_BOOT)
    pins = context.document["sourceHashes"]
    if (pins["context"] != CONTEXT_SOURCE_SHA256 or
            pins["boot"] != hashlib.sha256(own).hexdigest()):
        raise RuntimeError("ATTEMPT_SOURCE_PROVENANCE_MISMATCH")


def _same_generation(first, current):
    return (current is not None and current.coordination == "MATCH" and
            current.generation_id == first.generation_id and
            current.context_sha256 == first.context_sha256 and
            current.snapshot_bytes == first.snapshot_bytes)


def guarded_generation(module, context, active=ACTIVE,
                       snippet=B00104_SNIPPET, failed_snippet=B00105_SNIPPET):
    """Boot close-only: strict active coordination, no freshness or services."""
    verify_context_sources(context)
    if not canonical_closed(context.snapshot_bytes, snippet, failed_snippet):
        return "BLOCK_GENERATION_BASELINE", 2
    fd = os.open(context.snapshot_path, os.O_RDONLY | os.O_NOFOLLOW |
                 os.O_NONBLOCK | os.O_CLOEXEC)
    try:
        sealed = os.fstat(fd)
        record = module.read_root_file(context.snapshot_path, limit=200000)
        if (record.data != context.snapshot_bytes or
                (sealed.st_dev, sealed.st_ino) != record.identity[:2]):
            return "BLOCK_GENERATION_SNAPSHOT_CHANGED", 2
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return "BLOCK_GENERATION_CLOSE_BUSY", 2
        if not _same_generation(context, module.resolve_active(purpose="boot")):
            return "BLOCK_GENERATION_COORDINATION", 2
        current = module.read_root_file(active, limit=200000)
        closed = context.snapshot_bytes
        if current.data == closed:
            return "PASS_GENERATION_GATE_CLOSED", 0
        if current.data != module.expected_opened(context):
            return "BLOCK_GENERATION_ACTIVE_MISMATCH", 2
        # Revalidate strict pointers and exact current bytes before replacement.
        if (not _same_generation(context, module.resolve_active(purpose="boot")) or
                module.read_root_file(active, limit=200000) != current):
            return "BLOCK_GENERATION_CHANGED_BEFORE_CLOSE", 2
        temp_fd, tmp = tempfile.mkstemp(prefix=".gpt02-boot-generation-", dir=str(active.parent))
        try:
            os.fchmod(temp_fd, 0o600)
            os.write(temp_fd, closed)
            os.fsync(temp_fd)
            os.close(temp_fd)
            temp_fd = -1
            os.replace(tmp, active)
            directory = os.open(active.parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
            try:
                os.fsync(directory)
            finally:
                os.close(directory)
        finally:
            if temp_fd >= 0:
                os.close(temp_fd)
            if os.path.exists(tmp):
                os.unlink(tmp)
        if (module.read_root_file(active, limit=200000).data != closed or
                not _same_generation(context, module.resolve_active(purpose="boot"))):
            return "BLOCK_GENERATION_CLOSE_READBACK", 2
        return "PASS_GENERATION_GATE_RESTORED", 0
    finally:
        os.close(fd)


def guarded_runtime():
    """Absent idle registry may use legacy safety; corrupt state never may."""
    try:
        module = load_attempt_context()
        context = module.resolve_active(purpose="boot")
        if context is None:
            return guarded()
        return guarded_generation(module, context)
    except Exception:
        return "BLOCK_GENERATION_CONTEXT_UNVERIFIED", 2


if __name__ == "__main__":
    try:
        state, code = guarded_runtime()
    except (OSError, ValueError):
        state, code = "BLOCK_IO_ERROR", 2
    print("GPT02_BOOT_GATE=" + state)
    sys.exit(code)
