"""Offline service boundary tests. Ephemeral fixture keys; no native receipts."""
import contextlib
import unittest
from unittest.mock import patch
import cst_gemini_reviewer_custody_ledger_contract as contract
import cst_gemini_reviewer_custody_repository as repo
import cst_gemini_reviewer_custody_readback as readback
import test_cst_gemini_reviewer_custody_ledger_contract as fixtures
from cst_gemini_reviewer_custody_admission import GrantDenied
from cst_team_onejob_peercred import PeerVerdict


class Connection:
    autocommit=True
    def __init__(self, role, row, now=fixtures.NOW):
        self.role,self.row,self.now=role,row,now
        self.on_transaction=False
        self.committed=0
        self.writes=0
        self.error=False

    @contextlib.contextmanager
    def transaction(self):
        assert not self.on_transaction
        self.on_transaction=True
        try:
            yield
        except Exception:
            raise
        else:
            self.committed+=1
        finally:
            self.on_transaction=False

    def execute(self, query, args=()):
        if "current_user" in query:
            result=(self.role,self.now)
        else:
            assert self.on_transaction
            if "INSERT" in query:
                self.writes+=1
                if self.error:
                    raise RuntimeError("fixture failure")
            result=self.row
        return type("Result",(),{"fetchone":lambda self:result})()


class CustodyRepositoryTest(unittest.TestCase):
    def setUp(self):
        self.f=fixtures.LedgerContractTest()
        self.f.setUp()
        r=self.f.receipt
        self.row=(contract.NAMESPACE,r["reservationId"],r["runId"],r["nonce"],
                  r["grantDigest"],r["committedAt"],r["expiresAt"])
        self.w=Connection(repo.WRITER,self.row)
        self.r=Connection(repo.READER,self.row)

    def reserve(self, **override):
        kwargs=self.f.make()
        for field in ("receipt_raw","readback_raw","ledger_key","now"):
            kwargs.pop(field)
        kwargs.update(override)
        with patch.object(contract.os,"geteuid",return_value=1002), \
             patch.object(contract.os,"getegid",return_value=1002), \
             patch.object(contract,"verify_unix_peer",return_value=PeerVerdict(True,"fixture")):
            return repo.reserve_verified_context(self.w,self.r,**kwargs)

    def test_verified_context_before_write_and_commit_readback(self):
        result=self.reserve()
        self.assertEqual(result.reservation_id,self.row[1])
        self.assertEqual((self.w.writes,self.w.committed,self.r.committed),(1,1,1))
        self.assertFalse(hasattr(result,"authorized"))

    def test_tampered_context_rejects_before_write(self):
        with self.assertRaises(GrantDenied): self.reserve(context_raw=b"tampered")
        self.assertEqual(self.w.writes,0)

    def test_wrong_reader_rejects_before_write(self):
        self.r.role="other"
        with self.assertRaises(GrantDenied): self.reserve()
        self.assertEqual(self.w.writes,0)

    def test_insert_failure_no_commit(self):
        self.w.error=True
        with self.assertRaises(GrantDenied): self.reserve()
        self.assertEqual(self.w.committed,0)

    def test_mismatch_denies_despite_committed_tombstone(self):
        self.r.row=(*self.row[:4],"0"*64,*self.row[5:])
        with self.assertRaises(GrantDenied): self.reserve()
        self.assertEqual(self.w.committed,1)

    def test_expired_readback_denied(self):
        self.r.now=self.row[-1]
        with self.assertRaises(GrantDenied): self.reserve()

    def make_readback(self):
        a=self.f.make()
        return readback.LedgerReadback(reader=self.r,signer=self.f.lk,
            ledger_pin=a["ledger_pin"],context_pin=a["context_pin"],grant_pin=a["grant_pin"],
            broker_uid=1002,broker_gid=1002,service_uid=1003,service_gid=1003)

    def read(self,service,peer=True,**changes):
        args=dict(reservation_id=self.row[1],run_id=self.row[2],nonce=self.row[3],digest=self.row[4])
        args.update(changes)
        with patch.object(readback.os,"geteuid",return_value=1003), \
             patch.object(readback.os,"getegid",return_value=1003), \
             patch.object(readback,"verify_unix_peer",return_value=PeerVerdict(peer,"fixture")):
            return service.read(object(),**args)

    def test_readback_signature_same_byte_fixture(self):
        service=self.make_readback()
        first=self.read(service)
        self.assertEqual(first,self.read(service))
        self.assertEqual(self.f.verify(self.f.make(receipt_raw=first,readback_raw=first)).reservation_id,self.row[1])

    def test_readback_wrong_peer_and_digest_and_missing_and_expired(self):
        service=self.make_readback()
        with self.assertRaises(GrantDenied): self.read(service,peer=False)
        with self.assertRaises(GrantDenied): self.read(service,digest="0"*64)
        self.r.row=None
        with self.assertRaises(GrantDenied): self.read(service)
        self.r.row=self.row
        self.r.now=self.row[-1]
        with self.assertRaises(GrantDenied): self.read(service)

    def test_expiry_between_read_and_sign_denied(self):
        service=self.make_readback()
        with patch.object(readback,"_role_and_clock",side_effect=[self.row[-1]-1,self.row[-1]]):
            with self.assertRaises(GrantDenied):
                self.read(service)

    def test_source_has_no_operational_entrypoint_or_key_loading(self):
        import ast
        import pathlib
        forbidden={"open","load_pem_private_key","load_ssh_private_key","getenv",
                   "socket","listen","bind","accept","connect","main"}
        for module in (repo,readback):
            tree=ast.parse(pathlib.Path(module.__file__).read_text())
            calls={n.func.id if isinstance(n.func,ast.Name) else n.func.attr
                   for n in ast.walk(tree) if isinstance(n,ast.Call)
                   and isinstance(n.func,(ast.Name,ast.Attribute))}
            self.assertFalse(forbidden & calls)
        self.assertFalse(hasattr(repo.CommittedReservation,"authorized"))
