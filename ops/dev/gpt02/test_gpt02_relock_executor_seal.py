"""Synthetic tests only: never run the human entrypoint on real host inputs.

Encryption is replaced with an opaque fixture, or Popen is replaced by local
pipe objects. All filesystem mutations use TemporaryDirectory. No real
systemd-creds, host key, credential store, password or database is accessed.
"""

from contextlib import ExitStack, contextmanager, redirect_stderr, redirect_stdout
import base64
import importlib.util
import io
import json
import os
from pathlib import Path
import stat
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch
import warnings


SOURCE = Path(__file__).with_name("gpt02_relock_executor_seal.MANUAL.py")
SPEC = importlib.util.spec_from_file_location("gpt02_manual_sealer_test_subject", SOURCE)
sealer = importlib.util.module_from_spec(SPEC)
sys.modules[SPEC.name] = sealer
SPEC.loader.exec_module(sealer)
PASSWORD = "SYNTHETIC_ONLY_" * 5
CIPHERTEXT = base64.b64encode(b"OPAQUE_SYNTHETIC_CIPHERTEXT_" * 8) + b"\n"


@contextmanager
def fixture():
    with tempfile.TemporaryDirectory(prefix="gpt02-sealer-unit-") as name, ExitStack() as stack:
        root = Path(name)
        store = root / "store"
        store.mkdir(mode=0o700)
        key = root / "synthetic-host-key"
        key.write_bytes(b"NOT_A_REAL_HOST_KEY")
        key.chmod(0o400)
        binary = root / "synthetic-encryptor-not-executed"
        binary.write_bytes(b"THIS FILE IS NEVER EXECUTED")
        binary.chmod(0o700)
        for attr, value in (("ROOT_UID", os.geteuid()), ("ROOT_GID", os.getegid()),
                            ("STORE", store), ("HOST_KEY", key), ("ENCRYPTOR", binary)):
            stack.enter_context(patch.object(sealer, attr, value))
        # /tmp intentionally cannot pass the production root-only ancestry
        # policy. Test that policy separately; isolate all other actual I/O here.
        stack.enter_context(patch.object(sealer, "_safe_parents"))
        stack.enter_context(patch.object(sealer, "_require_human_tty"))
        stack.enter_context(patch.object(sealer, "_disable_core_dumps"))
        stack.enter_context(patch.object(sealer.os, "uname", return_value=SimpleNamespace(nodename=sealer.HOST_NAME)))
        stack.enter_context(patch.object(sealer.sys, "argv", [str(SOURCE)]))
        # Production sets umask; a test must restore the runner's original mask.
        previous_mask = os.umask(0o077)
        os.umask(previous_mask)
        try:
            yield SimpleNamespace(store=store, key=key, binary=binary,
                                  destination=store / sealer.DESTINATION_NAME)
        finally:
            os.umask(previous_mask)


def run_main():
    output, error = io.StringIO(), io.StringIO()
    with redirect_stdout(output), redirect_stderr(error):
        code = sealer.main()
    return code, output.getvalue(), error.getvalue()


