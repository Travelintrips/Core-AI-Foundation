import importlib.util
import base64
import os
import ssl
import http.server
import threading
import socket
import subprocess
from pathlib import Path
import tempfile
import time
import unittest
from unittest.mock import patch

os.environ.setdefault("AI_CORE_EXTERNAL_AGENT_CLIENT_ID", "test-dev-worker")
os.environ.setdefault("AI_CORE_EXTERNAL_AGENT_RUNTIME", "openclaw")
spec = importlib.util.spec_from_file_location("supervisor", Path(__file__).with_name("external-agent-supervisor.py"))
s = importlib.util.module_from_spec(spec)
spec.loader.exec_module(s)


class ConsumerRecoveryTests(unittest.TestCase):
    def setUp(self):
        self.work = {"commandId": "command-1", "claimToken": "private-test-claim", "instruction": "test only"}

    def test_claim_empty_and_rejected_are_distinct(self):
        with patch.object(s, "_ai_core", return_value=(204, {})):
            self.assertIsNone(s.claim_work())
        for status in (401, 429, 500):
            with patch.object(s, "_ai_core", return_value=(status, {})):
                with self.assertRaises(RuntimeError):
                    s.claim_work()
        with patch.object(s, "_ai_core", return_value=(200, {})):
            with self.assertRaises(RuntimeError):
                s.claim_work()

    def test_result_rejection_cannot_be_success(self):
        with patch.object(s, "_ai_core", return_value=(503, {})):
            with self.assertRaises(RuntimeError):
                s.report_result(self.work, True, "output", {})

    def test_restart_preserves_exact_result_and_retries_only_delivery(self):
        with tempfile.TemporaryDirectory() as directory, patch.object(s, "STATE_DIR", directory):
            pending = {"clientId": s.CLIENT_ID, "runtime": s.RUNTIME, "work": self.work,
                       "ok": True, "message": "real output", "details": {"evidenceStage": "JOB_COMPLETED"}}
            s.save_state("pending-result.json", pending)
            self.assertEqual((Path(directory) / "pending-result.json").stat().st_mode & 0o777, 0o600)
            restored = s.load_pending()
            self.assertEqual(restored, pending)
            with patch.object(s, "_ai_core", side_effect=[(503, {}), (200, {"ok": True})]) as api, patch.object(s, "execute") as execute:
                with self.assertRaises(RuntimeError):
                    s.deliver_pending(restored)
                self.assertEqual(s.load_pending(), pending)
                s.deliver_pending(s.load_pending())
                self.assertIsNone(s.load_pending())
                execute.assert_not_called()
                self.assertEqual(api.call_args_list[0], api.call_args_list[1])

    def test_foreign_outbox_is_not_delivered(self):
        with tempfile.TemporaryDirectory() as directory, patch.object(s, "STATE_DIR", directory):
            s.save_state("pending-result.json", {"clientId": "different-worker", "runtime": s.RUNTIME})
            with self.assertRaises(RuntimeError):
                s.load_pending()

    def test_health_detects_stale_and_pending_delivery(self):
        with tempfile.TemporaryDirectory() as directory, patch.object(s, "STATE_DIR", directory):
            self.assertEqual(s.healthcheck(), 1)
            s.mark_health("idle")
            self.assertEqual(s.healthcheck(), 0)
            s.mark_health("delivery_pending")
            self.assertEqual(s.healthcheck(), 1)
            s.save_state("health.json", {"state": "idle", "updatedAt": time.time() - 9999})
            self.assertEqual(s.healthcheck(), 1)

    def test_http_200_failed_incomplete_or_empty_response_is_rejected(self):
        with patch.object(s, "OPENCLAW_TOKEN", "test-token"):
            for result in ({"status": "failed"}, {"status": "incomplete", "output_text": "partial"}, {"status": "completed"}, {}):
                with patch.object(s, "_request", return_value=(200, result)):
                    with self.assertRaises(s.ExternalAgentExecutionError):
                        s.run_openclaw(self.work)

    def test_completed_response_retains_correlation_without_claiming_e2e(self):
        with patch.object(s, "OPENCLAW_TOKEN", "test-token"), patch.object(s, "_request", return_value=(200, {"id": "resp-1", "status": "completed", "output_text": "real output"})):
            message, details = s.run_openclaw(self.work)
        self.assertEqual(message, "real output")
        self.assertEqual(details["commandId"], "command-1")
        self.assertEqual(details["responseId"], "resp-1")
        self.assertEqual(details["evidenceStage"], "JOB_COMPLETED")



