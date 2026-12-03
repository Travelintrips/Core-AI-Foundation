"""Safe staged controller tests; no real external state."""
import unittest
from unittest.mock import patch
import gpt02_1782_reader_attempt as controller


class InspectOnlyControllerTests(unittest.TestCase):
    def test_no_args_rejected(self):
        code, result = controller.command([])
        self.assertEqual(code, 2)
        self.assertFalse(result["executionPermitted"])

    def test_unknown_argument_rejected(self):
        code, result = controller.command(["inspect", "--backup", "/etc/nginx/other"])
        self.assertEqual(code, 2)
        self.assertFalse(result["executionPermitted"])

    def test_clean_absent_registry_is_not_pass(self):
        with patch.object(controller.context, "inspect_registry", return_value={
            "scope": controller.SCOPE, "state": "IDLE_CLOSED_UNVERIFIED",
            "readerE2eVerified": False, "jobCheckpointChanged": False}):
            code, result = controller.command(["inspect"])
        self.assertEqual(code, 0)
        self.assertFalse(result["executionPermitted"])
        self.assertFalse(result["readerE2eVerified"])

    def test_corrupt_registry_remains_blocked(self):
        with patch.object(controller.context, "inspect_registry", return_value={
            "scope": controller.SCOPE, "state": "UNRESOLVED", "code": "COORDINATION_UNRESOLVED",
            "readerE2eVerified": False, "jobCheckpointChanged": False}):
            code, result = controller.command(["inspect"])
        self.assertEqual(code, 2)
        self.assertFalse(result["executionPermitted"])

    def test_os_error_is_redacted(self):
        with patch.object(controller.context, "inspect_registry", side_effect=OSError("sensitive")):
            code, result = controller.command(["inspect"])
        self.assertEqual(code, 2)
        self.assertNotIn("sensitive", str(result))

    def test_no_public_mutation(self):
        with patch.object(controller.context, "inspect_registry", side_effect=AssertionError("must not read")):
            for action in sorted(controller.UNIMPLEMENTED):
                code, result = controller.command([action])
                self.assertEqual(code, 3)
                self.assertEqual(result["state"], "PHASE_NOT_IMPLEMENTED")
                self.assertFalse(result["executionPermitted"])
                self.assertFalse(result["readerE2eVerified"])

    def test_runtime_bundle_audit_reports_missing_and_drift_without_mutation(self):
        from gpt02_1782_generation_install_audit_readonly import InstalledFamilyAudit
        record=InstalledFamilyAudit(
            "CORE_SOURCE_FAMILY_INCOMPLETE",
            ("readiness",),("context",),("boot","primary"),
        )
        with patch.object(controller,"audit_installed_generation_family",return_value=record):
            code,report=controller.command(["audit-bundle"])
        self.assertEqual(code,2)
        self.assertEqual(report["missing"],["context"])
        self.assertEqual(report["mismatched"],["boot","primary"])
        self.assertFalse(report["executionPermitted"])
        self.assertFalse(report["reservePermitted"])
        self.assertFalse(report["readerE2eVerified"])

    def test_even_complete_installed_source_cannot_grant_opening(self):
        from gpt02_1782_generation_install_audit_readonly import InstalledFamilyAudit
        record=InstalledFamilyAudit(
            "CORE_SOURCE_FAMILY_MATCHED_NOT_AUTHORITY",("context","boot"),(),(),
        )
        with patch.object(controller,"audit_installed_generation_family",return_value=record):
            code,report=controller.command(["audit-bundle"])
        self.assertEqual(code,0)
        self.assertFalse(report["executionPermitted"])
        self.assertFalse(report["reservePermitted"])
        self.assertFalse(report["realOwnerAuthorized"])
        self.assertFalse(report["allGenerationDependenciesVerified"])

    def test_bundle_audit_cannot_accept_user_selected_source(self):
        code,report=controller.command(["audit-bundle","--path","/tmp/fake"])
        self.assertEqual(code,2)
        self.assertFalse(report["executionPermitted"])

    def test_no_caller_selected_intent(self):
        code, result = controller.command(["reserve", "--intent", "35698828-28d1-46d9-8223-5cd82aa50364"])
        self.assertEqual(code, 2)
        self.assertFalse(result["executionPermitted"])


if __name__ == "__main__":
    unittest.main()
