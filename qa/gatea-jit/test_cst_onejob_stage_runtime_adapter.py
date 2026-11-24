"""Isolated tests: synthetic trust bytes, mock DB, no real network or keys."""
import base64
from contextlib import contextmanager
from datetime import timedelta
from hashlib import sha256
import json
import threading
import unittest
from unittest.mock import patch

from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

import cst_onejob_preapproval_stage_broker as broker
import cst_onejob_stage_runtime_adapter as adapter
from cst_onejob_stage_relock_controller import NOLOGIN_QUERY, ROLE_QUERY
from test_cst_onejob_stage_jit_open_controller import FakeAdmin


class RuntimeTests(unittest.TestCase):
    def setUp(self):
        # Fail loudly if a future regression tries a real network connection.
        self.net = patch("socket.socket", side_effect=AssertionError("NETWORK_FORBIDDEN"))
        self.net.start()
        self.addCleanup(self.net.stop)
        self.db = FakeAdmin()
        self.lock = threading.Lock()
        self.nonces = set()
        self.calls = 0
        self.covered = True
        self.guard_error = False
        self.stage_error = False
        self.key = Ed25519PrivateKey.generate()  # ephemeral fixture, never persisted
        public = self.key.public_key()
        self.pub = public.public_bytes(serialization.Encoding.PEM,
                                      serialization.PublicFormat.SubjectPublicKeyInfo)
        self.pin = sha256(public.public_bytes(serialization.Encoding.DER,
                          serialization.PublicFormat.SubjectPublicKeyInfo)).hexdigest()
        stamp = lambda d: d.isoformat(timespec="milliseconds").replace("+00:00", "Z")
        self.manifest = dict(zip(broker.FIELDS, (
            1, "PREAPPROVAL_STAGE_ONLY", broker.PROJECT, "1", "a" * 40,
            "cst_team_model_pilot_stage_login", "8.8.8.8", broker.HOST,
            broker.PORT, broker.SOCKET_PATH, 1001, 1001, 1002, 1001, 1234,
            stamp(self.db.db_now), stamp(self.db.db_now + timedelta(minutes=5)),
            "e" * 32)))
        # Only OS trust-file custody is mocked; real scope/signature/pin/time
        # verifier executes. No filesystem credential or private key reads.
        self.reader = patch.object(broker, "read_regular", side_effect=self.read_fixture)
        self.reader.start()
        self.addCleanup(self.reader.stop)

    def read_fixture(self, path, *_):
        if path == "fixture-public":
            return self.pub
        if path != "fixture-envelope":
            raise FileNotFoundError("SYNTHETIC_MISSING_PERMIT")
        raw = json.dumps(self.manifest, separators=(",", ":"), ensure_ascii=False).encode()
        return json.dumps({"manifest": self.manifest,
                           "signatureBase64": base64.b64encode(self.key.sign(raw)).decode()}).encode()

    @contextmanager
    def exclusive(self):
        if not self.lock.acquire(blocking=False):
            raise RuntimeError("SYNTHETIC_COMPETING_LAUNCH")
        try:
            yield
        finally:
            self.lock.release()

    @contextmanager
    def guard(self):
        self.assertTrue(self.lock.locked())
        yield self.covered
        if self.guard_error:
            raise RuntimeError("SYNTHETIC_GUARD_CLEANUP_FAILED")

    def reserve(self, project, nonce, source, deadline):
        self.assertTrue(self.lock.locked())
        if nonce in self.nonces:
            return False
        self.nonces.add(nonce)
        return True

    def stage(self):
        self.assertTrue(self.lock.locked())
        self.assertEqual(self.db.enabled, 1)
        self.calls += 1
        self.db.sessions = 1
        if self.stage_error:
            raise ValueError("SYNTHETIC_STAGE_FAILED")

    def runtime(self, **changes):
        args = dict(query=self.db.query, stage_once=self.stage,
                    reserve_nonce=self.reserve, acquire_single_flight=self.exclusive,
                    recovery_guard=self.guard, envelope_path="fixture-envelope",
                    public_key_path="fixture-public", approved_public_pin=self.pin,
                    approved_source_sha="a" * 40)
        args.update(changes)
        return adapter.StageRuntime(**args)

    def assert_no_open(self):
        self.assertEqual(self.calls, 0)
        self.assertFalse(any("LOGIN VALID UNTIL" in sql for sql in self.db.commands))
        self.assertEqual(self.nonces, set())

    def test_real_verifier_one_stage_relock_and_nonce_replay_denied(self):
        runtime = self.runtime()
        result = runtime.run()
        self.assertEqual(result["releaseDecision"], "NO_GO")
        self.assertFalse(result["operationalPermission"])
        self.assertEqual((self.db.enabled, self.db.sessions), (0, 0))
        with self.assertRaisesRegex(RuntimeError, "NONCE_ALREADY_RESERVED"):
            runtime.run()
        self.assertEqual(self.calls, 1)

    def test_missing_mismatched_expired_permits_have_no_authority(self):
        for changes in ({"envelope_path": "missing"},
                        {"approved_source_sha": "b" * 40},
                        {"approved_public_pin": "b" * 64}):
            with self.subTest(changes=changes), self.assertRaises(Exception):
                self.runtime(**changes).run()
            self.assert_no_open()
        self.db.db_now += timedelta(minutes=6)
        with self.assertRaisesRegex(RuntimeError, "TEN_MINUTE_LEASE"):
            self.runtime().run()
        self.assert_no_open()

    def test_tampered_signature_denied(self):
        original = self.read_fixture("fixture-envelope")
        envelope = json.loads(original)
        envelope["manifest"]["nonce"] = "f" * 32
        with patch.object(broker, "read_regular", side_effect=lambda path, *_:
                          self.pub if path == "fixture-public" else json.dumps(envelope).encode()):
            with self.assertRaisesRegex(RuntimeError, "SIGNATURE_DENIED"):
                self.runtime().run()
        self.assert_no_open()

    def test_missing_or_uncertain_crash_coverage_denies(self):
        with self.assertRaisesRegex(adapter.RuntimeDenied, "CAPABILITIES_REQUIRED"):
            self.runtime(recovery_guard=None)
        for value in (None, False, 1, "ready"):
            self.covered = value
            with self.assertRaisesRegex(adapter.RuntimeDenied, "COVERAGE_UNCONFIRMED"):
                self.runtime().run()
        self.assert_no_open()

    def test_suppressing_guard_cannot_hide_stage_or_cleanup_failure(self):
        @contextmanager
        def suppressing():
            try:
                yield True
            except Exception:
                pass
        self.stage_error = True
        with self.assertRaisesRegex(adapter.RuntimeDenied, "SUPPRESSED_FAILURE"):
            self.runtime(recovery_guard=suppressing).run()
        self.assertEqual(self.db.enabled, 0)

    def test_suppressing_lock_cannot_hide_recovery_failure(self):
        @contextmanager
        def suppressing():
            try:
                yield
            except Exception:
                pass
        def query(sql):
            raise OSError("SYNTHETIC_DB_UNAVAILABLE")
        with self.assertRaisesRegex(adapter.RuntimeDenied, "RECOVERY_UNCONFIRMED"):
            self.runtime(query=query, acquire_single_flight=suppressing).recover()

    def test_stage_exception_relocks(self):
        self.stage_error = True
        with self.assertRaisesRegex(ValueError, "STAGE_FAILED"):
            self.runtime().run()
        self.assertEqual((self.db.enabled, self.db.sessions), (0, 0))

    def test_uncertain_open_ack_relocks_without_stage(self):
        def query(sql):
            result = self.db.query(sql)
            if "LOGIN VALID UNTIL" in sql:
                raise OSError("SYNTHETIC_ACK_LOST")
            return result
        with self.assertRaisesRegex(OSError, "ACK_LOST"):
            self.runtime(query=query).run()
        self.assertEqual(self.calls, 0)
        self.assertEqual((self.db.enabled, self.db.sessions), (0, 0))
        self.assertEqual(len(self.nonces), 1)

    def test_uncertain_catalog_does_not_open(self):
        def query(sql):
            return [] if sql == ROLE_QUERY else self.db.query(sql)
        with self.assertRaises(RuntimeError):
            self.runtime(query=query).run()
        self.assert_no_open()

    def test_cleanup_failure_never_success_and_recovery_retries(self):
        failing = True
        def query(sql):
            if failing and sql == NOLOGIN_QUERY:
                raise OSError("SYNTHETIC_RELOCK_FAILED")
            return self.db.query(sql)
        runtime = self.runtime(query=query)
        with self.assertRaisesRegex(OSError, "RELOCK_FAILED"):
            runtime.run()
        with self.assertRaisesRegex(OSError, "RELOCK_FAILED"):
            runtime.recover()
        failing = False
        runtime.recover()
        runtime.recover()
        self.assertEqual((self.db.enabled, self.db.sessions), (0, 0))
        self.assertEqual(self.calls, 1)

    def test_guard_cleanup_failure_never_success(self):
        self.guard_error = True
        with self.assertRaisesRegex(RuntimeError, "GUARD_CLEANUP_FAILED"):
            self.runtime().run()
        self.assertEqual((self.db.enabled, self.db.sessions), (0, 0))

    def test_fresh_instance_recovers_orphan_without_permit_or_replay(self):
        # Model persisted DB state left by a killed worker, NOT proof of SIGKILL.
        self.db.enabled = 1
        self.db.sessions = 1
        runtime = self.runtime(envelope_path="missing")
        for _ in range(3):
            result = runtime.recover()
            self.assertEqual(result["status"], "SOURCE_ONLY_RECOVERED")
        self.assert_no_open()
        self.assertEqual((self.db.enabled, self.db.sessions), (0, 0))

    def test_competing_launch_and_recovery_cannot_interrupt_active_stage(self):
        competing = self.runtime()
        def stage():
            self.stage()
            for action in (competing.run, competing.recover):
                with self.assertRaisesRegex(RuntimeError, "COMPETING_LAUNCH"):
                    action()
            self.assertEqual(self.db.enabled, 1)
        self.runtime(stage_once=stage).run()
        self.assertEqual(self.calls, 1)
        self.assertEqual((self.db.enabled, self.db.sessions), (0, 0))

    def test_reservation_exception_is_not_replayed(self):
        def reserve(*args):
            self.reserve(*args)
            raise OSError("SYNTHETIC_RESERVATION_ACK_LOST")
        with self.assertRaisesRegex(OSError, "RESERVATION_ACK_LOST"):
            self.runtime(reserve_nonce=reserve).run()
        with self.assertRaisesRegex(RuntimeError, "NONCE_ALREADY_RESERVED"):
            self.runtime().run()
        self.assertEqual(self.calls, 0)
        self.assertFalse(any("LOGIN VALID UNTIL" in sql for sql in self.db.commands))


if __name__ == "__main__":
    unittest.main(verbosity=2)
