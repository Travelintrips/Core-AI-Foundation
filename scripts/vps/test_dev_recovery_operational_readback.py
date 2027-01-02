import copy
import json
import os
import socket
import tempfile
import unittest
from contextlib import contextmanager
from datetime import datetime, timezone, timedelta
from types import SimpleNamespace
from unittest.mock import patch

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat

import dev_recovery_operational_readback as adapter
from dev_baseline_recovery_admission import canonical_review, digest_context
from pr2081_premerge_admission import Denied


def iso(d):
    return d.isoformat().replace("+00:00", "Z")


class RecoveryReadbackTests(unittest.TestCase):
    def setUp(self):
        self.now = datetime(2027, 1, 2, 16, 0, tzinfo=timezone.utc)
        self.keys = [Ed25519PrivateKey.generate() for _ in range(2)]
        self.witnesses = [adapter.Witness(1101+i, 1201+i, k.public_key().public_bytes(
            Encoding.Raw, PublicFormat.Raw)) for i,k in enumerate(self.keys)]
        self.runtime = SimpleNamespace(id="1"*64, image="sha256:"+"2"*64)
        self.attempt = "a"*32
        self.mutate = lambda kind, statement: None
        self.override = None
        self.requests = []
        self.client = adapter.RecoveryReadbackAdapter(*self.witnesses,
            reader=self.read, clock=lambda: self.now)

    def read(self, kind, witness, request):
        self.requests.append(copy.deepcopy(request))
        i = 0 if kind == "inventory" else 1
        st = dict(request, profileSha256="3"*64, observedAt=iso(self.now),
                  expiresAt=iso(self.now+timedelta(seconds=120)), inventorySha256="4"*64)
        if i == 0:
            st.update(surfaces=sorted(adapter.SURFACES), unlistedWriters=0)
        else:
            st.update(fenceProofs={k: adapter.sha(k) for k in adapter.SURFACES},
                      counts={k:0 for k in adapter.ZERO_COUNTS},
                      rollbackSha256="5"*64, rollbackVerified=True,
                      exclusive=True, blocksNewWork=True)
        self.mutate(kind, st)
        sign = self.keys[i].sign(b"CST-DEV-RECOVERY-READBACK-V1\x00"+adapter.canonical(st))
        packet = adapter.canonical(dict(statement=st,signature=sign.hex()))
        return self.override(kind,packet) if self.override else packet

    def snapshot(self):
        return self.client.snapshot(self.attempt,self.runtime)

    def denied(self, reason):
        with self.assertRaisesRegex(Denied,reason):
            self.snapshot()

    def test_positive_keeps_exact_context_and_nonces_fresh(self):
        a,f = self.snapshot()
        b,g = self.snapshot()
        self.assertEqual(a,b)
        self.assertEqual(f,g)
        self.assertEqual(f["scope"], "CST_DEV_SHARED_RUNTIME_COMPLETE")
        self.assertTrue(f["complete_admission_coverage"])
        self.assertEqual(len({x["challenge"] for x in self.requests}),4)

    def test_distinct_identity(self):
        with self.assertRaisesRegex(Denied, "NOT_DISTINCT"):
            adapter.RecoveryReadbackAdapter(self.witnesses[0], self.witnesses[0])

    def test_invalid_signature(self):
        self.override = lambda k,p: adapter.canonical(dict(json.loads(p),signature="0"*128))
        self.denied("SIGNATURE_INVALID")

    def test_replay_wrong_nonce(self):
        first = self.read("inventory", self.witnesses[0], dict(
            scope=adapter.SCOPE, kind="inventory", challenge="0"*64, attempt=self.attempt,
            repository=adapter.REPO,environment="CST-DEV",source=adapter.RECOVERY_HEAD,
            base=adapter.BASE,candidate=adapter.HEAD,image=adapter.TARGET_IMAGE,
            runtimeId=self.runtime.id,runtimeImage=self.runtime.image))
        self.override=lambda k,p:first if k=="inventory" else p
        self.denied("WITNESS_BINDING")

    def test_unlisted_writer(self):
        self.mutate=lambda k,s:s.update(unlistedWriters=1) if k=="inventory" else None
        self.denied("INVENTORY_INCOMPLETE")

    def test_missing_surface(self):
        self.mutate=lambda k,s:s["surfaces"].remove("mcp_route") if k=="inventory" else None
        self.denied("INVENTORY_INCOMPLETE")

    def test_partial_barrier_cannot_be_full(self):
        self.mutate=lambda k,s:s["fenceProofs"].pop("replacement_start_barrier") if k=="state" else None
        self.denied("FENCE_INCOMPLETE")

    def test_no_reuse_of_single_proof_for_multiple_surfaces(self):
        self.mutate=lambda k,s:s.update(fenceProofs={x:"6"*64 for x in adapter.SURFACES}) if k=="state" else None
        self.denied("FENCE_INCOMPLETE")

    def test_active_unreconciled_job(self):
        self.mutate=lambda k,s:s["counts"].update(unreconciled_jobs=1) if k=="state" else None
        self.denied("WORK_NOT_QUIESCENT")

    def test_bool_not_count(self):
        self.mutate=lambda k,s:s["counts"].update(running_jobs=False) if k=="state" else None
        self.denied("WORK_NOT_QUIESCENT")

    def test_missing_rollback(self):
        self.mutate=lambda k,s:s.update(rollbackVerified=False) if k=="state" else None
        self.denied("ROLLBACK_UNVERIFIED")

    def test_stale(self):
        self.mutate=lambda k,s:s.update(observedAt=iso(self.now-timedelta(seconds=31)))
        self.denied("WITNESS_STALE")

    def test_wrong_environment(self):
        self.mutate=lambda k,s:s.update(environment="PROD")
        self.denied("WITNESS_BINDING")

    def test_distinct_inventory(self):
        self.mutate=lambda k,s:s.update(inventorySha256="6"*64) if k=="state" else None
        self.denied("INVENTORY_INCOMPLETE")

    def test_duplicate_json_field(self):
        self.override=lambda k,p:b'{"statement":{},'+p[1:]
        self.denied("DUPLICATE_JSON_KEY")

    def test_admit_uses_real_gate_and_no_activation(self):
        context,_=self.snapshot()
        calls=[]
        @contextmanager
        def lock():
            calls.append("lock")
            yield 1
            calls.append("unlock")
        def official():
            calls.append("official")
            return dict(current_develop=adapter.BASE,candidate_image=adapter.TARGET_IMAGE,
                health_sha="unknown",source_ci_verified=True,
                pr=dict(number=2085,state="open",draft=False,merged=False,
                        mergeable_state="clean",head=dict(sha=adapter.RECOVERY_HEAD,
                            repo=dict(full_name=adapter.REPO)),base=dict(ref="develop",sha=adapter.BASE),
                        user=dict(login="author")),
                reviews=[dict(id=1,user=dict(login="bizportal"),state="APPROVED",
                    commit_id=adapter.RECOVERY_HEAD,author_association="MEMBER",
                    submitted_at=iso(self.now-timedelta(seconds=1)),
                    body=canonical_review(head=adapter.RECOVERY_HEAD,
                         context_digest=digest_context(context),
                         expires=iso(self.now+timedelta(minutes=5))))])
        with patch.object(adapter,"release_lock",lock),patch.object(adapter,"inspect_target",return_value=self.runtime):
            result=self.client.admit(attempt=self.attempt,read_official_inputs=official)
        self.assertEqual(calls,["lock","official","unlock"])
        self.assertEqual(result["decision"],"RECOVERY_EVIDENCE_PASS_ONLY")
        self.assertFalse(result["activation_authorized"])
        self.assertFalse(result["prod_authorized"])

    def test_changed_context_after_official_read_denied(self):
        @contextmanager
        def lock():
            yield 1
        def official():
            self.mutate=lambda k,s:s.update(rollbackSha256="7"*64) if k=="state" else None
            return {key: None for key in ("current_develop","candidate_image","health_sha",
                    "pr","reviews","source_ci_verified")}
        with patch.object(adapter,"release_lock",lock),patch.object(adapter,"inspect_target",return_value=self.runtime):
            with self.assertRaisesRegex(Denied,"CONTEXT_CHANGED"):
                self.client.admit(attempt=self.attempt,read_official_inputs=official)

    @unittest.skipUnless(os.geteuid() == 0, "root-only isolated Unix peer fixture")
    def test_real_unix_peer_and_bounded_frame(self):
        # No system account creation or service install. Disposable AF_UNIX
        # socket only; the child uses an existing unprivileged numeric identity.
        uid = gid = 65534
        witness = adapter.Witness(uid, gid, self.witnesses[0].public_key)
        with tempfile.TemporaryDirectory(prefix="recovery-peer-fixture-") as directory:
            root = adapter.Path(directory)
            os.chmod(root, 0o711)
            path = root / "inventory.sock"
            server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            server.bind(str(path))
            os.chown(path, uid, gid)
            os.chmod(path, 0o600)
            ready_r, ready_w = os.pipe()
            pid = os.fork()
            if pid == 0:
                try:
                    os.close(ready_r)
                    os.setgroups([])
                    os.setgid(gid)
                    os.setuid(uid)
                    server.listen(1)
                    server.settimeout(5)
                    os.write(ready_w, b"1")
                    with server.accept()[0] as peer:
                        peer.settimeout(5)
                        data = b""
                        while True:
                            block = peer.recv(100)
                            if not block:
                                break
                            data += block
                        if data != b'{"challenge":"test"}\n':
                            os._exit(3)
                        peer.sendall(b'fixture-readback')
                    os._exit(0)
                except BaseException:
                    os._exit(2)
            os.close(ready_w)
            server.close()
            try:
                self.assertEqual(os.read(ready_r, 1), b"1")
                with patch.object(adapter, "ROOT", root):
                    self.assertEqual(adapter.socket_read("inventory", witness,
                        {"challenge":"test"}), b"fixture-readback")
            finally:
                os.close(ready_r)
                _, status = os.waitpid(pid, 0)
            self.assertEqual(os.waitstatus_to_exitcode(status), 0)

    def test_missing_socket_fails_closed(self):
        with patch.object(adapter,"ROOT",adapter.Path("/definitely-not-a-cst-runtime")):
            with self.assertRaises(OSError):
                adapter.socket_read("inventory",self.witnesses[0],{})


if __name__ == "__main__":
    unittest.main()
