#!/usr/bin/python3 -I
"""HUMAN ONLY: seal a human-entered DEV executor password on the fixed VPS.

Never run this entrypoint through an assistant, agent, or remote execution tool.
It does not generate a password, connect to a database, read an existing
credential, decrypt anything, change LOGIN, or activate a service/timer.
The earlier automated provisioning rejection is not superseded by this file.
TTY checks prevent accidental noninteractive use; they do not authenticate a
human. The human must use their own trusted terminal on the authorized VPS.
"""

from __future__ import annotations

import base64
import ctypes
from dataclasses import dataclass
import getpass
import json
import os
from pathlib import Path
import resource
import selectors
import stat
import subprocess
import sys
import time
import uuid
import warnings


ROOT_UID = 0
ROOT_GID = 0
HOST_NAME = "srv1792369"
STORE = Path("/etc/credstore.encrypted")
DESTINATION_NAME = "gpt02-dev-relock-executor-dsn"
HOST_KEY = Path("/var/lib/systemd/credential.secret")
ENCRYPTOR = Path("/usr/bin/systemd-creds")
CREDENTIAL_NAME = "relock-executor-dsn"
MAX_PLAINTEXT_BYTES = 4096
MAX_CIPHERTEXT_BYTES = 65536
ENCRYPT_TIMEOUT_SECONDS = 15
FIXED_FIELDS = {
    "database": "postgres",
    "host": "db.xssrfshdrtdfupgqwfdw.supabase.co",
    "port": 5432,
    "projectRef": "xssrfshdrtdfupgqwfdw",
    "sslMode": "verify-full",
    "user": "dev_gpt02_relock_executor",
}
ENCRYPT_COMMAND = (
    "/usr/bin/systemd-creds", "encrypt", "--with-key=host",
    "--name=relock-executor-dsn", "-", "-",
)
# No inherited environment, secret value, target override, or shell expansion.
CHILD_ENVIRONMENT = {
    "PATH": "/usr/sbin:/usr/bin:/sbin:/bin", "LANG": "C", "LC_ALL": "C",
    "SYSTEMD_COLORS": "0", "SYSTEMD_LOG_LEVEL": "err", "SYSTEMD_LOG_TARGET": "null",
}
SAFE_CODES = frozenset({
    "SEAL_ARGUMENTS_DENIED", "SEAL_ROOT_REQUIRED", "SEAL_HUMAN_TTY_REQUIRED",
    "SEAL_CORE_DUMP_PROTECTION_REQUIRED", "SEAL_WRONG_HOST", "SEAL_UNSAFE_PATH",
    "SEAL_EXISTING_HOST_KEY_REQUIRED", "SEAL_DESTINATION_EXISTS",
    "SEAL_PASSWORD_FORMAT_INVALID", "SEAL_PASSWORD_MISMATCH", "SEAL_HIDDEN_PROMPT_REQUIRED",
    "SEAL_ENCRYPTION_FAILED", "SEAL_ENCRYPTION_TIMEOUT", "SEAL_CIPHERTEXT_INVALID",
    "SEAL_INPUT_METADATA_CHANGED", "SEAL_PUBLICATION_FAILED", "SEAL_CANCELLED",
})


class SealError(Exception):
    """Only fixed, nonsecret codes are exposed by main()."""


@dataclass
class HostContext:
    directory_fd: int
    key_identity: tuple
    directory_identity: tuple
    binary_identity: tuple


def _identity(meta: os.stat_result) -> tuple:
    return (meta.st_dev, meta.st_ino, meta.st_mode, meta.st_uid, meta.st_gid,
            meta.st_nlink, meta.st_size, meta.st_mtime_ns, meta.st_ctime_ns)


def _safe_parents(path: Path) -> None:
    if not path.is_absolute():
        raise SealError("SEAL_UNSAFE_PATH")
    for directory in (path.parent, *path.parent.parents):
        meta = directory.lstat()
        if (not stat.S_ISDIR(meta.st_mode) or meta.st_uid != ROOT_UID
                or meta.st_gid != ROOT_GID or meta.st_mode & 0o022):
            raise SealError("SEAL_UNSAFE_PATH")


