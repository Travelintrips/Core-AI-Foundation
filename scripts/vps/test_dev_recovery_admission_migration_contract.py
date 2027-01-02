"""Offline source contract; real SQL behavior is tested in disposable PG17."""
import re
import unittest
from pathlib import Path

SQL = (Path(__file__).resolve().parents[1] / "migrations/20261231_core_ai_dev_recovery_admission_fence_DEV_ONLY.sql").read_text()


class AdmissionMigrationContract(unittest.TestCase):
    def test_fixed_scope_and_no_auth_or_presence_trigger(self):
        arrays = re.findall(r"FOREACH target IN ARRAY ARRAY\[(.*?)\] LOOP", SQL, re.S)
        self.assertEqual(len(arrays), 2)
        expected = {"ai_jobs","ai_coding_tasks","ai_coding_runs","ai_coding_autonomous_tasks",
                    "ai_coding_bridge_commands","gpt02_canonical_publication_intents","ai_workflow_executions"}
        for array in arrays:
            self.assertEqual(set(re.findall(r"'([^']+)'", array)), expected)
        self.assertNotIn(" ON auth.", SQL)
        self.assertNotIn("ai_coding_bridge_presence", SQL)
        self.assertNotIn("ai_coding_bridge_responses", SQL)

    def test_owner_guard_and_inactive_persistent_state(self):
        self.assertIn("current_user <> 'postgres'", SQL)
        self.assertIn("role_unverified", SQL.lower())
        self.assertIn("active boolean NOT NULL DEFAULT false", SQL)
        self.assertIn("FOR UPDATE NOWAIT", SQL)
        self.assertIn("WHERE singleton FOR SHARE", SQL)
        self.assertIn("cur.generation<>expected_generation", SQL)
        self.assertIn("cur.attempt<>requested_attempt", SQL)
        self.assertNotRegex(SQL, r"(?im)^\s*GRANT\s")

    def test_control_acl_and_definer_boundaries(self):
        self.assertIn("RECOVERY_ADMISSION_CONTROL_ACL_UNEXPECTED", SQL)
        self.assertEqual(SQL.count("SECURITY DEFINER"), 1)
        self.assertIn("SECURITY DEFINER SET search_path=pg_catalog", SQL)
        self.assertIn("REVOKE ALL ON FUNCTION ai_platform.dev_recovery_admission_guard()", SQL)
        self.assertIn("ENABLE ALWAYS TRIGGER dev_recovery_admission_row", SQL)
        self.assertIn("ENABLE ALWAYS TRIGGER dev_recovery_admission_truncate", SQL)