class ManualSealerTests(unittest.TestCase):
    def test_arguments_are_rejected_before_root_tty_or_prompt(self):
        with patch.object(sealer.sys, "argv", [str(SOURCE), "SECRET_ARGUMENT"]), \
                patch.object(sealer, "_prepare_host") as prepare, \
                patch.object(sealer.getpass, "getpass") as prompt:
            code, output, error = run_main()
        self.assertEqual(code, 3)
        self.assertEqual(output, "")
        self.assertEqual(json.loads(error)["reason"], "SEAL_ARGUMENTS_DENIED")
        self.assertNotIn("SECRET_ARGUMENT", error)
        prepare.assert_not_called()
        prompt.assert_not_called()

    def test_nonroot_or_missing_tty_refuses_before_prompt_or_host_paths(self):
        for uid, expected in ((12345, "SEAL_ROOT_REQUIRED"), (0, "SEAL_HUMAN_TTY_REQUIRED")):
            with self.subTest(uid=uid), patch.object(sealer.sys, "argv", [str(SOURCE)]), \
                    patch.object(sealer.os, "geteuid", return_value=uid), \
                    patch.object(sealer.os, "getegid", return_value=0), \
                    patch.object(sealer, "_safe_regular") as metadata, \
                    patch.object(sealer.getpass, "getpass") as prompt:
                code, output, error = run_main()  # StringIO is deliberately not a TTY.
                self.assertEqual(code, 3)
                self.assertEqual(output, "")
                self.assertEqual(json.loads(error)["reason"], expected)
                prompt.assert_not_called()
                metadata.assert_not_called()

    def test_controlling_tty_must_be_foreground(self):
        terminal = Mock()
        terminal.isatty.return_value = True
        terminal.fileno.return_value = 0
        with patch.object(sealer.sys, "stdin", terminal), patch.object(sealer.sys, "stdout", terminal), \
                patch.object(sealer.sys, "stderr", terminal), patch.object(sealer.os, "open", return_value=91), \
                patch.object(sealer.os, "close") as close, patch.object(sealer.os, "isatty", return_value=True), \
                patch.object(sealer.os, "getpgrp", return_value=10), \
                patch.object(sealer.os, "tcgetpgrp", return_value=11):
            with self.assertRaisesRegex(sealer.SealError, "SEAL_HUMAN_TTY_REQUIRED"):
                sealer._require_human_tty()
            close.assert_called_once_with(91)

    def test_core_protection_uses_zero_limit_and_nondumpable_without_real_calls(self):
        libc = Mock()
        libc.prctl.return_value = 0
        with patch.object(sealer.resource, "setrlimit") as limit, \
                patch.object(sealer.ctypes, "CDLL", return_value=libc):
            sealer._disable_core_dumps()
        limit.assert_called_once_with(sealer.resource.RLIMIT_CORE, (0, 0))
        libc.prctl.assert_called_once_with(4, 0, 0, 0, 0)

    def test_password_contract_and_exact_seven_fixed_fields(self):
        for value in ("A" * 45, "Z" * 256, " \"\\" + "A" * 45):
            decoded = json.loads(sealer._payload(value))
            self.assertEqual(decoded["password"], value)
            self.assertEqual(set(decoded), {"database", "host", "password", "port", "projectRef", "sslMode", "user"})
            self.assertEqual({k: v for k, v in decoded.items() if k != "password"}, sealer.FIXED_FIELDS)
        for value in ("A" * 44, "A" * 257, "A" * 50 + "\n", "A" * 50 + "\r",
                      "A" * 50 + "\x00", "A" * 50 + "\t", "A" * 50 + "é"):
            with self.subTest(length=len(value)), self.assertRaisesRegex(sealer.SealError, "FORMAT_INVALID"):
                sealer._payload(value)

    def test_password_mismatch_and_nonhidden_fallback_never_encrypt(self):
        for answers, expected in (([PASSWORD, PASSWORD + "X"], "SEAL_PASSWORD_MISMATCH"),
                                  (["short"], "SEAL_PASSWORD_FORMAT_INVALID")):
            with fixture(), patch.object(sealer.getpass, "getpass", side_effect=answers), \
                    patch.object(sealer, "_encrypt") as encrypt:
                code, output, error = run_main()
                self.assertEqual(code, 3)
                self.assertEqual(output, "")
                self.assertEqual(json.loads(error)["reason"], expected)
                self.assertNotIn(PASSWORD, error)
                encrypt.assert_not_called()
        def fallback(*args, **kwargs):
            warnings.warn("SYNTHETIC_PRIVATE_WARNING", sealer.getpass.GetPassWarning)
        with patch.object(sealer.getpass, "getpass", side_effect=fallback):
            with self.assertRaisesRegex(sealer.SealError, "SEAL_HIDDEN_PROMPT_REQUIRED"):
                sealer._read_password()

    def test_missing_unsafe_or_symlink_host_key_refuses_before_prompt(self):
        for kind in ("missing", "public", "symlink"):
            with self.subTest(kind=kind), fixture() as f, \
                    patch.object(sealer.getpass, "getpass") as prompt, \
                    patch.object(sealer, "_encrypt") as encrypt:
                if kind == "missing":
                    f.key.unlink()
                elif kind == "public":
                    f.key.chmod(0o644)
                else:
                    f.key.unlink()
                    f.key.symlink_to(f.key.parent / "nonexistent")
                code, output, error = run_main()
                self.assertEqual(code, 3)
                self.assertEqual(output, "")
                self.assertEqual(json.loads(error)["reason"], "SEAL_EXISTING_HOST_KEY_REQUIRED")
                prompt.assert_not_called()
                encrypt.assert_not_called()

    def test_existing_file_and_broken_symlink_are_never_overwritten(self):
        for symlink in (False, True):
            with self.subTest(symlink=symlink), fixture() as f, \
                    patch.object(sealer.getpass, "getpass") as prompt:
                if symlink:
                    f.destination.symlink_to(f.store / "absent")
                else:
                    f.destination.write_bytes(b"EXISTING_CIPHERTEXT")
                code, output, error = run_main()
                self.assertEqual(code, 3)
                self.assertEqual(output, "")
                self.assertEqual(json.loads(error)["reason"], "SEAL_DESTINATION_EXISTS")
                prompt.assert_not_called()
                self.assertTrue(f.destination.is_symlink() if symlink else f.destination.read_bytes() == b"EXISTING_CIPHERTEXT")

    def test_prompt_time_store_or_binary_or_key_drift_denies_before_encrypt(self):
        for kind in ("store", "binary", "key"):
            with self.subTest(kind=kind), fixture() as f, patch.object(sealer, "_encrypt") as encrypt:
                count = 0
                def prompt(*args, **kwargs):
                    nonlocal count
                    count += 1
                    if count == 2:
                        if kind == "store":
                            f.store.chmod(0o777)
                        elif kind == "binary":
                            f.binary.write_bytes(b"CHANGED_SYNTHETIC_BINARY")
                        else:
                            f.key.chmod(0o600)
                    return PASSWORD
                with patch.object(sealer.getpass, "getpass", side_effect=prompt):
                    code, output, error = run_main()
                self.assertEqual(code, 3)
                self.assertEqual(output, "")
                self.assertFalse(f.destination.exists())
                encrypt.assert_not_called()

    def test_success_writes_only_ciphertext_and_does_not_claim_database_match(self):
        seen = []
        with fixture() as f, patch.dict(os.environ, {"SEAL_PASSWORD": "IGNORED_ENV_SECRET"}), \
                patch.object(sealer.getpass, "getpass", side_effect=[PASSWORD, PASSWORD]), \
                patch.object(sealer, "_encrypt", side_effect=lambda payload: seen.append(json.loads(payload)) or CIPHERTEXT), \
                patch.object(sealer.os, "open", wraps=os.open) as opens:
            before_key = f.key.stat()
            code, output, error = run_main()
            self.assertEqual(code, 0)
            self.assertEqual(error, "")
            result = json.loads(output)
            self.assertEqual(result["stage"], "RESULT_VERIFIED")
            self.assertEqual(result["scope"], "MANUAL_CREDENTIAL_FILE_SEALED")
            for key in ("databasePasswordMatchVerified", "databaseContacted", "loginChanged", "serviceStarted",
                        "timerChanged", "authorizationGranted", "signingPermitted", "dispatchPermitted"):
                self.assertIs(result[key], False)
            self.assertEqual(result["releaseDecision"], "NO_GO")
            self.assertEqual(seen[0]["password"], PASSWORD)
            self.assertEqual(f.destination.read_bytes(), CIPHERTEXT)
            self.assertEqual(list(f.store.iterdir()), [f.destination])
            self.assertEqual(stat.S_IMODE(f.destination.stat().st_mode), 0o600)
            self.assertEqual(f.destination.stat().st_nlink, 1)
            self.assertEqual(f.key.stat(), before_key)
            self.assertNotIn(f.key, [call.args[0] for call in opens.call_args_list])
            self.assertNotIn(PASSWORD, output)
            self.assertNotIn("IGNORED_ENV_SECRET", output)

    def test_publication_race_keeps_winner_and_removes_only_temporary_ciphertext(self):
        with fixture() as f, patch.object(sealer.getpass, "getpass", side_effect=[PASSWORD, PASSWORD]), \
                patch.object(sealer, "_encrypt", return_value=CIPHERTEXT):
            def collision(*args, **kwargs):
                f.destination.write_bytes(b"OTHER_CIPHERTEXT")
                raise FileExistsError("PRIVATE_COLLISION_DETAIL")
            with patch.object(sealer.os, "link", side_effect=collision):
                code, output, error = run_main()
            self.assertEqual(code, 3)
            self.assertEqual(output, "")
            self.assertEqual(json.loads(error)["reason"], "SEAL_DESTINATION_EXISTS")
            self.assertEqual(f.destination.read_bytes(), b"OTHER_CIPHERTEXT")
            self.assertEqual(list(f.store.iterdir()), [f.destination])
            self.assertNotIn("PRIVATE_COLLISION_DETAIL", error)

    def test_raw_errors_are_redacted_without_any_disk_publication(self):
        with fixture() as f, patch.object(sealer.getpass, "getpass", side_effect=[PASSWORD, PASSWORD]), \
                patch.object(sealer, "_encrypt", side_effect=RuntimeError("PRIVATE_ERROR_" + PASSWORD)):
            code, output, error = run_main()
            self.assertEqual(code, 3)
            self.assertEqual(output, "")
            self.assertEqual(json.loads(error)["reason"], "SEAL_FAILED_REDACTED")
            self.assertNotIn(PASSWORD, error)
            self.assertNotIn("Traceback", error)
            self.assertEqual(list(f.store.iterdir()), [])

    def test_parent_policy_rejects_symlink_nonroot_and_writable_ancestor(self):
        good = SimpleNamespace(st_mode=stat.S_IFDIR | 0o755, st_uid=0, st_gid=0)
        for bad in (SimpleNamespace(st_mode=stat.S_IFLNK | 0o777, st_uid=0, st_gid=0),
                    SimpleNamespace(st_mode=stat.S_IFDIR | 0o755, st_uid=123, st_gid=0),
                    SimpleNamespace(st_mode=stat.S_IFDIR | 0o777, st_uid=0, st_gid=0)):
            with patch.object(Path, "lstat", return_value=bad):
                with self.assertRaisesRegex(sealer.SealError, "SEAL_UNSAFE_PATH"):
                    sealer._safe_parents(Path("/trusted/store/credential"))
        with patch.object(Path, "lstat", return_value=good):
            sealer._safe_parents(Path("/trusted/store/credential"))

    def test_broken_diagnostic_stream_cannot_expose_chained_private_exception(self):
        with fixture(), patch.object(sealer.getpass, "getpass", side_effect=RuntimeError("PRIVATE_" + PASSWORD)), \
                patch("builtins.print", side_effect=BrokenPipeError("SYNTHETIC_CLOSED_TERMINAL")):
            self.assertEqual(sealer.main(), 3)

    def test_fixed_encrypt_call_uses_stdin_minimal_env_and_no_real_subprocess(self):
        class Input(io.BytesIO):
            def close(self):
                if not self.closed:
                    self.saved = self.getvalue()
                super().close()
        read_fd, write_fd = os.pipe()
        os.write(write_fd, CIPHERTEXT)
        os.close(write_fd)
        fake = SimpleNamespace(stdin=Input(), stdout=os.fdopen(read_fd, "rb", buffering=0),
                               wait=Mock(return_value=0), poll=Mock(return_value=0), kill=Mock())
        payload = sealer._payload(PASSWORD)
        with patch.object(sealer.subprocess, "Popen", return_value=fake) as popen:
            self.assertEqual(sealer._encrypt(payload), CIPHERTEXT)
        args, kwargs = popen.call_args
        self.assertEqual(args[0], ("/usr/bin/systemd-creds", "encrypt", "--with-key=host",
                                  "--name=relock-executor-dsn", "-", "-"))
        self.assertEqual(fake.stdin.saved, payload)
        self.assertEqual(kwargs["env"], sealer.CHILD_ENVIRONMENT)
        self.assertNotIn("LD_PRELOAD", kwargs["env"])
        self.assertIs(kwargs["shell"], False)
        self.assertEqual(kwargs["stderr"], sealer.subprocess.DEVNULL)
        self.assertNotIn(PASSWORD, repr(args))

    def test_encryptor_rejects_invalid_ciphertext_without_real_subprocess(self):
        payload = sealer._payload(PASSWORD)
        for data in (b"not-base64!", base64.b64encode(payload), b""):
            with self.subTest(length=len(data)):
                read_fd, write_fd = os.pipe()
                os.write(write_fd, data)
                os.close(write_fd)
                fake = SimpleNamespace(stdin=io.BytesIO(), stdout=os.fdopen(read_fd, "rb", buffering=0),
                                       wait=Mock(return_value=0), poll=Mock(return_value=0), kill=Mock())
                with patch.object(sealer.subprocess, "Popen", return_value=fake):
                    with self.assertRaises(sealer.SealError) as caught:
                        sealer._encrypt(payload)
                self.assertIn(str(caught.exception), ("SEAL_ENCRYPTION_FAILED", "SEAL_CIPHERTEXT_INVALID"))
                self.assertNotIn(PASSWORD, str(caught.exception))

    def test_encryptor_timeout_kills_fake_child_without_waiting_or_running_it(self):
        read_fd, write_fd = os.pipe()
        os.close(write_fd)
        fake = SimpleNamespace(stdin=io.BytesIO(), stdout=os.fdopen(read_fd, "rb", buffering=0),
                               wait=Mock(return_value=0), poll=Mock(return_value=None), kill=Mock())
        selector = Mock()
        selector.select.return_value = []
        manager = Mock()
        manager.__enter__ = Mock(return_value=selector)
        manager.__exit__ = Mock(return_value=False)
        with patch.object(sealer.subprocess, "Popen", return_value=fake), \
                patch.object(sealer.selectors, "DefaultSelector", return_value=manager):
            with self.assertRaisesRegex(sealer.SealError, "SEAL_ENCRYPTION_TIMEOUT"):
                sealer._encrypt(sealer._payload(PASSWORD))
        fake.kill.assert_called_once()
        fake.wait.assert_called_with(timeout=2)


if __name__ == "__main__":
    unittest.main()