def _safe_regular(path: Path, modes: tuple[int, ...] | None = None) -> os.stat_result:
    _safe_parents(path)
    meta = path.lstat()  # Metadata only: never open/read the host-key contents.
    if (not stat.S_ISREG(meta.st_mode) or meta.st_uid != ROOT_UID or meta.st_gid != ROOT_GID
            or meta.st_nlink != 1 or meta.st_mode & 0o7022 or meta.st_size <= 0
            or (modes is not None and stat.S_IMODE(meta.st_mode) not in modes)):
        raise SealError("SEAL_UNSAFE_PATH")
    return meta


def _require_human_tty() -> None:
    try:
        if not all(stream.isatty() for stream in (sys.stdin, sys.stdout, sys.stderr)):
            raise SealError("SEAL_HUMAN_TTY_REQUIRED")
        fd = os.open("/dev/tty", os.O_RDWR | os.O_CLOEXEC | os.O_NOCTTY | os.O_NOFOLLOW)
        try:
            if (not os.isatty(fd) or os.tcgetpgrp(fd) != os.getpgrp()
                    or os.tcgetpgrp(sys.stdin.fileno()) != os.getpgrp()):
                raise SealError("SEAL_HUMAN_TTY_REQUIRED")
        finally:
            os.close(fd)
    except (OSError, ValueError, AttributeError):
        raise SealError("SEAL_HUMAN_TTY_REQUIRED") from None


def _disable_core_dumps() -> None:
    try:
        resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
        # Linux PR_SET_DUMPABLE: also protect this Python process when the host
        # uses a piped core-dump handler. This is not a memory-erasure guarantee.
        libc = ctypes.CDLL(None, use_errno=True)
        if libc.prctl(4, 0, 0, 0, 0) != 0:
            raise OSError("prctl failed")
    except (OSError, ValueError, AttributeError):
        raise SealError("SEAL_CORE_DUMP_PROTECTION_REQUIRED") from None


def _destination_absent(directory_fd: int) -> None:
    try:
        os.stat(DESTINATION_NAME, dir_fd=directory_fd, follow_symlinks=False)
    except FileNotFoundError:
        return
    raise SealError("SEAL_DESTINATION_EXISTS")


def _safe_store() -> os.stat_result:
    _safe_parents(STORE)
    meta = STORE.lstat()
    if (not stat.S_ISDIR(meta.st_mode) or meta.st_uid != ROOT_UID
            or meta.st_gid != ROOT_GID or stat.S_IMODE(meta.st_mode) != 0o700):
        raise SealError("SEAL_UNSAFE_PATH")
    return meta


