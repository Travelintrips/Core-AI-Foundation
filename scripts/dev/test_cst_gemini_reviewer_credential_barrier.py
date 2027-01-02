import unittest
from unittest.mock import patch
from cst_gemini_reviewer_credential_barrier import prepare, deliver
from cst_gemini_reviewer_custody_runtime import AdmissionCoordinator
from cst_gemini_reviewer_custody_admission import GrantDenied

class BarrierTest(unittest.TestCase):
    def test_delivery_inert(self):
        with self.assertRaises(GrantDenied):
            deliver()
    def test_invalid_coordinator(self):
        with self.assertRaises(GrantDenied):
            prepare(None, {"action":"deliver"}, object())
    def test_preflight_cannot_reserve(self):
        with self.assertRaises(GrantDenied):
            prepare(None, {"action":"preflight"}, object.__new__(AdmissionCoordinator))
    def test_evidence_only(self):
        c = object.__new__(AdmissionCoordinator)
        meta = {"action":"deliver"}
        evidence = object()
        with patch.object(c, "reserve", return_value=evidence) as reserve, patch("cst_gemini_reviewer_credential_barrier._session_live") as live:
            self.assertIs(prepare(None, meta, c), evidence)
            reserve.assert_called_once_with(None, meta)
            live.assert_called_once_with(None)
