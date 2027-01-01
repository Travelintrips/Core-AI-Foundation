"""Offline fixture tests only. No operational signer, credential or broker."""
import base64
import json
import unittest

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

import cst_gemini_reviewer_custody_admission as a

NOW = 1700000000
EXPECTED = dict(runId="123", sourceSha="a"*40, workflowSha="b"*40,
                sourceBundleSha256="1"*64, workflowArtifactSha256="2"*64, policySha256="c"*64, approvalSha256="d"*64,
                isolationSha256="e"*64, receiverUid=1001, receiverGid=1001,
                brokerUid=1002, brokerGid=1002)

class GrantTest(unittest.TestCase):
    def setUp(self):
        self.key = Ed25519PrivateKey.generate()  # disposable, in-memory fixture
        self.public = self.key.public_key()
        self.pin = a.public_pin(self.public)
        self.grant = dict(a.FIXED, **EXPECTED, nonce="f"*32,
                          issuedAt=NOW-10, expiresAt=NOW+60)

    def envelope(self, **changes):
        g = dict(self.grant, **changes)
        sig = self.key.sign(a.DOMAIN+a.canonical(g))
        return a.canonical(dict(grant=g, signature=base64.b64encode(sig).decode("ascii")))

    def verify(self, raw=None, **kwargs):
        params=dict(trusted_key=self.public, trusted_pin=self.pin, expected=EXPECTED, now=NOW)
        params.update(kwargs)
        return a.verify_grant(self.envelope() if raw is None else raw, **params)

    def reject(self, raw=None, **kwargs):
        with self.assertRaises(a.GrantDenied):
            self.verify(raw, **kwargs)

    def test_valid_fixture(self):
        result=self.verify()
        self.assertEqual(result.nonce,"f"*32)
        self.assertEqual(result.expires_at,NOW+60)
        self.assertEqual(len(result.digest),64)

    def test_wrong_pin(self):
        self.reject(trusted_pin="0"*64)

    def test_other_trusted_key_cannot_verify(self):
        other=Ed25519PrivateKey.generate().public_key()
        self.reject(trusted_key=other,trusted_pin=a.public_pin(other))

    def test_tampered_signature(self):
        env=json.loads(self.envelope())
        env["signature"]=base64.b64encode(b"\x00"*64).decode()
        self.reject(a.canonical(env))

    def test_tampered_grant(self):
        env=json.loads(self.envelope())
        env["grant"]["nonce"]="0"*32
        self.reject(a.canonical(env))

    def test_exact_bindings(self):
        for k in ("sourceSha","workflowSha","sourceBundleSha256","workflowArtifactSha256","policySha256","approvalSha256","isolationSha256","runId"):
            v="0"*len(EXPECTED[k]) if k!="runId" else "124"
            with self.subTest(field=k):
                self.reject(self.envelope(**{k:v}))

    def test_fixed_scope(self):
        for k,v in (("reviewer","main"),("profile","google:other"),("environment","production"),
                    ("attempt",2),("attempt",True),("audience","different"),("version",2)):
            with self.subTest(field=k):
                self.reject(self.envelope(**{k:v}))

    def test_ttl_rejections(self):
        for changes in (dict(expiresAt=NOW),dict(issuedAt=NOW+1),
                        dict(expiresAt=NOW+301),dict(issuedAt=True)):
            self.reject(self.envelope(**changes))

    def test_unsafe_or_shared_ids(self):
        for k,v in (("receiverUid",0),("receiverUid",True),("receiverUid",1002),
                    ("receiverGid",1002),("brokerUid",60001)):
            ctx=dict(EXPECTED,**{k:v})
            self.reject(self.envelope(**{k:v}),expected=ctx)

    def test_invalid_nonce(self):
        self.reject(self.envelope(nonce="bad"))

    def test_unknown_field(self):
        self.reject(self.envelope(extra="no"))

    def test_duplicate_field(self):
        raw=self.envelope().replace(b'"attempt":1',b'"attempt":1,"attempt":1',1)
        self.reject(raw)

    def test_noncanonical_envelope(self):
        self.reject(b" "+self.envelope())

    def test_invalid_envelope(self):
        for raw in (b"",b"[]",b"{}",b"\xff",b"x"*8193,b'{"grant":NaN,"signature":"x"}'):
            self.reject(raw)

    def test_missing_expected_context(self):
        self.reject(expected={})
        self.reject(expected=dict(EXPECTED,new="x"))

    def test_no_replay_authority_claim(self):
        # Repeated cryptographic verification is intentionally not admission.
        # Operational caller must use an independent durable nonce ledger.
        self.assertEqual(self.verify(),self.verify())
        self.assertFalse(hasattr(a,"authorize_delivery"))

if __name__ == "__main__":
    unittest.main()
