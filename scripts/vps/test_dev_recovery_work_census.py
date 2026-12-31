import unittest
from unittest.mock import Mock
from dev_recovery_work_census import ROLE, QUERIES, read_counts

class WorkCensusTests(unittest.TestCase):
    def cursor(self, rows):
        cursor = Mock()
        cursor.fetchone.side_effect = rows
        return cursor

    def test_exact_role_first_read_only_and_partial_evidence(self):
        cursor = self.cursor([(ROLE, "on", "repeatable read")] + [(0,)] * len(QUERIES))
        result = read_counts(cursor)
        self.assertEqual(set(result["counts"]), set(QUERIES))
        self.assertFalse(result["complete_admission_coverage"])
        self.assertNotIn("blocks_new_work", result)
        self.assertIn("READ ONLY", cursor.execute.call_args_list[0].args[0])
        for call in cursor.execute.call_args_list[2:]:
            self.assertTrue(call.args[0].startswith("SELECT "))

    def test_wrong_identity_or_transaction_denies_before_counts(self):
        for row in [("postgres", "on", "repeatable read"), (ROLE, "off", "repeatable read"),
                    (ROLE, "on", "read committed")]:
            cursor = self.cursor([row])
            with self.assertRaisesRegex(RuntimeError, "ROLE_OR_TRANSACTION"):
                read_counts(cursor)
            self.assertEqual(cursor.execute.call_count, 2)

    def test_invalid_counts_refused(self):
        for value in [None, -1, True, "0"]:
            cursor = self.cursor([(ROLE, "on", "repeatable read"), (value,)])
            with self.assertRaisesRegex(RuntimeError, "COUNT_INVALID"):
                read_counts(cursor)

    def test_passive_not_subtracted_or_inferred(self):
        values = {k: 0 for k in QUERIES}
        values["bridge_nonterminal"] = 10
        values["bridge_passive_binding"] = 9
        cursor = self.cursor([(ROLE, "on", "repeatable read")] + [(values[k],) for k in QUERIES])
        result = read_counts(cursor)
        self.assertEqual(result["counts"]["bridge_nonterminal"], 10)
        self.assertEqual(result["counts"]["bridge_passive_binding"], 9)

    def test_inconsistent_counts_denied(self):
        values = {k: 0 for k in QUERIES}
        values["bridge_passive_binding"] = 1
        cursor = self.cursor([(ROLE, "on", "repeatable read")] + [(values[k],) for k in QUERIES])
        with self.assertRaisesRegex(RuntimeError, "COUNT_INCONSISTENT"):
            read_counts(cursor)