def _prepare_host() -> HostContext:
    if os.geteuid() != ROOT_UID or os.getegid() != ROOT_GID:
        raise SealError("SEAL_ROOT_REQUIRED")
    _require_human_tty()
    _disable_core_dumps()
    if os.uname().nodename.split(".", 1)[0] != HOST_NAME:
        raise SealError("SEAL_WRONG_HOST")
    os.umask(0o077)
    _safe_regular(Path(__file__).absolute())
    binary = _safe_regular(ENCRYPTOR)
    if not binary.st_mode & stat.S_IXUSR:
        raise SealError("SEAL_UNSAFE_PATH")
    try:
        key = _safe_regular(HOST_KEY, (0o400, 0o600))
    except (OSError, SealError):
        raise SealError("SEAL_EXISTING_HOST_KEY_REQUIRED") from None
    directory = _safe_store()
    fd = os.open(STORE, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
    try:
        opened = os.fstat(fd)
        if (opened.st_dev, opened.st_ino) != (directory.st_dev, directory.st_ino):
            raise SealError("SEAL_INPUT_METADATA_CHANGED")
        _destination_absent(fd)
        return HostContext(fd, _identity(key), (opened.st_dev, opened.st_ino), _identity(binary))
    except BaseException:
        os.close(fd)
        raise


def _validate_password(value: str) -> None:
    # A strict subset of the unchanged JS runtime validator: printable ASCII
    # gives identical Python/JavaScript lengths and avoids Unicode normalization.
    # Spaces are preserved; input is never stripped or transformed.
    if (not isinstance(value, str) or not 45 <= len(value) <= 256
            or any(ord(char) < 0x20 or ord(char) > 0x7E for char in value)):
        raise SealError("SEAL_PASSWORD_FORMAT_INVALID")


def _read_password() -> str:
    with warnings.catch_warnings():
        warnings.simplefilter("error", getpass.GetPassWarning)
        try:
            first = getpass.getpass("DEV executor password (hidden; 45-256 ASCII characters, recommend 64): ")
            _validate_password(first)
            second = getpass.getpass("Repeat the same password (hidden): ")
        except getpass.GetPassWarning:
            raise SealError("SEAL_HIDDEN_PROMPT_REQUIRED") from None
    if first != second:
        raise SealError("SEAL_PASSWORD_MISMATCH")
    return first


def _payload(password: str) -> bytes:
    _validate_password(password)
    result = json.dumps({**FIXED_FIELDS, "password": password}, ensure_ascii=True,
                        separators=(",", ":"), sort_keys=True).encode("ascii")
    if len(result) > MAX_PLAINTEXT_BYTES:
        raise SealError("SEAL_PASSWORD_FORMAT_INVALID")
    return result


def _encrypt(payload: bytes) -> bytes:
    """Only the fixed local encryptor sees plaintext, through its stdin pipe."""
    if len(payload) > MAX_PLAINTEXT_BYTES:
        raise SealError("SEAL_PASSWORD_FORMAT_INVALID")
    process = None
    deadline = time.monotonic() + ENCRYPT_TIMEOUT_SECONDS
    try:
        process = subprocess.Popen(ENCRYPT_COMMAND, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                   stderr=subprocess.DEVNULL, env=CHILD_ENVIRONMENT,
                                   cwd="/", close_fds=True, shell=False)
        assert process.stdin is not None and process.stdout is not None
        # Payload is smaller than PIPE_BUF; an unread pipe cannot fill here.
        process.stdin.write(payload)
        process.stdin.close()
        output = bytearray()
        with selectors.DefaultSelector() as selector:
            selector.register(process.stdout, selectors.EVENT_READ)
            while True:
                remaining = deadline - time.monotonic()
                if remaining <= 0 or not selector.select(remaining):
                    raise SealError("SEAL_ENCRYPTION_TIMEOUT")
                chunk = os.read(process.stdout.fileno(), min(4096, MAX_CIPHERTEXT_BYTES + 1 - len(output)))
                if not chunk:
                    break
                output.extend(chunk)
                if len(output) > MAX_CIPHERTEXT_BYTES:
                    raise SealError("SEAL_CIPHERTEXT_INVALID")
        if process.wait(timeout=max(0.01, deadline - time.monotonic())) != 0:
            raise SealError("SEAL_ENCRYPTION_FAILED")
        ciphertext = bytes(output)
        decoded = base64.b64decode(b"".join(ciphertext.split()), validate=True)
        if len(decoded) < 32 or payload in decoded or payload in ciphertext:
            raise SealError("SEAL_CIPHERTEXT_INVALID")
        return ciphertext
    except subprocess.TimeoutExpired:
        raise SealError("SEAL_ENCRYPTION_TIMEOUT") from None
    except SealError:
        raise
    except Exception:
        raise SealError("SEAL_ENCRYPTION_FAILED") from None
    finally:
        if process is not None:
            if process.poll() is None:
                process.kill()
            try:
                process.wait(timeout=2)
            finally:
                for pipe in (process.stdin, process.stdout):
                    if pipe is not None:
                        pipe.close()


def _recheck_inputs(context: HostContext) -> None:
    directory = _safe_store()
    opened = os.fstat(context.directory_fd)
    binary = _safe_regular(ENCRYPTOR)
    if (_identity(_safe_regular(HOST_KEY, (0o400, 0o600))) != context.key_identity
            or _identity(binary) != context.binary_identity or not binary.st_mode & stat.S_IXUSR
            or (directory.st_dev, directory.st_ino) != context.directory_identity
            or (opened.st_dev, opened.st_ino) != context.directory_identity
            or not stat.S_ISDIR(opened.st_mode) or opened.st_uid != ROOT_UID
            or opened.st_gid != ROOT_GID or stat.S_IMODE(opened.st_mode) != 0o700):
        raise SealError("SEAL_INPUT_METADATA_CHANGED")
    _destination_absent(context.directory_fd)


def _publish(context: HostContext, ciphertext: bytes) -> None:
    """Write only ciphertext, then atomically link without replacing any file."""
    temporary = None
    fd = None
    try:
        _destination_absent(context.directory_fd)
        # Randomness is used only for a temporary filename, never a password.
        temporary = ".gpt02-sealed-" + uuid.uuid4().hex
        fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC,
                     0o600, dir_fd=context.directory_fd)
        view = memoryview(ciphertext)
        while view:
            count = os.write(fd, view)
            if count <= 0:
                raise SealError("SEAL_PUBLICATION_FAILED")
            view = view[count:]
        os.fsync(fd)
        meta = os.fstat(fd)
        if (not stat.S_ISREG(meta.st_mode) or meta.st_uid != ROOT_UID or meta.st_gid != ROOT_GID
                or stat.S_IMODE(meta.st_mode) != 0o600 or meta.st_nlink != 1
                or meta.st_size != len(ciphertext)):
            raise SealError("SEAL_PUBLICATION_FAILED")
        try:
            os.link(temporary, DESTINATION_NAME, src_dir_fd=context.directory_fd,
                    dst_dir_fd=context.directory_fd, follow_symlinks=False)
        except FileExistsError:
            raise SealError("SEAL_DESTINATION_EXISTS") from None
        os.unlink(temporary, dir_fd=context.directory_fd)
        temporary = None
        os.fsync(context.directory_fd)
        final = os.stat(DESTINATION_NAME, dir_fd=context.directory_fd, follow_symlinks=False)
        if _identity(final)[:5] != _identity(meta)[:5] or final.st_nlink != 1:
            raise SealError("SEAL_PUBLICATION_FAILED")
    finally:
        if fd is not None:
            os.close(fd)
        if temporary is not None:
            try:
                os.unlink(temporary, dir_fd=context.directory_fd)
            except FileNotFoundError:
                pass


