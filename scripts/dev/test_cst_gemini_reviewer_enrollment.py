"""R70 enrollment fixtures. No live credentials, issuer, roles, or sockets."""
import unittest
from unittest.mock import Mock
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

from cst_gemini_reviewer_custody_admission import GrantDenied, public_pin
from cst_gemini_reviewer_enrollment import (
    EnrollmentGate, EnrollmentEvidence, ENROLLMENT_DOMAIN, FIXED,
    CONTEXT_FIELDS, PEER_FIELDS, PIN_FIELDS,
)
from cst_gemini_reviewer_custody_runtime import AdmissionCoordinator, AuthorityEvidence
import test_cst_gemini_reviewer_custody_ledger_contract as fixtures
import test_cst_gemini_reviewer_custody_runtime as runtime_fixtures


class EnrollmentTest(unittest.TestCase):
    def setUp(self):
        self.runtime = runtime_fixtures.RuntimeTest()
        self.runtime.setUp()
        self.f = self.runtime.f
        self.key = Ed25519PrivateKey.generate()
        self.scope = dict(
            {k:fixtures.BINDING[k] for k in CONTEXT_FIELDS},
            custodianId="fixture-custodian",
            servicePrincipalId="12345678-1234-4234-8234-123456789abc",
            contextPin=self.runtime.args["context_pin"],
            grantPin=self.runtime.args["grant_pin"],
            ledgerPin=self.runtime.args["ledger_pin"],
            authorityUid=1004,authorityGid=1004,ledgerUid=1003,ledgerGid=1003,
        )
        self.statement = dict(FIXED,scope=dict(self.scope),
                              issuedAt=fixtures.NOW-20,expiresAt=fixtures.NOW+90)
        self.attestation = Mock(return_value=self.sign())
        self.installation = Mock(return_value=dict(FIXED,scope=dict(self.scope)))

    def sign(self, obj=None, key=None):
        return self.f.sign(key or self.key,ENROLLMENT_DOMAIN,"enrollment",
                           self.statement if obj is None else obj)

    def gate(self, **overrides):
        kw=dict(expected=self.scope,custodian_key=self.key.public_key(),
                custodian_pin=public_pin(self.key.public_key()),
                read_attestation=self.attestation,read_installation=self.installation)
        kw.update(overrides)
        return EnrollmentGate(**kw)

    def verify(self, gate=None, **overrides):
        kw=dict(source_sha=fixtures.BINDING["sourceSha"],workflow_sha=fixtures.BINDING["workflowSha"],
                peers=tuple(self.scope[k] for k in PEER_FIELDS),
                pins=tuple(self.scope[k] for k in PIN_FIELDS),clock=lambda:fixtures.NOW)
        kw.update(overrides)
        return (gate or self.gate()).verify(**kw)

    def coordinator(self, gate=None):
        r=self.runtime
        trust={k:r.args[k] for k in ("context_key","context_pin","grant_key","grant_pin","ledger_key","ledger_pin")}
        r.coordinator=AdmissionCoordinator.from_enrollment(
            enrollment_gate=gate or self.gate(),writer=r.w,reader=r.r,
            resolver=r.resolver,ledger=r.ledger,broker_uid=1002,broker_gid=1002,
            receiver_uid=1001,receiver_gid=1001,**trust)
        return r.coordinator

    def test_verified_metadata_is_not_authorization(self):
        e=self.verify()
        self.assertIs(type(e),EnrollmentEvidence)
        self.assertFalse(hasattr(e,"authorized"))
        self.assertEqual(self.attestation.call_count,2)
        self.assertEqual(self.installation.call_count,2)

    def test_runtime_binding_rejected_before_attestation(self):
        for changes in (dict(source_sha="f"*40),dict(workflow_sha="f"*40),
                        dict(peers=(0,)*8),dict(pins=("f"*64,)*3)):
            with self.subTest(changes=changes),self.assertRaises(GrantDenied):
                self.verify(**changes)
        self.attestation.assert_not_called()

    def test_scope_mutation_or_wrong_custodian_signature_denied(self):
        for statement,key in (
            (dict(self.statement,environment="production"),self.key),
            (dict(self.statement,scope=dict(self.scope,servicePrincipalId="aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")),self.key),
            (self.statement,self.f.gk),
        ):
            self.attestation.return_value=self.sign(statement,key)
            with self.assertRaises(GrantDenied):
                self.verify()
        self.installation.assert_not_called()

    def test_pin_and_peer_role_separation(self):
        for change in (dict(contextPin=self.scope["grantPin"]),
                       dict(contextPin=public_pin(self.key.public_key())),
                       dict(authorityUid=self.scope["brokerUid"]),
                       dict(ledgerGid=self.scope["receiverGid"])):
            with self.assertRaises(GrantDenied):
                self.gate(expected=dict(self.scope,**change))

    def test_live_installation_mismatch(self):
        for change in (dict(writerRole="postgres"),dict(credentialSocket="/tmp/fixture.sock"),
                       dict(scope=dict(self.scope,ledgerPin="0"*64))):
            self.installation.return_value=dict(FIXED,scope=dict(self.scope))|change
            with self.assertRaises(GrantDenied):
                self.verify()

    def test_attestation_or_live_installation_changes_fail_closed(self):
        correct=dict(FIXED,scope=dict(self.scope))
        self.attestation.side_effect=[self.sign(),b"changed"]
        with self.assertRaises(GrantDenied):
            self.verify()
        self.attestation.side_effect=None
        self.installation.side_effect=[correct,dict(correct,readerRole="postgres")]
        with self.assertRaises(GrantDenied):
            self.verify()

    def test_expired_and_expiry_during_read_denied(self):
        self.attestation.return_value=self.sign(dict(self.statement,expiresAt=fixtures.NOW))
        with self.assertRaises(GrantDenied):
            self.verify()
        self.attestation.return_value=self.sign()
        with self.assertRaises(GrantDenied):
            self.verify(clock=Mock(side_effect=[fixtures.NOW,fixtures.NOW+90]))

    def test_backend_error_redacted(self):
        self.installation.side_effect=GrantDenied("fixture sensitive backend details")
        with self.assertRaisesRegex(GrantDenied,"^ENROLLMENT_READ_DENIED$"):
            self.verify()

    def test_gate_scope_copied(self):
        gate=self.gate()
        self.scope["sourceSha"]="f"*40
        self.verify(gate=gate)

    def test_enrolled_existing_broker_reserves_once(self):
        self.coordinator()
        e=self.runtime.reserve()
        self.assertEqual(e.reservation_id,self.f.receipt["reservationId"])
        self.assertEqual(self.runtime.w.committed,1)
        self.assertEqual(self.attestation.call_count,2)

    def test_invalid_enrollment_denies_before_resolver_or_write(self):
        self.coordinator()
        self.installation.return_value=dict(FIXED,scope=dict(self.scope,servicePrincipalId="wrong"))
        with self.assertRaises(GrantDenied):
            self.runtime.reserve()
        self.runtime.resolver.resolve.assert_not_called()
        self.assertEqual(self.runtime.w.writes,0)

    def test_valid_other_policy_context_not_admitted(self):
        self.coordinator()
        binding=dict(fixtures.BINDING,policySha256="0"*64)
        args=self.f.make(context=dict(self.f.ctx,binding=binding),
                         grant=dict(self.f.grant,**binding))
        self.runtime.resolver.resolve.return_value=AuthorityEvidence(**{
            k:args[k] for k in AuthorityEvidence.__dataclass_fields__})
        with self.assertRaisesRegex(GrantDenied,"^ENROLLMENT_CONTEXT_BINDING$"):
            self.runtime.reserve()
        self.assertEqual(self.runtime.w.writes,0)

    def test_other_signed_artifact_not_admitted(self):
        self.coordinator()
        bundle=b"another fixture bundle"
        binding=dict(fixtures.BINDING,sourceBundleSha256=fixtures.digest(bundle))
        args=self.f.make(context=dict(self.f.ctx,binding=binding),
                         grant=dict(self.f.grant,**binding),source_bundle=bundle)
        self.runtime.resolver.resolve.return_value=AuthorityEvidence(**{
            k:args[k] for k in AuthorityEvidence.__dataclass_fields__})
        with self.assertRaisesRegex(GrantDenied,"^ENROLLMENT_CONTEXT_BINDING$"):
            self.runtime.reserve()
        self.assertEqual(self.runtime.w.writes,0)

    def test_nonbytes_second_attestation_denied(self):
        signed=self.sign()
        self.attestation.side_effect=[signed,bytearray(signed)]
        with self.assertRaisesRegex(GrantDenied,"^ENROLLMENT_CHANGED$"):
            self.verify()

    def test_grant_must_not_outlive_attestation(self):
        self.coordinator()
        self.attestation.return_value=self.sign(dict(self.statement,expiresAt=fixtures.NOW+30))
        with self.assertRaisesRegex(GrantDenied,"^ENROLLMENT_GRANT_OUTLIVES_ATTESTATION$"):
            self.runtime.reserve()
        self.assertEqual(self.runtime.w.writes,0)

    def test_enrollment_factory_never_falls_back(self):
        with self.assertRaisesRegex(GrantDenied,"^RUNTIME_ENROLLMENT_REQUIRED$"):
            AdmissionCoordinator.from_enrollment(enrollment_gate=None)
