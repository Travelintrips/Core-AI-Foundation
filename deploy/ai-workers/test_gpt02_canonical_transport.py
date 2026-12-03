"""Offline canonical-intent transport checks. No worker entrypoint or live TLS calls."""
import base64
import contextlib
import fcntl
import importlib.util
import json
import os
from email.message import Message
from pathlib import Path
import ssl
import tempfile
import unittest
from unittest.mock import MagicMock, patch


def load_worker():
    spec = importlib.util.spec_from_file_location("canonical_transport_subject", Path(__file__).with_name("external-agent-supervisor.py"))
    module = importlib.util.module_from_spec(spec)
    # Import never inherits a real token, URL, or consumer state directory.
    with patch.dict(os.environ, {
        "AI_CORE_EXTERNAL_AGENT_CLIENT_ID": "unit-test-worker",
        "AI_CORE_EXTERNAL_AGENT_RUNTIME": "openclaw",
    }, clear=True):
        spec.loader.exec_module(module)
    return module


s = load_worker()
INTENT_ID = "11111111-2222-4333-8444-555555555555"
OTHER_ID = "aaaaaaaa-2222-4333-8444-555555555555"
CLAIM_ID = "bbbbbbbb-2222-4333-8444-555555555555"


def nonce(number=0):
    return base64.urlsafe_b64encode(number.to_bytes(32, "big")).decode("ascii").rstrip("=")


def intent():
    return {"intentId": INTENT_ID, "nonce": nonce(), "digest": "a" * 64}


def verified_reply(packet=None):
    packet = packet or intent()
    return {
        "state": "CANONICAL_PUBLICATION_VERIFIED", "intentId": packet["intentId"],
        "claimId": CLAIM_ID, "digest": packet["digest"], "canonicalReadbackVerified": True,
        "readerE2eVerified": False, "dbaReceiptPublished": False,
        "signingPermitted": False, "dispatchPermitted": False,
    }


def response(status, payload=None, *, raw=None, content_type="application/json", cache_control="no-store"):
    result = MagicMock()
    result.status = status
    result.headers = Message()
    result.headers["Content-Type"] = content_type
    if cache_control is not None:
        result.headers["Cache-Control"] = cache_control
    result.read.return_value = raw if raw is not None else json.dumps(payload).encode("ascii") if payload is not None else b""
    return result


