"""Source-only runtime adapter tests; no real credential or authority."""
import unittest
from unittest.mock import patch, Mock
import socket
import threading
import base64

import cst_gemini_reviewer_custody_runtime as runtime
import cst_gemini_reviewer_custody_ledger_contract as contract
import test_cst_gemini_reviewer_custody_ledger_contract as fixtures
import test_cst_gemini_reviewer_custody_repository as dbfixtures
from cst_gemini_reviewer_custody_admission import GrantDenied
from cst_gemini_reviewer_delivery import parse_command, send_frame, read_frame
from cst_team_onejob_peercred import PeerVerdict


class RuntimeTest(unittest.TestCase):
    def setUp(self):
        f=fixtures.LedgerContractTest()
        f.setUp()
        self.f=f
        self.args=f.make()
        r=f.receipt
        row=(contract.NAMESPACE,r["reservationId"],r["runId"],r["nonce"],
             r["grantDigest"],r["committedAt"],r["expiresAt"])
        self.w=dbfixtures.Connection("cst_dev_gemini_custody_writer",row)
        self.r=dbfixtures.Connection("cst_dev_gemini_custody_reader",row)
        self.resolver=runtime.AuthorityResolver(service_uid=1004,service_gid=1004)
        self.resolver.resolve=Mock(return_value=runtime.AuthorityEvidence(**{
            k:self.args[k] for k in runtime.AuthorityEvidence.__dataclass_fields__
        }))
        self.ledger=runtime.LedgerClient(service_uid=1003,service_gid=1003)
        trust={k:self.args[k] for k in ("context_key","context_pin","grant_key","grant_pin","ledger_key","ledger_pin")}
        self.coordinator=runtime.AdmissionCoordinator(writer=self.w,reader=self.r,resolver=self.resolver,
            ledger=self.ledger,broker_uid=1002,broker_gid=1002,receiver_uid=1001,receiver_gid=1001,**trust)
        self.meta=parse_command("deliver 123 1 "+"a"*40+" "+"b"*40)

    def reserve(self,meta=None,peer=True,receipts=None):
        with patch.object(runtime.os,"geteuid",return_value=1002),patch.object(runtime.os,"getegid",return_value=1002), \
             patch.object(runtime,"_session_live"),patch.object(runtime,"verify_unix_peer",return_value=PeerVerdict(peer,"fixture")), \
             patch.object(contract,"verify_unix_peer",return_value=PeerVerdict(peer,"fixture")), \
             patch.object(self.ledger,"fetch",side_effect=receipts or [self.args["receipt_raw"]]*2) as fetch:
            result=self.coordinator.reserve(object(),self.meta if meta is None else meta)
            self.assertEqual(fetch.call_count,2)
            return result

    def test_exact_context_commits_before_independent_fetch(self):
        def fetched():
            self.assertEqual(self.w.committed,1)
            return self.args["receipt_raw"]
        with patch.object(runtime.os,"geteuid",return_value=1002),patch.object(runtime.os,"getegid",return_value=1002), \
             patch.object(runtime,"_session_live"),patch.object(runtime,"verify_unix_peer",return_value=PeerVerdict(True,"fixture")), \
             patch.object(contract,"verify_unix_peer",return_value=PeerVerdict(True,"fixture")), \
             patch.object(self.ledger,"fetch",side_effect=lambda res:fetched()) as fetch:
            result=self.coordinator.reserve(object(),self.meta)
        self.assertEqual(fetch.call_count,2)
        self.assertEqual(result.reservation_id,self.f.receipt["reservationId"])
        self.assertFalse(hasattr(result,"authorized"))
        self.resolver.resolve.assert_called_once_with("123","a"*40,"b"*40)

    def test_bad_peer_rejected_before_resolver(self):
        with self.assertRaises(GrantDenied): self.reserve(peer=False)
        self.resolver.resolve.assert_not_called()
        self.assertEqual(self.w.writes,0)

    def test_caller_pin_override_rejected(self):
        with self.assertRaises(GrantDenied): self.reserve(dict(self.meta,ledger_pin="a"*64))
        self.resolver.resolve.assert_not_called()

    def test_wrong_run_denied_before_commit(self):
        with self.assertRaises(GrantDenied): self.reserve(dict(self.meta,runId="124"))
        self.assertEqual(self.w.writes,0)

    def test_resolver_missing_denies(self):
        self.resolver.resolve.return_value=None
        with self.assertRaises(GrantDenied): self.reserve()
        self.assertEqual(self.w.writes,0)

    def test_mismatching_readback_leaves_tombstone(self):
        with self.assertRaises(GrantDenied): self.reserve(receipts=[self.args["receipt_raw"],b"wrong"])
        self.assertEqual(self.w.committed,1)

    def test_unavailable_ledger_denies_no_retry(self):
        with self.assertRaises(GrantDenied): self.reserve(receipts=[GrantDenied("fixture")])
        self.assertEqual(self.w.committed,1)

    def test_expired_readback_denies(self):
        self.r.now=self.f.receipt["expiresAt"]
        with self.assertRaises(GrantDenied): self.reserve()

    def test_rpc_frame_roundtrip_fixture_no_listener(self):
        a,b=socket.socketpair()
        a.settimeout(3)
        b.settimeout(3)
        service=Mock()
        service.read.return_value=self.args["receipt_raw"]
        result=[]
        def run():
            with b:
                try: runtime.serve_ledger_once(b,service)
                except Exception as e: result.append(e)
        t=threading.Thread(target=run)
        t.start()
        with a:
            r=self.f.receipt
            send_frame(a,{"reservationId":r["reservationId"],"runId":r["runId"],
                          "nonce":r["nonce"],"grantDigest":r["grantDigest"]})
            received=read_frame(a)
        t.join(4)
        self.assertFalse(t.is_alive())
        self.assertEqual(result,[])
        self.assertEqual(base64.b64decode(received["receipt"]),self.args["receipt_raw"])
        service.verify_peer.assert_called_once()
        service.read.assert_called_once()

    def test_real_socket_disconnect_and_early_payload_denied(self):
        a,b=socket.socketpair()
        with a,b:
            runtime._session_live(a)
            b.sendall(b"fixture early bytes")
            with self.assertRaises(GrantDenied): runtime._session_live(a)
        a,b=socket.socketpair()
        with a:
            b.close()
            with self.assertRaises(GrantDenied): runtime._session_live(a)

    def test_rpc_peer_denied_before_read(self):
        a,b=socket.socketpair()
        with a,b:
            service=Mock()
            service.verify_peer.side_effect=GrantDenied("fixture")
            with self.assertRaises(GrantDenied): runtime.serve_ledger_once(a,service)
            service.read.assert_not_called()

    def test_monotonic_rpc_deadline(self):
        a,b=socket.socketpair()
        with a,b:
            io=runtime.DeadlineSocket(a,0)
            with self.assertRaises(GrantDenied): io.recv(1)

    def test_wrong_pin_roles_fail_constructor(self):
        trust={k:self.args[k] for k in ("context_key","context_pin","grant_key","grant_pin","ledger_key","ledger_pin")}
        trust["ledger_pin"]=trust["context_pin"]
        with self.assertRaises(GrantDenied):
            runtime.AdmissionCoordinator(writer=self.w,reader=self.r,resolver=self.resolver,
                ledger=self.ledger,broker_uid=1002,broker_gid=1002,receiver_uid=1001,receiver_gid=1001,**trust)


    def _authority_fixture(self, mutate=None, deny_peer=False):
        import tempfile
        import os
        from cst_gemini_reviewer_custody_admission import canonical
        obj={"context":base64.b64encode(self.args["context_raw"]).decode(),
             "grant":base64.b64encode(self.args["grant_raw"]).decode(),
             "sourceBundle":base64.b64encode(self.args["source_bundle"]).decode(),
             "workflowArtifact":base64.b64encode(self.args["workflow_artifact"]).decode(),
             "actualSourceSha":"a"*40,"actualWorkflowSha":"b"*40}
        if mutate: obj.update(mutate)
        reply=canonical(obj)
        with tempfile.TemporaryDirectory() as directory:
            path=os.path.join(directory,"fixture.sock")
            with socket.socket(socket.AF_UNIX,socket.SOCK_STREAM) as listener:
                listener.bind(path)
                listener.listen(1)
                listener.settimeout(3)
                received=[]
                def run():
                    con,_=listener.accept()
                    with con:
                        con.settimeout(3)
                        if not deny_peer:
                            received.append(read_frame(con))
                            con.sendall(len(reply).to_bytes(4,"big")+reply)
                thread=threading.Thread(target=run)
                thread.start()
                try:
                    with patch.object(runtime,"AUTHORITY_SOCKET",path),patch.object(runtime,"verify_unix_peer",return_value=PeerVerdict(not deny_peer,"fixture")):
                        # Call actual client, not the coordinator resolver mock.
                        return runtime.AuthorityResolver.resolve(self.resolver,"123","a"*40,"b"*40)
                finally:
                    thread.join(4)
                    self.assertFalse(thread.is_alive())
                    if not deny_peer:
                        self.assertEqual(received,[dict(runId="123",sourceSha="a"*40,workflowSha="b"*40)])

    def test_authority_client_socket_fixture(self):
        self.assertEqual(self._authority_fixture(),self.resolver.resolve.return_value)

    def test_authority_client_wrong_sha_and_extra_pins_denied(self):
        with self.assertRaises(GrantDenied): self._authority_fixture({"actualSourceSha":"0"*40})
        with self.assertRaises(GrantDenied): self._authority_fixture({"ledgerPin":"0"*64})

    def test_authority_client_wrong_peer_denied(self):
        with self.assertRaises(GrantDenied): self._authority_fixture(deny_peer=True)

    def test_after_commit_session_disconnect_denies(self):
        with patch.object(runtime.os,"geteuid",return_value=1002),patch.object(runtime.os,"getegid",return_value=1002), \
             patch.object(runtime,"verify_unix_peer",return_value=PeerVerdict(True,"fixture")), \
             patch.object(contract,"verify_unix_peer",return_value=PeerVerdict(True,"fixture")), \
             patch.object(runtime,"_session_live",side_effect=[None,GrantDenied("fixture disconnect")]), \
             patch.object(self.ledger,"fetch",return_value=self.args["receipt_raw"]):
            with self.assertRaises(GrantDenied):
                self.coordinator.reserve(object(),self.meta)
        self.assertEqual(self.w.committed,1)

    def test_barrier_expiry_after_valid_signed_readback(self):
        now=fixtures.NOW
        with patch.object(runtime.os,"geteuid",return_value=1002),patch.object(runtime.os,"getegid",return_value=1002), \
             patch.object(runtime,"verify_unix_peer",return_value=PeerVerdict(True,"fixture")), \
             patch.object(contract,"verify_unix_peer",return_value=PeerVerdict(True,"fixture")), \
             patch.object(runtime,"_session_live"), \
             patch.object(runtime,"_role_and_clock",side_effect=[now,now,self.f.receipt["expiresAt"]]), \
             patch.object(self.ledger,"fetch",return_value=self.args["receipt_raw"]):
            with self.assertRaisesRegex(GrantDenied,"RUNTIME_BARRIER_EXPIRED"):
                self.coordinator.reserve(object(),self.meta)
        self.assertEqual(self.w.committed,1)

    def test_ledger_client_private_socket_fixture(self):
        import tempfile
        import os
        service=Mock()
        service.read.return_value=self.args["receipt_raw"]
        reservation=dbfixtures.repo._reservation(self.w.row)
        with tempfile.TemporaryDirectory() as directory:
            path=os.path.join(directory,"fixture.sock")
            with socket.socket(socket.AF_UNIX,socket.SOCK_STREAM) as listener:
                listener.bind(path)
                listener.listen(1)
                listener.settimeout(4)
                errors=[]
                def run():
                    con,_=listener.accept()
                    with con:
                        try: runtime.serve_ledger_once(con,service)
                        except Exception as e: errors.append(e)
                t=threading.Thread(target=run)
                t.start()
                try:
                    with patch.object(runtime,"LEDGER_SOCKET",path),patch.object(runtime,"verify_unix_peer",return_value=PeerVerdict(True,"fixture")):
                        self.assertEqual(self.ledger.fetch(reservation),self.args["receipt_raw"])
                finally:
                    t.join(5)
                self.assertFalse(t.is_alive())
                self.assertEqual(errors,[])
                service.read.assert_called_once()
