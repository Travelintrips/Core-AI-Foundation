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

    def test_no_caller_selected_intent(self):
        code, result = controller.command(["reserve", "--intent", "35698828-28d1-46d9-8223-5cd82aa50364"])
        self.assertEqual(code, 2)
        self.assertFalse(result["executionPermitted"])


if __name__ == "__main__":
    unittest.main()