class CustodyHandoffTests(unittest.TestCase):
    def setUp(self):
        self.now = 1234567890000
        self.envelope = {"receipt": {
            **s.CUSTODY_HANDOFF_TARGET,
            "credentialId": "11111111-2222-4333-8444-555555555555",
            "credentialBinding": "a" * 64,
            "nonce": base64.urlsafe_b64encode(bytes(32)).decode().rstrip("="),
            "notBefore": self.now - 1000,
            "expiresAt": self.now + 60000,
        }, "signature": base64.urlsafe_b64encode(bytes(64)).decode().rstrip("=")}
        self.packet = {"state": "PENDING_PUBLICATION", "envelope": self.envelope,
                       "readerE2eVerified": False, "signingPermitted": False, "dispatchPermitted": False}

    def test_disabled_and_wrong_origin_do_not_contact_network(self):
        with patch.dict(os.environ, {"GPT02_DEV_CUSTODY_HANDOFF_ENABLED": "true"}), patch.object(s, "API_BASE", "https://aicore.cstlogistic.co.id/api"):
            def fail(**_kwargs):
                self.fail("Unexpected network call")
            self.assertEqual(s.custody_handoff_once({}, fail), "DISABLED")

    def test_dev_internal_work_base_does_not_disable_fixed_https_handoff(self):
        with patch.dict(os.environ, {"GPT02_DEV_CUSTODY_HANDOFF_ENABLED":"true"}), patch.object(s,"CLIENT_ID","openclaw-vps-main"), patch.object(s,"STATE_DIR","/var/lib/consumer-state"), patch.object(s,"TOKEN","synthetic-token"), patch.object(s,"RUNTIME","openclaw"), patch.object(s,"API_BASE","http://core-ai-dev:3000/api"):
            self.assertTrue(s.custody_handoff_enabled())
            with patch.object(s,"custody_publisher_tls_context",return_value=ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)), patch.object(s,"CustodyPublisherConnection") as pub, patch.object(s.http.client,"HTTPSConnection") as broker:
                broker.return_value.getresponse.return_value.status=204
                broker.return_value.getresponse.return_value.read.return_value=b""
                self.assertEqual(s.custody_handoff_http(),(204,{}))
                self.assertEqual(broker.call_args.args[0],"dev.cstlogistic.co.id")
                self.assertEqual(broker.return_value.request.call_args.args[:2],("GET",s.CUSTODY_HANDOFF_API))
                pub.return_value.getresponse.return_value.status=403
                pub.return_value.getresponse.return_value.read.return_value=b""
                self.assertEqual(s.custody_handoff_http(publish=True,envelope=self.envelope),(403,{}))
                self.assertEqual(pub.call_args.args[0],"gpt02-publisher.dev.cstlogistic.co.id")

    def test_dedicated_publisher_ca_and_hostname_on_synthetic_loopback(self):
        # Test certificates are generated locally, never loaded from live TLS paths.
        with tempfile.TemporaryDirectory(dir=Path.cwd()) as directory:
            root=Path(directory)
            cert=root/"ca.pem"
            key=root/"server.pem"
            subprocess.run(["openssl","req","-x509","-newkey","rsa:2048","-nodes","-days","1",
                            "-keyout",str(key),"-out",str(cert),
                            "-subj","/CN="+s.CUSTODY_PUBLISHER_HOST,
                            "-addext","subjectAltName=DNS:"+s.CUSTODY_PUBLISHER_HOST],
                           check=True,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
            cert.chmod(0o644)
            context=s.custody_publisher_tls_context(str(cert),owner=(os.geteuid(),os.getegid()))
            self.assertTrue(context.check_hostname)
            self.assertEqual(context.verify_mode,ssl.CERT_REQUIRED)
            class Handler(http.server.BaseHTTPRequestHandler):
                def do_GET(self):
                    self.send_response(204)
                    self.end_headers()
                def log_message(self,*args):
                    pass
            server=http.server.ThreadingHTTPServer(("127.0.0.1",0),Handler)
            server_context=ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
            server_context.load_cert_chain(cert,key)
            server.socket=server_context.wrap_socket(server.socket,server_side=True)
            thread=threading.Thread(target=server.serve_forever,daemon=True)
            thread.start()
            original=socket.create_connection
            def loopback(address,*args,**kwargs):
                self.assertEqual(address,("172.20.0.1",18892))
                return original(("127.0.0.1",server.server_port),*args,**kwargs)
            try:
                with patch.object(s.socket,"create_connection",side_effect=loopback):
                    conn=s.CustodyPublisherConnection(s.CUSTODY_PUBLISHER_HOST,context=context,timeout=3)
                    conn.request("GET","/healthz")
                    self.assertEqual(conn.getresponse().status,204)
                    conn.close()
                    with patch.object(s,"CUSTODY_PUBLISHER_HOST","wrong.invalid"):
                        bad=s.CustodyPublisherConnection("wrong.invalid",context=context,timeout=3)
                        try:
                            with self.assertRaises(ssl.SSLCertVerificationError):
                                bad.request("GET","/healthz")
                        finally:
                            bad.close()
                cert.chmod(0o666)
                with self.assertRaises(ValueError):
                    s.custody_publisher_tls_context(str(cert),owner=(os.geteuid(),os.getegid()))
            finally:
                server.shutdown()
                server.server_close()
                thread.join(timeout=3)

    def test_expired_or_wrong_target_rejected(self):
        for change in ({"expiresAt": self.now}, {"project": "other"}, {"nonce": "invalid"}):
            envelope = {**self.envelope, "receipt": {**self.envelope["receipt"], **change}}
            self.assertFalse(s.valid_custody_envelope(envelope, self.now))
        self.assertTrue(s.valid_custody_envelope(self.envelope, self.now))

    def test_only_one_post_even_when_publisher_response_is_lost(self):
        calls, attempted = [], {}
        def http(**kwargs):
            calls.append(kwargs)
            if kwargs.get("publish"):
                raise TimeoutError("synthetic")
            return 200, self.packet
        with patch.object(s, "custody_handoff_enabled", return_value=True):
            with self.assertRaises(TimeoutError):
                s.custody_handoff_once(attempted, http, lambda: self.now)
            self.assertEqual(s.custody_handoff_once(attempted, http, lambda: self.now), "AWAITING_RUNTIME_READBACK")
            self.assertEqual(sum(bool(c.get("publish")) for c in calls), 1)

    def test_attempt_reservation_survives_restart_and_rejects_unsafe_state(self):
        import json
        with tempfile.TemporaryDirectory() as directory:
            nonce = self.envelope["receipt"]["nonce"]
            expiry = self.envelope["receipt"]["expiresAt"]
            def reserve(n, e, now):
                return s.reserve_custody_attempt(n, e, now, state_dir=directory, owner=(os.geteuid(), os.getegid()))
            calls = []
            def http(**kwargs):
                calls.append(kwargs)
                if kwargs.get("publish"):
                    raise TimeoutError("synthetic")
                return 200, self.packet
            with patch.object(s, "custody_handoff_enabled", return_value=True):
                with self.assertRaises(TimeoutError):
                    s.custody_handoff_once({}, http, lambda: self.now, reserve)
                # Separate in-memory state represents a restarted process.
                self.assertEqual(s.custody_handoff_once({}, http, lambda: self.now, reserve), "AWAITING_RUNTIME_READBACK")
            self.assertEqual(sum(bool(c.get("publish")) for c in calls), 1)
            path = Path(directory) / "gpt02-custody-handoff" / "attempts.json"
            self.assertEqual(json.loads(path.read_text()), {nonce: expiry})
            self.assertEqual(path.stat().st_mode & 0o777, 0o600)
            path.chmod(0o644)
            with self.assertRaises(ValueError):
                reserve(nonce, expiry, self.now)

    def test_publisher_acceptance_is_not_readback_ack(self):
        def http(**kwargs):
            return (201, {"state": "WORKER_ATTESTATION_PUBLISHED", "dispatchPermitted": False}) if kwargs.get("publish") else (200, self.packet)
        with patch.object(s, "custody_handoff_enabled", return_value=True):
            self.assertEqual(s.custody_handoff_once({}, http, lambda: self.now), "PUBLISHER_ACCEPTED_AWAITING_RUNTIME_READBACK")

    def test_broker_cannot_grant_dispatch_or_signing(self):
        with patch.object(s, "custody_handoff_enabled", return_value=True):
            self.assertEqual(s.custody_handoff_once({}, lambda **_: (200, {**self.packet, "dispatchPermitted": True}), lambda: self.now), "BROKER_CONTRACT_REJECTED")


if __name__ == "__main__":
    unittest.main()
