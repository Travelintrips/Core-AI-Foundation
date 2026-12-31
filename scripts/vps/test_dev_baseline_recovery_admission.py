import copy
import unittest
from datetime import datetime, timezone, timedelta
import dev_baseline_recovery_admission as g


class RecoveryAdmissionTests(unittest.TestCase):
    def setUp(self):
        now = datetime(2026, 12, 31, 10, 0, tzinfo=timezone.utc)
        self.now = now
        def z(t): return t.isoformat().replace("+00:00", "Z")
        context = {"runtime_id": "a"*64, "runtime_image": "sha256:"+"b"*64,
                   "runtime_profile_sha256": "c"*64, "fence_receipt_sha256": "d"*64,
                   "rollback_receipt_sha256": "e"*64}
        head = "f"*40
        review = {"id": 1, "state": "APPROVED", "commit_id": head,
                  "user": {"login": g.CUSTODIAN}, "author_association": "COLLABORATOR",
                  "submitted_at": z(now-timedelta(seconds=10)),
                  "body": g.canonical_review(head=head, context_digest=g.digest_context(context),
                                               expires=z(now+timedelta(minutes=5)))}
        fence = {k: 0 for k in g.ZERO_COUNTS}
        fence.update(exclusive=True, blocks_new_work=True, receipt_sha256="d"*64,
                     observed_at=z(now-timedelta(seconds=5)),
                     expires_at=z(now+timedelta(minutes=2)))
        self.kw = dict(context=context, current_context=copy.deepcopy(context),
                       current_develop=g.BASE, candidate_image=g.TARGET_IMAGE,
                       health_sha="unknown", source_ci_verified=True, fence=fence,
                       pr={"number": 2085, "state": "open", "draft": False, "merged": False,
                           "mergeable_state":"clean", "head":{"sha":head,"repo":{"full_name":g.REPO}},
                           "base":{"ref":"develop","sha":g.BASE}, "user":{"login":"fixture-author"}},
                       reviews=[review], now=now)

    def deny(self, reason):
        with self.assertRaisesRegex(g.Denied, reason):
            g.evaluate(**self.kw)

    def test_evidence_only_not_authorization(self):
        r=g.evaluate(**self.kw)
        self.assertEqual(r["decision"], "RECOVERY_EVIDENCE_PASS_ONLY")
        self.assertFalse(r["activation_authorized"])
        self.assertFalse(r["prod_authorized"])

    def test_active_job_denied(self):
        self.kw["fence"]["running_jobs"]=1; self.deny("RECOVERY_WORK_NOT_QUIESCENT")

    def test_unreconciled_job_denied(self):
        self.kw["fence"]["unreconciled_jobs"]=1; self.deny("RECOVERY_WORK_NOT_QUIESCENT")

    def test_no_fence_denied(self):
        self.kw["fence"]["blocks_new_work"]=False; self.deny("RECOVERY_FENCE_UNVERIFIED")

    def test_stale_fence_denied(self):
        self.kw["fence"]["observed_at"]="2026-12-31T09:58:00Z"; self.deny("RECOVERY_FENCE_STALE")

    def test_wrong_image_denied(self):
        self.kw["candidate_image"]="sha256:"+"0"*64; self.deny("RECOVERY_TARGET_MISMATCH")

    def test_changed_runtime_denied(self):
        self.kw["current_context"]["runtime_id"]="0"*64; self.deny("RECOVERY_CONTEXT_CHANGED")

    def test_no_ci_denied(self):
        self.kw["source_ci_verified"]=False; self.deny("RECOVERY_SOURCE_CI_UNVERIFIED")

    def test_normal_review_without_context_denied(self):
        self.kw["reviews"][0]["body"]="Approved"; self.deny("RECOVERY_CONTEXT_REVIEW_MISSING")

    def test_stale_review_denied(self):
        self.kw["reviews"][0]["commit_id"]="0"*40; self.deny("RECOVERY_CUSTODIAN_REVIEW_STALE")

    def test_known_baseline_not_recovery(self):
        self.kw["health_sha"]=g.BASE; self.deny("RECOVERY_UNKNOWN_BASELINE_SCOPE_ONLY")
