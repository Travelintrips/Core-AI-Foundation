import unittest
from unittest.mock import Mock
from dataclasses import replace

from cst_gemini_reviewer_authority_lookup import AuthorityLookup
from cst_gemini_reviewer_custody_admission import GrantDenied
import test_cst_gemini_reviewer_custody_ledger_contract as f


class AuthorityLookupTest(unittest.TestCase):
    def setUp(self):
        fixture = f.LedgerContractTest()
        fixture.setUp()
        self.args = fixture.make()
        self.ref = ("123", "a"*40, "b"*40)
        self.envelopes = Mock(return_value=(self.args["context_raw"], self.args["grant_raw"]))
        self.artifacts = Mock(return_value=(f.BUNDLE, f.WORKFLOW, *self.ref[1:]))
        self.clock = Mock(return_value=f.NOW)
        self.lookup = AuthorityLookup(self.envelopes, self.artifacts, self.clock,
                                      **{k:self.args[k] for k in ("context_key","context_pin","grant_key","grant_pin","ledger_pin")})

    def test_verified_fixture_and_double_lookup(self):
        e = self.lookup(*self.ref)
        self.assertEqual(e.source_bundle, f.BUNDLE)
        self.assertEqual(self.envelopes.call_count, 2)
        self.artifacts.assert_called_once_with(*self.ref)
        self.assertFalse(hasattr(e, "authorized"))

    def test_wrong_pin(self):
        with self.assertRaises(GrantDenied):
            replace(self.lookup, context_pin="0"*64)

    def test_wrong_run(self):
        with self.assertRaises(GrantDenied):
            self.lookup("124", *self.ref[1:])
        self.artifacts.assert_not_called()

    def test_changed_envelopes(self):
        self.envelopes.side_effect = [self.envelopes.return_value, (b"changed", self.args["grant_raw"])]
        with self.assertRaises(GrantDenied):
            self.lookup(*self.ref)

    def test_expiry_during_readback(self):
        self.clock.side_effect = [f.NOW, f.NOW+60]
        with self.assertRaises(GrantDenied):
            self.lookup(*self.ref)

    def test_bad_independent_artifact(self):
        self.artifacts.return_value = (b"wrong", f.WORKFLOW, *self.ref[1:])
        with self.assertRaises(GrantDenied):
            self.lookup(*self.ref)

    def test_issuer_unavailable(self):
        self.envelopes.side_effect = TimeoutError
        with self.assertRaises(GrantDenied):
            self.lookup(*self.ref)
        self.artifacts.assert_not_called()
