"""Offline source test: calendar/time math cannot authorize ledger opening."""
import dataclasses
from pathlib import Path
import unittest

from gpt02_1782_secondary_closeout_budget_readonly import (
    TIMER, SERVICE, MAX_LEASE_S, current_source_review,
    review_secondary_source, FIXED_SCRIPT, FIXED_TARGET,
)


class SecondaryBudgetTests(unittest.TestCase):
    def setUp(self):
        self.timer = TIMER.read_text()
        self.service = SERVICE.read_text()

    def test_exact_generation_source_is_only_a_model(self):
        got = current_source_review()
        self.assertEqual(got.status, "SOURCE_MODEL_WITHIN_90S_NOT_A_LIVE_GUARANTEE")
        self.assertEqual(got.theoretical_upper_seconds, 86)
        self.assertEqual(got.remaining_margin_seconds, 4)
        self.assertEqual(MAX_LEASE_S, 90)
        self.assertFalse(got.timer_installed_or_armed)
        self.assertFalse(got.host_scheduler_deadline_guaranteed)
        self.assertFalse(got.actual_nginx_503_and_zero_sessions_verified)
        self.assertFalse(got.reader_opening_permitted)
        self.assertFalse(got.e2e_verified)

    def test_historical_110s_is_rejected_as_bound(self):
        bad = self.timer.replace("OnActiveSec=25s", "OnActiveSec=110s")
        self.assertEqual(review_secondary_source(bad,self.service).status,"SOURCE_REJECTED")

    def test_late_fallback_and_too_short_start_timeout_rejected(self):
        for key, replacement in [
            ("OnActiveSec=25s", "OnActiveSec=35s"),
            ("AccuracySec=1s", "AccuracySec=60s"),
            ("RandomizedDelaySec=0", "RandomizedDelaySec=1s"),
            ("Persistent=false", "Persistent=true"),
            ("Unit=" + FIXED_TARGET, "Unit=nginx.service"),
        ]:
            with self.subTest(replacement=replacement):
                bad = self.timer.replace(key, replacement)
                self.assertEqual(review_secondary_source(bad,self.service).status,"SOURCE_REJECTED")

    def test_service_must_be_fixed_close_only_and_bounded(self):
        for old,new in [
            ("TimeoutStartSec=55s", "TimeoutStartSec=75s"),
            ("TimeoutStartSec=55s", "TimeoutStartSec=30s"),
            ("TimeoutStopSec=5s", "TimeoutStopSec=30s"),
            ("ProtectSystem=strict", "ProtectSystem=off"),
            ("ReadWritePaths=/etc/nginx", "ReadWritePaths=/etc"),
            ("NoNewPrivileges=yes", "NoNewPrivileges=no"),
            ("RestrictNamespaces=yes", "RestrictNamespaces=no"),
            ("ExecStart="+FIXED_SCRIPT, "ExecStart=/bin/true"),
        ]:
            with self.subTest(new=new):
                self.assertEqual(review_secondary_source(self.timer,
                    self.service.replace(old,new)).status,"SOURCE_REJECTED")

    def test_implicit_auto_enable_or_alternate_exec_denied(self):
        variants = [
            (self.timer + "\n[Install]\nWantedBy=timers.target\n", self.service),
            (self.timer, self.service + "\n[Install]\nWantedBy=multi-user.target\n"),
            (self.timer, self.service.replace("[Service]","[Service]\nExecStartPre=/bin/true")),
            (self.timer.replace("[Timer]","[Timer]\nOnCalendar=daily"), self.service),
            (self.timer.replace("OnActiveSec=25s", "OnActiveSec=25s\nOnActiveSec=110s"), self.service),
        ]
        for a,b in variants:
            with self.subTest(variant=a[-80:]+b[-45:]):
                self.assertEqual(review_secondary_source(a,b).status,"SOURCE_REJECTED")

    def test_no_legacy_fallback_timer_rewrite(self):
        legacy=(TIMER.parent / "gpt02-1782-close-only-fallback.timer").read_text()
        self.assertIn("OnActiveSec=110s",legacy)
        self.assertIn("Persistent=false",legacy)

    def test_no_arbitrary_source_access_or_live_mutation(self):
        self.assertEqual(review_secondary_source("", self.service).status,"SOURCE_REJECTED")
        self.assertEqual(review_secondary_source(self.timer, "").status,"SOURCE_REJECTED")
        self.assertEqual(review_secondary_source(self.timer + " " * 9000,
                                                 self.service).status,"SOURCE_REJECTED")
        self.assertEqual(review_secondary_source(self.timer, self.service.replace(
            "User=root", "User=other")).status,"SOURCE_REJECTED")


if __name__=="__main__":
    unittest.main()
