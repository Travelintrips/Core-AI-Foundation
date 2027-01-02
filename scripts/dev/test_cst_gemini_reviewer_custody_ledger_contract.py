"""Offline contract fixtures. No operational key, ledger, or credential."""
import base64
import hashlib
import unittest
from unittest.mock import patch
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cst_team_onejob_peercred import PeerVerdict
import cst_gemini_reviewer_custody_admission as a
import cst_gemini_reviewer_custody_ledger_contract as c

NOW=1700000000
BUNDLE=b"dummy source fixture"
WORKFLOW=b"dummy workflow fixture"
def digest(x): return hashlib.sha256(x).hexdigest()
BINDING=dict(runId="123",sourceSha="a"*40,workflowSha="b"*40,
             sourceBundleSha256=digest(BUNDLE),workflowArtifactSha256=digest(WORKFLOW),
             policySha256="c"*64,approvalSha256="d"*64,isolationSha256="e"*64,
             receiverUid=1001,receiverGid=1001,brokerUid=1002,brokerGid=1002)

class LedgerContractTest(unittest.TestCase):
    def setUp(self):
        self.ck,self.gk,self.lk=[Ed25519PrivateKey.generate() for _ in range(3)]
        self.ctx=dict(version=1,namespace=c.NAMESPACE,binding=BINDING,issuedAt=NOW-20,expiresAt=NOW+80)
        self.grant=dict(a.FIXED,**BINDING,nonce="f"*32,issuedAt=NOW-10,expiresAt=NOW+60)
        self.receipt=dict(version=1,namespace=c.NAMESPACE,state="RESERVED",
            reservationId="11111111-1111-4111-8111-111111111111",runId="123",nonce="f"*32,
            grantDigest=digest(a.DOMAIN+a.canonical(self.grant)),committedAt=NOW-5,expiresAt=NOW+60)

    def sign(self,k,domain,field,obj):
        sig=k.sign(domain+a.canonical(obj))
        return a.canonical({field:obj,"signature":base64.b64encode(sig).decode()})

    def make(self,context=None,grant=None,receipt=None,**extra):
        cr=self.sign(self.ck,c.CONTEXT_DOMAIN,"context",self.ctx if context is None else context)
        gr=self.sign(self.gk,a.DOMAIN,"grant",self.grant if grant is None else grant)
        rr=self.sign(self.lk,c.LEDGER_DOMAIN,"reservation",self.receipt if receipt is None else receipt)
        args=dict(context_raw=cr,grant_raw=gr,receipt_raw=rr,readback_raw=rr,
            context_key=self.ck.public_key(),context_pin=a.public_pin(self.ck.public_key()),
            grant_key=self.gk.public_key(),grant_pin=a.public_pin(self.gk.public_key()),
            ledger_key=self.lk.public_key(),ledger_pin=a.public_pin(self.lk.public_key()),
            source_bundle=BUNDLE,workflow_artifact=WORKFLOW,actual_source_sha="a"*40,
            actual_workflow_sha="b"*40,connection=object(),now=NOW)
        args.update(extra)
        return args

    def verify(self,args,peer=True,uid=1002,gid=1002):
        with patch.object(c.os,"geteuid",return_value=uid),patch.object(c.os,"getegid",return_value=gid), \
             patch.object(c,"verify_unix_peer",return_value=PeerVerdict(peer,"fixture")) as check:
            result=c.verify_reservation_evidence(**args)
            check.assert_called_once_with(args["connection"],expected_uid=1001,expected_gid=1001)
            return result

    def reject(self,args,**kwargs):
        with self.assertRaises(a.GrantDenied): self.verify(args,**kwargs)

    def test_valid_fixture_is_evidence_not_authority(self):
        e=self.verify(self.make())
        self.assertEqual(e.reservation_id,self.receipt["reservationId"])
        self.assertFalse(hasattr(e,"authorized"))

    def test_distinct_pins_required(self):
        self.reject(self.make(context_pin=a.public_pin(self.gk.public_key()),context_key=self.gk.public_key()))

    def test_context_signature_wrong_domain(self):
        raw=self.sign(self.ck,c.LEDGER_DOMAIN,"context",self.ctx)
        self.reject(self.make(context_raw=raw))

    def test_context_expired(self):
        self.reject(self.make(context=dict(self.ctx,expiresAt=NOW)))

    def test_artifact_and_commit_binding_mismatch(self):
        for kw in (dict(source_bundle=b"wrong"),dict(workflow_artifact=b"wrong"),
                   dict(actual_source_sha="0"*40),dict(actual_workflow_sha="0"*40)):
            self.reject(self.make(**kw))

    def test_kernel_peer_or_broker_identity_wrong(self):
        self.reject(self.make(),peer=False)
        self.reject(self.make(),uid=0)
        self.reject(self.make(),gid=1001)

    def test_grant_outlives_context(self):
        self.reject(self.make(context=dict(self.ctx,expiresAt=NOW+30)))

    def test_receipt_wrong_namespace_or_state(self):
        for changes in (dict(namespace="unrelated-callback"),dict(state="CONSUMED"),dict(state="FAILED"),
                        dict(reservationId="bad")):
            self.reject(self.make(receipt=dict(self.receipt,**changes)))

    def test_receipt_wrong_correlation(self):
        for changes in (dict(runId="124"),dict(nonce="0"*32),dict(grantDigest="0"*64),
                        dict(expiresAt=NOW+61)):
            self.reject(self.make(receipt=dict(self.receipt,**changes)))

    def test_receipt_invalid_time(self):
        for t in (NOW-11,NOW+1,True):
            self.reject(self.make(receipt=dict(self.receipt,committedAt=t)))

    def test_receipt_wrong_signer(self):
        raw=self.sign(self.gk,c.LEDGER_DOMAIN,"reservation",self.receipt)
        self.reject(self.make(receipt_raw=raw,readback_raw=raw))

    def test_missing_or_mismatched_readback(self):
        self.reject(self.make(readback_raw=b""))
        self.reject(self.make(readback_raw=None))

if __name__=="__main__":
    unittest.main()