class CanonicalTransportTests(unittest.TestCase):
    def setUp(self):
        self.stack = contextlib.ExitStack()
        self.addCleanup(self.stack.close)
        self.stack.enter_context(patch.dict(os.environ, {}, clear=True))
        self.stack.enter_context(patch.multiple(s, API_BASE="http://core-ai-dev:3000/api",
            CLIENT_ID="openclaw-vps-main", STATE_DIR="/var/lib/consumer-state",
            RUNTIME="openclaw", TOKEN="synthetic-installed-identity"))
        self.stack.enter_context(patch.object(s.socket, "create_connection",
            side_effect=AssertionError("Live network forbidden in this test")))
        self.directory = self.stack.enter_context(tempfile.TemporaryDirectory())
        self.owner = (os.geteuid(), os.getegid())
        self.actual_reserve = s.reserve_canonical_attempt

    def reserve(self, intent_id, public_nonce):
        return self.actual_reserve(intent_id, public_nonce, state_dir=self.directory, owner=self.owner)

    def ledger_path(self):
        return Path(self.directory) / "gpt02-canonical-publication" / "attempts.json"

    def enabled(self):
        self.stack.enter_context(patch.object(s, "canonical_publication_enabled", return_value=True))
        return self.stack.enter_context(patch.object(s, "reserve_canonical_attempt", side_effect=self.reserve))

    def test_default_off_and_exact_opt_in(self):
        transport = MagicMock()
        reserve = MagicMock()
        with patch.object(s, "reserve_canonical_attempt", reserve):
            for value in (None, "", "false", "TRUE", "1"):
                with self.subTest(value=value):
                    os.environ.pop("GPT02_DEV_CANONICAL_PUBLICATION_ENABLED", None)
                    if value is not None:
                        os.environ["GPT02_DEV_CANONICAL_PUBLICATION_ENABLED"] = value
                    self.assertEqual(s.canonical_publication_once(transport), "DISABLED")
            transport.assert_not_called()
            reserve.assert_not_called()
        os.environ["GPT02_DEV_CANONICAL_PUBLICATION_ENABLED"] = "true"
        self.assertTrue(s.canonical_publication_enabled())
        self.assertFalse(s.custody_handoff_enabled())

    def test_flag_cannot_enable_prod_or_another_worker(self):
        os.environ["GPT02_DEV_CANONICAL_PUBLICATION_ENABLED"] = "true"
        for key, value in (
            ("API_BASE", "https://aicore.cstlogistic.co.id/api"),
            ("API_BASE", "https://dev.cstlogistic.co.id.attacker.invalid/api"),
            ("CLIENT_ID", "another-worker"), ("STATE_DIR", "/tmp/other"),
            ("RUNTIME", "openhands"), ("TOKEN", ""),
        ):
            with self.subTest(key=key), patch.object(s, key, value):
                self.assertFalse(s.canonical_publication_enabled())
        with patch.object(s, "API_BASE", "https://dev.cstlogistic.co.id/api"):
            self.assertTrue(s.canonical_publication_enabled())

    def test_get_uses_only_fixed_https_host_path_and_existing_identity(self):
        with patch.object(s.http.client, "HTTPSConnection") as factory:
            conn = factory.return_value
            conn.getresponse.return_value = response(200, intent())
            self.assertEqual(s.canonical_publication_http(), (200, intent()))
            self.assertEqual(factory.call_args.args, ("dev.cstlogistic.co.id",))
            context = factory.call_args.kwargs["context"]
            self.assertTrue(context.check_hostname)
            self.assertEqual(context.verify_mode, ssl.CERT_REQUIRED)
            args, kwargs = conn.request.call_args
            self.assertEqual(args, ("GET", "/api/gpt02-reader-custody/canonical-publication/pending"))
            self.assertEqual(set(kwargs), {"headers"})
            self.assertEqual(kwargs["headers"], {
                "Authorization": "Bearer synthetic-installed-identity",
                "Accept": "application/json", "Cache-Control": "no-store",
            })
            conn.close.assert_called_once()

    def test_post_is_exact_public_triple_and_reuses_public_ca_validation(self):
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
        with patch.object(s, "custody_publisher_tls_context", return_value=context) as ca, \
                patch.object(s, "CanonicalPublisherConnection") as factory:
            conn = factory.return_value
            conn.getresponse.return_value = response(201, verified_reply())
            self.assertEqual(s.canonical_publication_http(publish=True, intent=intent()), (201, verified_reply()))
            ca.assert_called_once_with()
            self.assertEqual(factory.call_args.args, ("dev.cstlogistic.co.id",))
            self.assertIs(factory.call_args.kwargs["context"], context)
            self.assertTrue(context.check_hostname)
            self.assertEqual(context.verify_mode, ssl.CERT_REQUIRED)
            method, path, body, headers = conn.request.call_args.args
            self.assertEqual((method, path), ("POST", "/v1/canonical-worker-attestation"))
            self.assertEqual(json.loads(body), intent())
            self.assertEqual(headers["Authorization"], "Bearer synthetic-installed-identity")
            self.assertEqual(headers["Content-Type"], "application/json")
            conn.close.assert_called_once()

    def test_fixed_bridge_18893_uses_dev_sni_and_preserves_tls_failure(self):
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
        raw = MagicMock()
        wrapped = MagicMock()
        with patch.object(s.socket, "create_connection", return_value=raw) as connect, \
                patch.object(context, "wrap_socket", return_value=wrapped) as tls:
            conn = s.CanonicalPublisherConnection(s.CUSTODY_PUBLISHER_HOST, context=context)
            conn.connect()
            connect.assert_called_once_with(("172.20.0.1", 18893), timeout=5)
            tls.assert_called_once_with(raw, server_hostname="dev.cstlogistic.co.id")
            self.assertIs(conn.sock, wrapped)
            conn.close()
        raw = MagicMock()
        with patch.object(s.socket, "create_connection", return_value=raw), \
                patch.object(context, "wrap_socket", side_effect=ssl.SSLCertVerificationError("test chain rejection")):
            conn = s.CanonicalPublisherConnection(s.CUSTODY_PUBLISHER_HOST, context=context)
            with self.assertRaises(ssl.SSLCertVerificationError):
                conn.connect()
            raw.close.assert_called_once()

    def test_redirect_or_error_body_is_never_read(self):
        with patch.object(s.http.client, "HTTPSConnection") as factory:
            for status in (301, 302, 307, 308, 401, 403, 404, 409, 500, 503):
                with self.subTest(status=status):
                    result = response(status, raw=b"untrusted error detail")
                    factory.return_value.getresponse.return_value = result
                    self.assertEqual(s.canonical_publication_http(), (status, {}))
                    result.read.assert_not_called()

    def test_empty_204_is_idle_and_no_body_is_required(self):
        with patch.object(s.http.client, "HTTPSConnection") as factory:
            factory.return_value.getresponse.return_value = response(204)
            self.assertEqual(s.canonical_publication_http(), (204, {}))
            factory.return_value.getresponse.return_value = response(204, raw=b"x")
            with self.assertRaises(ValueError):
                s.canonical_publication_http()
        reserve = self.enabled()
        self.assertEqual(s.canonical_publication_once(lambda: (204, {})), "IDLE")
        reserve.assert_not_called()

    def test_response_requires_json_no_store_bounded_unique_utf8(self):
        cases = [
            response(200, intent(), content_type="text/html"),
            response(200, intent(), cache_control=None),
            response(200, intent(), cache_control="public"),
            response(200, raw=b"x" * 4097),
            response(200, raw=b"\xff"),
            response(200, raw=b"{"),
            response(200, raw=b'{"intentId":"first","intentId":"second"}'),
        ]
        with patch.object(s.http.client, "HTTPSConnection") as factory:
            for result in cases:
                with self.subTest(raw=result.read.return_value[:30]):
                    factory.return_value.getresponse.return_value = result
                    with self.assertRaises((ValueError, UnicodeError)):
                        s.canonical_publication_http()
            self.assertEqual(factory.return_value.close.call_count, len(cases))

    def test_invalid_post_packet_is_rejected_before_any_connection(self):
        with patch.object(s, "CanonicalPublisherConnection") as factory, \
                patch.object(s, "custody_publisher_tls_context") as ca:
            with self.assertRaises(ValueError):
                s.canonical_publication_http(publish=True, intent={**intent(), "instruction": "not permitted"})
            factory.assert_not_called()
            ca.assert_not_called()
        with self.assertRaises(ValueError):
            s.canonical_publication_http(intent=intent())

    def test_only_exact_authorized_public_triple_can_reserve(self):
        reserve = self.enabled()
        cases = [
            None, [], {}, {"state": "COMPLETED", "jobId": "GPT02-1782"},
            {**intent(), "state": "AUTHORIZED"},
            {**intent(), "envelope": {}},
            {**intent(), "instruction": "not permitted"},
            {**intent(), "url": "https://other.invalid"},
            {**intent(), "intentId": INTENT_ID.upper()},
            {**intent(), "intentId": "../intent"},
            {**intent(), "nonce": "A" * 42 + "B"},
            {**intent(), "nonce": True},
            {**intent(), "digest": "A" * 64},
            {**intent(), "digest": 123},
        ]
        # Use letters in the UUID so case sensitivity is actually tested.
        cases[8]["intentId"] = OTHER_ID.upper()
        for packet in cases:
            with self.subTest(packet=packet):
                http = MagicMock(return_value=(200, packet))
                self.assertEqual(s.canonical_publication_once(http), "BROKER_CONTRACT_REJECTED")
                self.assertEqual(http.call_count, 1)
        reserve.assert_not_called()

    def test_broker_errors_and_exception_cannot_reserve_or_publish(self):
        reserve = self.enabled()
        for status in (201, 301, 403, 404, 409, 503):
            with self.subTest(status=status):
                http = MagicMock(return_value=(status, intent()))
                self.assertEqual(s.canonical_publication_once(http), "BROKER_UNAVAILABLE")
                http.assert_called_once_with()
        self.assertEqual(s.canonical_publication_once(MagicMock(side_effect=OSError("untrusted detail"))), "BROKER_UNAVAILABLE")
        reserve.assert_not_called()

    def test_persist_before_post_and_report_only_independent_canonical_readback(self):
        reserve = self.enabled()
        calls = []

        def http(publish=False, intent=None):
            calls.append(publish)
            if not publish:
                return 200, globals()["intent"]()
            self.assertEqual(json.loads(self.ledger_path().read_text()), {
                INTENT_ID: {"nonce": nonce(), "state": "ATTEMPT_RESERVED"},
            })
            return 201, verified_reply(intent)

        with patch.object(s, "claim_work") as claim, patch.object(s, "execute") as execute, \
                patch.object(s, "custody_handoff_http") as pilot, patch.object(s, "_ai_core") as api:
            self.assertEqual(s.canonical_publication_once(http), "CANONICAL_READBACK_REPORTED")
            self.assertEqual(calls, [False, True])
            reserve.assert_called_once_with(INTENT_ID, nonce())
            claim.assert_not_called()
            execute.assert_not_called()
            pilot.assert_not_called()
            api.assert_not_called()
        raw = self.ledger_path().read_text()
        self.assertNotIn("synthetic-installed-identity", raw)
        self.assertNotIn("digest", raw)
        self.assertNotIn("signature", raw)
        self.assertNotIn("credential", raw)

    def test_lost_post_response_remains_reserved_after_fresh_module_restart(self):
        self.enabled()
        posts = []

        def http(publish=False, intent=None):
            if not publish:
                return 200, globals()["intent"]()
            posts.append(intent)
            raise TimeoutError("untrusted private error detail")

        self.assertEqual(s.canonical_publication_once(http), "PUBLISHER_REJECTED_OR_UNCERTAIN")
        restarted = load_worker()
        durable_reserve = restarted.reserve_canonical_attempt
        with patch.object(restarted, "canonical_publication_enabled", return_value=True), \
                patch.object(restarted, "reserve_canonical_attempt", side_effect=lambda i, n: durable_reserve(
                    i, n, state_dir=self.directory, owner=self.owner)):
            self.assertEqual(restarted.canonical_publication_once(http), "AWAITING_CANONICAL_VERIFICATION")
        self.assertEqual(len(posts), 1)

    def test_successful_post_is_not_repeated(self):
        self.enabled()
        http = MagicMock(side_effect=[(200, intent()), (201, verified_reply()), (200, intent())])
        self.assertEqual(s.canonical_publication_once(http), "CANONICAL_READBACK_REPORTED")
        self.assertEqual(s.canonical_publication_once(http), "AWAITING_CANONICAL_VERIFICATION")
        self.assertEqual(http.call_count, 3)

    def test_rejected_post_is_not_repeated(self):
        self.enabled()
        http = MagicMock(side_effect=[(200, intent()), (409, {}), (200, intent())])
        self.assertEqual(s.canonical_publication_once(http), "PUBLISHER_REJECTED_OR_UNCERTAIN")
        self.assertEqual(s.canonical_publication_once(http), "AWAITING_CANONICAL_VERIFICATION")
        self.assertEqual(http.call_count, 3)

    def test_receipt_is_exact_bound_and_keeps_e2e_dba_signing_dispatch_false(self):
        cases = [
            {**verified_reply(), "extra": True},
            {**verified_reply(), "state": "COMPLETED"},
            {**verified_reply(), "intentId": OTHER_ID},
            {**verified_reply(), "claimId": "invalid"},
            {**verified_reply(), "digest": "b" * 64},
            {**verified_reply(), "canonicalReadbackVerified": False},
        ]
        cases.extend({**verified_reply(), key: True} for key in (
            "readerE2eVerified", "dbaReceiptPublished", "signingPermitted", "dispatchPermitted"))
        cases.append({**verified_reply(), "readerE2eVerified": 0})
        self.assertTrue(s.valid_canonical_publication_reply(verified_reply(), intent()))
        for reply in cases:
            with self.subTest(reply=reply):
                self.assertFalse(s.valid_canonical_publication_reply(reply, intent()))

    def test_malformed_success_keeps_durable_uncertain_latch(self):
        self.enabled()
        http = MagicMock(side_effect=[
            (200, intent()), (201, {**verified_reply(), "readerE2eVerified": True}),
            (200, intent()),
        ])
        self.assertEqual(s.canonical_publication_once(http), "PUBLISHER_REJECTED_OR_UNCERTAIN")
        self.assertEqual(s.canonical_publication_once(http), "AWAITING_CANONICAL_VERIFICATION")
        self.assertEqual(http.call_count, 3)

    def test_durable_reservation_is_mandatory_and_fails_closed(self):
        with patch.object(s, "canonical_publication_enabled", return_value=True), \
                patch.object(s, "reserve_canonical_attempt", side_effect=OSError("state unavailable")) as reserve:
            http = MagicMock(return_value=(200, intent()))
            self.assertEqual(s.canonical_publication_once(http), "ATTEMPT_STATE_UNAVAILABLE")
            reserve.assert_called_once_with(INTENT_ID, nonce())
            http.assert_called_once_with()

    def test_intent_or_nonce_reuse_never_creates_another_attempt(self):
        self.assertTrue(self.reserve(INTENT_ID, nonce()))
        before = self.ledger_path().read_bytes()
        self.assertFalse(self.reserve(INTENT_ID, nonce(1)))
        self.assertFalse(self.reserve(OTHER_ID, nonce()))
        self.assertEqual(self.ledger_path().read_bytes(), before)
        self.assertEqual(self.ledger_path().stat().st_mode & 0o777, 0o600)
        self.assertEqual(self.ledger_path().parent.stat().st_mode & 0o777, 0o700)

    def test_permanent_capacity_is_bounded_without_auto_pruning(self):
        self.reserve(INTENT_ID, nonce())
        ledger = {
            f"{i:08x}-2222-4333-8444-555555555555": {"nonce": nonce(i), "state": "ATTEMPT_RESERVED"}
            for i in range(64)
        }
        self.ledger_path().write_text(json.dumps(ledger))
        before = self.ledger_path().read_bytes()
        with self.assertRaisesRegex(ValueError, "^CANONICAL_ATTEMPT_LIMIT$"):
            self.reserve(OTHER_ID, nonce(64))
        self.assertEqual(self.ledger_path().read_bytes(), before)

    def test_unsafe_or_corrupt_state_cannot_be_repaired_implicitly(self):
        cases = [
            b"not-json", b'{"duplicate":{},"duplicate":{}}',
            json.dumps({INTENT_ID: {"nonce": nonce(), "state": "ATTEMPT_RESERVED", "extra": True}}).encode(),
            json.dumps({INTENT_ID: {"nonce": nonce(), "state": "CLEARED"}}).encode(),
            json.dumps({INTENT_ID: {"nonce": nonce(), "state": "ATTEMPT_RESERVED"},
                        OTHER_ID: {"nonce": nonce(), "state": "ATTEMPT_RESERVED"}}).encode(),
            b"x" * 16385,
        ]
        self.reserve(INTENT_ID, nonce())
        for raw in cases:
            with self.subTest(raw=raw[:30]):
                self.ledger_path().write_bytes(raw)
                with self.assertRaises(ValueError):
                    self.reserve(OTHER_ID, nonce(1))
                self.assertEqual(self.ledger_path().read_bytes(), raw)

    def test_writable_state_file_directory_or_foreign_owner_fail_closed(self):
        self.reserve(INTENT_ID, nonce())
        self.ledger_path().chmod(0o644)
        with self.assertRaises(ValueError):
            self.reserve(OTHER_ID, nonce(1))
        self.ledger_path().chmod(0o600)
        self.ledger_path().parent.chmod(0o755)
        with self.assertRaises(ValueError):
            self.reserve(OTHER_ID, nonce(1))
        self.ledger_path().parent.chmod(0o700)
        with self.assertRaises(ValueError):
            self.actual_reserve(OTHER_ID, nonce(1), state_dir=self.directory, owner=(self.owner[0] + 1, self.owner[1]))
        Path(self.directory).chmod(0o777)
        with self.assertRaises(ValueError):
            self.reserve(OTHER_ID, nonce(1))
        Path(self.directory).chmod(0o700)

    def test_symlink_and_hardlink_state_are_rejected(self):
        self.reserve(INTENT_ID, nonce())
        target = Path(self.directory) / "other.json"
        self.ledger_path().rename(target)
        self.ledger_path().symlink_to(target)
        with self.assertRaises(OSError):
            self.reserve(OTHER_ID, nonce(1))
        self.ledger_path().unlink()
        os.link(target, self.ledger_path())
        with self.assertRaises(ValueError):
            self.reserve(OTHER_ID, nonce(1))

    def test_state_lock_prevents_concurrent_reservation(self):
        self.reserve(INTENT_ID, nonce())
        with (self.ledger_path().parent / "attempts.lock").open("r+") as lock:
            fcntl.flock(lock.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
            with self.assertRaises(BlockingIOError):
                self.reserve(OTHER_ID, nonce(1))
        self.assertTrue(self.reserve(OTHER_ID, nonce(1)))

    def test_failed_durable_write_never_reaches_publisher(self):
        self.enabled()
        http = MagicMock(return_value=(200, intent()))
        with patch.object(s.os, "fsync", side_effect=OSError("synthetic disk failure")):
            self.assertEqual(s.canonical_publication_once(http), "ATTEMPT_STATE_UNAVAILABLE")
        http.assert_called_once_with()

    def test_optional_thread_does_not_start_while_flag_is_off(self):
        class StopBeforeWork(Exception):
            pass
        with patch.object(s, "custody_handoff_enabled", return_value=False), \
                patch.object(s, "load_pending", side_effect=StopBeforeWork), \
                patch.object(s.threading, "Thread") as thread:
            with self.assertRaises(StopBeforeWork):
                s.main()
            thread.assert_not_called()
            os.environ["GPT02_DEV_CANONICAL_PUBLICATION_ENABLED"] = "true"
            with self.assertRaises(StopBeforeWork):
                s.main()
            thread.assert_called_once_with(target=s.canonical_publication_loop,
                name="gpt02-dev-canonical-publication", daemon=True)
            thread.return_value.start.assert_called_once_with()

    def test_loop_logs_only_changed_bounded_states(self):
        with patch.object(s, "canonical_publication_enabled", side_effect=[True, True, True, False]), \
                patch.object(s, "canonical_publication_once", side_effect=[
                    "PUBLISHER_REJECTED_OR_UNCERTAIN", "PUBLISHER_REJECTED_OR_UNCERTAIN",
                    "AWAITING_CANONICAL_VERIFICATION",
                ]), patch.object(s.time, "sleep") as sleep, patch("builtins.print") as output:
            s.canonical_publication_loop()
            self.assertEqual([c.args for c in output.call_args_list], [
                ("GPT02_CANONICAL_PUBLICATION=PUBLISHER_REJECTED_OR_UNCERTAIN",),
                ("GPT02_CANONICAL_PUBLICATION=AWAITING_CANONICAL_VERIFICATION",),
            ])
            self.assertEqual(sleep.call_count, 3)


def canonical_verified_source_fixture(now=1_800_000_000_000):
    nonce_value=nonce()
    worker_receipt={
        "audience":"CST-DEV/GPT02/READER-CUSTODY/WORKER-ATTESTATION/v2",
        "project":"xssrfshdrtdfupgqwfdw",
        "scope":"GPT02_READER_CREDENTIAL_CUSTODY_CST_DEV",
        "principal":"openclaw-vps-main",
        "service":"openclaw-vps-dev-consumer",
        "credentialId":INTENT_ID, "credentialBinding":"b"*64,
        "issuer":"CST_DEV_AGENT_CREDENTIAL_ADMIN", "nonce":nonce_value,
        "notBefore":now-120_000,"expiresAt":now+600_000,
    }
    row={
        "id":INTENT_ID,"version":1,
        "scope":"GPT02_CANONICAL_WORKER_PUBLICATION_CST_DEV",
        "environment":"development","project_id":"xssrfshdrtdfupgqwfdw",
        "principal":"openclaw-vps-main",
        "canonical_path":"/run/credentials/gpt02-reader-custody/worker-attestation.json",
        "owner_id":2,"credential_id":INTENT_ID,"credential_binding":"b"*64,
        "nonce":nonce_value,"digest":"a"*64,
        "envelope":{"receipt":worker_receipt,"signature":"A"*86},
        "issuance_audit_id":699413,"ack_verified_at":now-40_000,
        "authorized_at":now-35_000,"expires_at":now+15_000,
        "state":"VERIFIED","claim_id":CLAIM_ID,
        "claimed_at":now-30_000,"verified_at":now-25_000,
    }
    assert set(row) == s.CANONICAL_NATIVE_FIELDS
    return {"state":"CANONICAL_VERIFIED_SOURCE_READBACK", "intent":row,
        "readerE2eVerified":False,"signingPermitted":False,"dispatchPermitted":False}


class CanonicalVerifiedSourceReadOnlyTests(unittest.TestCase):
    def setUp(self):
        self.stack=contextlib.ExitStack()
        self.addCleanup(self.stack.close)
        self.stack.enter_context(patch.dict(os.environ, {
            "GPT02_DEV_CANONICAL_PUBLICATION_ENABLED":"true"}, clear=True))
        self.stack.enter_context(patch.multiple(
            s, API_BASE="https://dev.cstlogistic.co.id/api",
            CLIENT_ID="openclaw-vps-main", STATE_DIR="/var/lib/consumer-state",
            RUNTIME="openclaw", TOKEN="synthetic-installed-identity"))
        self.stack.enter_context(patch.object(
            s.socket,"create_connection",
            side_effect=AssertionError("network must remain mocked")))
        self.now=1_800_000_000_000

    def test_exact_read_only_get_existing_worker_token_and_tls(self):
        packet=canonical_verified_source_fixture(self.now)
        with patch.object(s.time,"time",return_value=self.now/1000),\
             patch.object(s.http.client,"HTTPSConnection") as factory,\
             patch.object(s,"reserve_canonical_attempt",side_effect=AssertionError("NO_RESERVE")),\
             patch.object(s,"canonical_publication_http",side_effect=AssertionError("NO_SEND")):
            conn=factory.return_value
            conn.getresponse.return_value=response(200,packet)
            status,got=s.canonical_verified_source_http(INTENT_ID,CLAIM_ID)
            self.assertEqual(status,200)
            self.assertEqual(got,packet)
            self.assertEqual(factory.call_args.args,("dev.cstlogistic.co.id",))
            self.assertEqual(factory.call_args.kwargs["context"].verify_mode,ssl.CERT_REQUIRED)
            self.assertTrue(factory.call_args.kwargs["context"].check_hostname)
            method,path=conn.request.call_args.args
            self.assertEqual(method,"GET")
            self.assertEqual(path,"/api/gpt02-reader-custody/canonical-publication/verified-source/"+INTENT_ID+"/"+CLAIM_ID)
            self.assertEqual(conn.request.call_args.kwargs["headers"]["Authorization"],
                             "Bearer synthetic-installed-identity")
            conn.close.assert_called_once()

    def test_disabled_or_caller_supplied_path_never_reaches_http(self):
        with patch.object(s.http.client,"HTTPSConnection",side_effect=AssertionError("NETWORK_USED")):
            for args in [("../invalid",CLAIM_ID),(INTENT_ID,"not-a-claim"),("bogus",CLAIM_ID)]:
                with self.assertRaises(ValueError):
                    s.canonical_verified_source_http(*args)
            os.environ.pop("GPT02_DEV_CANONICAL_PUBLICATION_ENABLED")
            with self.assertRaises(ValueError):
                s.canonical_verified_source_http(INTENT_ID,CLAIM_ID)

    def test_redirect_or_error_never_reads_a_body(self):
        with patch.object(s.http.client,"HTTPSConnection") as factory:
            for code in (301,302,307,308,400,401,403,404,409,500,503):
                conn=factory.return_value
                res=response(code,raw=b"untrusted error body")
                conn.getresponse.return_value=res
                self.assertEqual(s.canonical_verified_source_http(INTENT_ID,CLAIM_ID),(code,None))
                res.read.assert_not_called()
                conn.close.assert_called()

    def test_deny_forged_verified_row_and_grants(self):
        import copy
        base=canonical_verified_source_fixture(self.now)
        self.assertTrue(s.valid_canonical_verified_source(base,INTENT_ID,CLAIM_ID,observed_ms=self.now))
        cases=[
            lambda p: p.update({"readerE2eVerified":True}),
            lambda p: p.update({"signingPermitted":True}),
            lambda p: p.update({"dispatchPermitted":True}),
            lambda p: p["intent"].update({"project_id":"wrong"}),
            lambda p: p["intent"].update({"state":"CLAIMED"}),
            lambda p: p["intent"].update({"claim_id":OTHER_ID}),
            lambda p: p["intent"].update({"digest":"x"*64}),
            lambda p: p["intent"].update({"expires_at":self.now}),
            lambda p: p["intent"].update({"version":True}),
            lambda p: p["intent"].update({"owner_id":True}),
            lambda p: p["intent"].update({"signedByOwner":True}),
            lambda p: p["intent"]["envelope"].update({"signature":"bad"}),
            lambda p: p["intent"]["envelope"].update({"receipt":None}),
            lambda p: p["intent"]["envelope"]["receipt"].update({"nonce":nonce(2)}),
        ]
        for mutate in cases:
            with self.subTest(mutate=mutate):
                changed=copy.deepcopy(base)
                mutate(changed)
                self.assertFalse(s.valid_canonical_verified_source(
                    changed,INTENT_ID,CLAIM_ID,observed_ms=self.now))

    def test_reject_missing_nostore_duplicate_json_and_oversized_or_float(self):
        packet=canonical_verified_source_fixture(self.now)
        with patch.object(s.time,"time",return_value=self.now/1000),\
             patch.object(s.http.client,"HTTPSConnection") as factory:
            conn=factory.return_value
            badresponses=[
                response(200,packet,cache_control=None),
                response(200,packet,content_type="text/html"),
                response(200,raw=b'{"x":1,"x":2}'),
                response(200,raw=b'{"state":NaN}'),
                response(200,raw=b'A'*8193),
            ]
            for bad in badresponses:
                conn.getresponse.return_value=bad
                with self.assertRaises(ValueError):
                    s.canonical_verified_source_http(INTENT_ID,CLAIM_ID)


if __name__ == "__main__":
    unittest.main()