def _emit(record: dict, stream) -> bool:
    try:
        print(json.dumps(record), file=stream)
        return True
    except BaseException:
        # A closed terminal must not expose a chained, unredacted exception.
        return False


def main() -> int:
    context = None
    try:
        if len(sys.argv) != 1:
            raise SealError("SEAL_ARGUMENTS_DENIED")
        context = _prepare_host()
        password = _read_password()
        payload = _payload(password)
        del password
        _recheck_inputs(context)
        ciphertext = _encrypt(payload)
        del payload
        _recheck_inputs(context)
        _publish(context, ciphertext)
        emitted = _emit({
            "stage": "RESULT_VERIFIED", "scope": "MANUAL_CREDENTIAL_FILE_SEALED",
            "environment": "DEV", "maintenanceOnly": True,
            "credentialName": CREDENTIAL_NAME, "destination": str(STORE / DESTINATION_NAME),
            "ciphertextBytes": len(ciphertext), "databasePasswordMatchVerified": False,
            "databaseContacted": False, "loginChanged": False, "serviceStarted": False,
            "timerChanged": False, "authorizationGranted": False, "signingPermitted": False,
            "dispatchPermitted": False, "releaseDecision": "NO_GO",
        }, sys.stdout)
        return 0 if emitted else 3
    except BaseException as error:
        # Never expose raw exception strings/tracebacks, encryptor stderr,
        # password contents, JSON payloads, ciphertext or host-key material.
        code = (str(error) if isinstance(error, SealError) and str(error) in SAFE_CODES else
                "SEAL_CANCELLED" if isinstance(error, (KeyboardInterrupt, EOFError)) else
                "SEAL_FAILED_REDACTED")
        _emit({"stage": "FAILED", "reason": code, "maintenanceOnly": True,
               "databasePasswordMatchVerified": False, "authorizationGranted": False,
               "signingPermitted": False, "dispatchPermitted": False,
               "releaseDecision": "NO_GO"}, sys.stderr)
        return 3
    finally:
        if context is not None:
            try:
                os.close(context.directory_fd)
            except OSError:
                pass


if __name__ == "__main__":
    raise SystemExit(main())
