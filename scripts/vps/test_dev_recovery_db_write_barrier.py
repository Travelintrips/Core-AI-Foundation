import unittest
from unittest.mock import Mock, patch
from dev_recovery_db_write_barrier import (
    PostDrainWriteBarrier, BarrierDenied, TABLES, LOCK_SQL, ROLE,
)


class BarrierTests(unittest.TestCase):
    def cursor(self):
        c = Mock()
        c.connection.autocommit = False
        c.connection.info.transaction_status = 0
        def execute(sql):
            if sql.startswith("SET TRANSACTION"):
                c.connection.info.transaction_status = 2
        c.execute.side_effect = execute
        c.fetchone.return_value = (ROLE, "off", "read committed", 42, "3/4")
        c.fetchall.return_value = [(name,) for name in TABLES]
        return c

    def test_exact_scope_and_no_global_receipt(self):
        c = self.cursor()
        with patch("dev_recovery_db_write_barrier.visible_counts", return_value={"work": 0}):
            barrier = PostDrainWriteBarrier(c)
            result = barrier.acquire()
            self.assertEqual(result["relations"], list(TABLES))
            self.assertFalse(result["complete_admission_coverage"])
            self.assertNotIn("blocks_new_work", result)
            self.assertEqual(result, barrier.readback())
        self.assertIn("SHARE MODE NOWAIT", LOCK_SQL)
        self.assertNotIn("auth.", LOCK_SQL)

    def test_visible_work_refuses_before_lock(self):
        c = self.cursor()
        with patch("dev_recovery_db_write_barrier.visible_counts", return_value={"work": 1}):
            with self.assertRaisesRegex(BarrierDenied, "PRE_DRAIN_WORK_PRESENT"):
                PostDrainWriteBarrier(c).acquire()
        self.assertNotIn(LOCK_SQL, [x.args[0] for x in c.execute.call_args_list])
        c.connection.rollback.assert_called_once()

    def test_race_after_lock_denies(self):
        c = self.cursor()
        with patch("dev_recovery_db_write_barrier.visible_counts",
                   side_effect=[{"work": 0}, {"work": 1}]):
            barrier = PostDrainWriteBarrier(c)
            with self.assertRaisesRegex(BarrierDenied, "WORK_APPEARED"):
                barrier.acquire()
        self.assertIsNone(barrier.pid)
        c.connection.rollback.assert_called_once()

    def test_wrong_lock_readback_denies(self):
        c = self.cursor()
        c.fetchall.return_value = [(TABLES[0],)]
        with patch("dev_recovery_db_write_barrier.visible_counts", return_value={"work": 0}):
            with self.assertRaisesRegex(BarrierDenied, "LOCK_SCOPE_UNVERIFIED"):
                PostDrainWriteBarrier(c).acquire()

    def test_connection_loss_or_new_transaction_denies(self):
        c = self.cursor()
        with patch("dev_recovery_db_write_barrier.visible_counts", return_value={"work": 0}):
            barrier = PostDrainWriteBarrier(c)
            barrier.acquire()
        c.connection.info.transaction_status = 0
        with self.assertRaisesRegex(BarrierDenied, "TRANSACTION_UNVERIFIED"):
            barrier.readback()

    def test_wrong_role_denies_before_lock(self):
        c = self.cursor()
        c.fetchone.return_value = ("postgres", "off", "read committed", 42, "3/4")
        with self.assertRaisesRegex(BarrierDenied, "TRANSACTION_UNVERIFIED"):
            PostDrainWriteBarrier(c).acquire()
        self.assertNotIn(LOCK_SQL, [x.args[0] for x in c.execute.call_args_list])
        c.connection.rollback.assert_called_once()
    def test_preexisting_transaction_not_rolled_back(self):
        c = self.cursor()
        c.connection.info.transaction_status = 2
        with self.assertRaisesRegex(RuntimeError, "NOT_IDLE"):
            PostDrainWriteBarrier(c).acquire()
        c.connection.rollback.assert_not_called()

    def test_order_independent_but_no_duplicates(self):
        c = self.cursor()
        c.fetchall.return_value = [(name,) for name in reversed(TABLES)]
        with patch("dev_recovery_db_write_barrier.visible_counts", return_value={"work": 0}):
            barrier = PostDrainWriteBarrier(c)
            barrier.acquire()
            c.fetchall.return_value = [(name,) for name in TABLES] + [(TABLES[0],)]
            with self.assertRaisesRegex(BarrierDenied, "LOCK_SCOPE_UNVERIFIED"):
                barrier.readback()
