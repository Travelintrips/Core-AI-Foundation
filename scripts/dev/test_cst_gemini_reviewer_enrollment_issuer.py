"""Isolated issuer fixtures only; no actual custodian, privileges or signer."""
import copy
import unittest
from unittest.mock import Mock
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

from cst_gemini_reviewer_custody_admission import GrantDenied, public_pin
from cst_gemini_reviewer_enrollment import FIXED
from cst_gemini_reviewer_enrollment_issuer import EnrollmentAttestationIssuer
import test_cst_gemini_reviewer_enrollment as enrollment
import test_cst_gemini_reviewer_custody_ledger_contract as fixtures


class IssuerTest(unittest.TestCase):
    def setUp(self):
        self.fixture = enrollment.EnrollmentTest()
        self.fixture.setUp()
        self.scope = self.fixture.scope
        self.key = self.fixture.key
        self.digest = 'ab' * 32
        self.mandate = dict(mandateSha256=self.digest, active=True,
                            scope=dict(self.scope), notBefore=fixtures.NOW-60,
                            expiresAt=fixtures.NOW+900)
        self.read = Mock(side_effect=lambda: copy.deepcopy(self.mandate))
        self.installation = Mock(side_effect=lambda: dict(FIXED, scope=dict(self.scope)))
        self.sign = Mock(side_effect=self.key.sign)
        self.clock = Mock(return_value=fixtures.NOW)

    def issuer(self, **overrides):
        args = dict(expected=self.scope, mandate_digest=self.digest,
                    custodian_key=self.key.public_key(), custodian_pin=public_pin(self.key.public_key()),
                    read_mandate=self.read, read_installation=self.installation,
                    sign=self.sign, clock=self.clock)
        args.update(overrides)
        return EnrollmentAttestationIssuer(**args)

    def test_attestation_accepted_by_existing_gate_and_bounded(self):
        raw = self.issuer().issue()
        gate = self.fixture.gate(read_attestation=lambda: raw)
        evidence = self.fixture.verify(gate)
        self.assertEqual(evidence.expires_at, fixtures.NOW+300)
        self.assertFalse(hasattr(evidence, 'authorized'))
        self.assertEqual(self.sign.call_count, 1)
        self.assertEqual(self.read.call_count, 2)
        self.assertEqual(self.installation.call_count, 2)

    def test_short_mandate_bounds_expiry(self):
        self.mandate['expiresAt'] = fixtures.NOW+15
        raw = self.issuer().issue()
        evidence = self.fixture.verify(self.fixture.gate(read_attestation=lambda: raw))
        self.assertEqual(evidence.expires_at, fixtures.NOW+15)

    def test_absent_revoked_wrong_scope_and_expired_deny_before_sign(self):
        for change in (dict(active=False), dict(active=1), dict(mandateSha256='c'*64),
                       dict(scope=dict(self.scope, servicePrincipalId='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa')),
                       dict(expiresAt=fixtures.NOW), dict(notBefore=fixtures.NOW+1)):
            with self.subTest(change=change):
                self.read.side_effect = None
                self.read.return_value = dict(self.mandate, **change)
                with self.assertRaises(GrantDenied):
                    self.issuer().issue()
        self.sign.assert_not_called()

    def test_business_approval_cannot_substitute_for_technical_mandate(self):
        with self.assertRaisesRegex(GrantDenied, 'ENROLLMENT_BUSINESS_APPROVAL_NOT_MANDATE'):
            self.issuer(mandate_digest=self.scope['approvalSha256'])
        self.sign.assert_not_called()

    def test_installation_mismatch_before_sign(self):
        self.installation.side_effect = None
        self.installation.return_value = dict(FIXED, scope=dict(self.scope, brokerUid=9999))
        with self.assertRaisesRegex(GrantDenied, 'ENROLLMENT_INSTALLATION_MISMATCH'):
            self.issuer().issue()
        self.sign.assert_not_called()

    def test_revocation_or_scope_change_during_sign(self):
        def sign_and_revoke(msg):
            self.mandate['active'] = False
            return self.key.sign(msg)
        self.sign.side_effect = sign_and_revoke
        with self.assertRaises(GrantDenied):
            self.issuer().issue()
        self.assertEqual(self.sign.call_count, 1)

    def test_mandate_expiry_change_in_same_mutable_object_denied(self):
        self.read.side_effect = lambda: self.mandate
        def sign_and_change(msg):
            self.mandate['expiresAt'] += 10
            return self.key.sign(msg)
        self.sign.side_effect = sign_and_change
        with self.assertRaisesRegex(GrantDenied, 'ENROLLMENT_MANDATE_CHANGED'):
            self.issuer().issue()

    def test_installation_change_after_sign_denied(self):
        self.installation.side_effect = [dict(FIXED, scope=dict(self.scope)), None]
        with self.assertRaisesRegex(GrantDenied, 'ENROLLMENT_INSTALLATION_MISMATCH'):
            self.issuer().issue()

    def test_wrong_signer_and_malformed_signature_denied(self):
        for signer in (Ed25519PrivateKey.generate().sign, lambda _: b'short'):
            with self.subTest(signer=signer), self.assertRaises(GrantDenied):
                self.issuer(sign=signer).issue()

    def test_expiry_and_clock_backwards_during_sign_denied(self):
        for later in (fixtures.NOW+300, fixtures.NOW-1):
            self.clock.side_effect = [fixtures.NOW, later]
            with self.assertRaises(GrantDenied):
                self.issuer().issue()

    def test_backend_error_redacted_and_no_caller_supplied_scope(self):
        self.read.side_effect = RuntimeError('fixture-sensitive-detail')
        with self.assertRaisesRegex(GrantDenied, '^ENROLLMENT_ISSUER_BACKEND_DENIED$'):
            self.issuer().issue()
        with self.assertRaises(TypeError):
            self.issuer().issue(scope=self.scope)
        self.sign.assert_not_called()


if __name__ == '__main__':
    unittest.main()
