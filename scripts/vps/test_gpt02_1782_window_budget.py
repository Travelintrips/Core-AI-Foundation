"""Adversarial pure timing assertions, no clock, database or timer writes."""
import unittest
from gpt02_1782_window_budget import require_budget, BudgetRejected

N = 1_800_000_000_000

def inputs():
    return {
        'now_ms': N, 'server_now_ms': N + 500,
        'anchor_ms': N - 10_000, 'lease_expires_ms': N + 70_000,
        'owner_verified_ms': N - 20_000, 'issuer_observed_ms': N - 10_000,
        'issuer_expires_ms': N + 120_000, 'worker_expires_ms': N + 300_000,
        'primary_deadline_ms': N + 48_000, 'role_can_login': True,
        'connection_limit': 1, 'transaction_timeout_ms': 15000,
        'idle_session_timeout_ms': 5000,
    }


class BudgetTests(unittest.TestCase):
    def test_valid_math_grants_no_permission(self):
        out = require_budget(**inputs())
        self.assertTrue(out.eligible_for_further_checks)
        self.assertEqual(out.minimum_margin_ms, 48000)
        self.assertFalse(out.permission_granted)
        self.assertFalse(out.reader_e2e_verified)
        self.assertFalse(out.can_dispatch)

    def test_rejects_bad_time_or_role(self):
        variants = [
            {'lease_expires_ms': N + 34_999},
            {'lease_expires_ms': N + 90_001},
            {'lease_expires_ms': N - 1},
            {'server_now_ms': N + 2_001},
            {'owner_verified_ms': N - 300_000},
            {'issuer_observed_ms': N - 240_001},
            {'issuer_expires_ms': N + 34_999},
            {'worker_expires_ms': N + 35_000},
            {'primary_deadline_ms': N + 25_000},
            {'role_can_login': False},
            {'connection_limit': 0},
            {'connection_limit': -1},
            {'transaction_timeout_ms': 0},
            {'idle_session_timeout_ms': 0},
            {'anchor_ms': N+1},
            {'now_ms': True},
            {'lease_expires_ms': float(N+70_000)},
            {'role_can_login': 1},
        ]
        for patch in variants:
            with self.subTest(patch=patch):
                options = inputs()
                options.update(patch)
                with self.assertRaises(BudgetRejected):
                    require_budget(**options)

    def test_primary_and_proof_are_independent(self):
        options = inputs()
        options['primary_deadline_ms'] = N+26_000
        out = require_budget(**options)
        self.assertEqual(out.remaining_primary_ms, 26000)
        self.assertFalse(out.permission_granted)
        options['issuer_expires_ms'] = N+34_999
        with self.assertRaises(BudgetRejected):
            require_budget(**options)


if __name__ == '__main__':
    unittest.main()
