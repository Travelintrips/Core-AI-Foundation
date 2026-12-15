"""PR #1990 maintenance contract, evidence-only prototype.

No network, subprocess, database access, deployment, or authorization.
A matching comparison is not permission to release. The existing installed
release controls, independent review, canary, and Owner authorization remain
required. Keep this proposal separate from the already reviewed image commit.
"""
import copy
import unittest

CANDIDATE = "09b6f993ea953d649349189cbdd35da6d4d2783e"
PR_BASE = "01eabf6a982df0723b9c0f1ad33c7560def24830"
LIVE_BASE = "7031f86eb3d729b496d301a2e4838ec6cf5a80b2"

LIVE_FILES = {
    "artifacts/api-server/src/routes/ai-core-chat.ts": "modified",
    "artifacts/api-server/src/services/__tests__/aiCoreChatIntentService.test.ts": "modified",
    "artifacts/api-server/src/services/aiCoreChatIntentService.ts": "modified",
}
PR_FILES = {
    **LIVE_FILES,
    "artifacts/ai-platform/src/lib/__tests__/b00106ReviewerStatus.test.ts": "added",
    "artifacts/ai-platform/src/lib/b00106ReviewerStatus.ts": "added",
    "artifacts/ai-platform/src/pages/settings.tsx": "modified",
    "artifacts/api-server/src/routes/__tests__/agent-runtime.test.ts": "modified",
    "artifacts/api-server/src/routes/agent-runtime.ts": "modified",
}


def check_compare(data, baseline, count, expected_files):
    """Validate a supplied GitHub compare snapshot; never grant release."""
    if not isinstance(data, dict):
        raise ValueError("malformed compare")
    base = data.get("base_commit")
    merge_base = data.get("merge_base_commit")
    commits = data.get("commits")
    files = data.get("files")
    if (
        not isinstance(base, dict)
        or not isinstance(merge_base, dict)
        or base.get("sha") != baseline
        or merge_base.get("sha") != baseline
        or data.get("status") != "ahead"
        or data.get("ahead_by") != count
        or data.get("behind_by") != 0
        or data.get("total_commits") != count
        or not isinstance(commits, list)
        or len(commits) != count
        or any(not isinstance(c, dict) for c in commits)
        or commits[-1].get("sha") != CANDIDATE
        or not isinstance(files, list)
        or len(files) != len(expected_files)
    ):
        raise ValueError("ancestry or count mismatch")
    shas = [c.get("sha") for c in commits]
    if any(not isinstance(s, str) or len(s) != 40 or
           any(ch not in "0123456789abcdef" for ch in s) for s in shas):
        raise ValueError("malformed commit identity")
    if len(set(shas)) != len(shas) or baseline in shas:
        raise ValueError("duplicate or baseline commit")
    actual = {}
    for item in files:
        if not isinstance(item, dict):
            raise ValueError("malformed changed file")
        path = item.get("filename")
        if not isinstance(path, str) or path in actual or item.get("previous_filename"):
            raise ValueError("invalid, duplicate, or renamed file")
        actual[path] = item.get("status")
    if actual != expected_files:
        raise ValueError("changed file set mismatch")
    return shas


def check_dual_baseline_contract(pr_compare, live_compare):
    """Check BOTH comparisons; a successful return is evidence only."""
    pr_shas = check_compare(pr_compare, PR_BASE, 9, PR_FILES)
    live_shas = check_compare(live_compare, LIVE_BASE, 2, LIVE_FILES)
    if LIVE_BASE not in pr_shas:
        raise ValueError("live baseline absent from PR ancestry")
    if pr_shas[-2:] != live_shas:
        raise ValueError("live delta differs from final PR commits")
    return {
        "candidate": CANDIDATE,
        "pr_base": PR_BASE,
        "live_rollback_baseline": LIVE_BASE,
        "pr_commits": 9,
        "pr_paths": 8,
        "live_commits": 2,
        "live_paths": 3,
        "release_authorized": False,
    }


class DualBaselineContractTests(unittest.TestCase):
    @staticmethod
    def fixture(base, commits, files):
        # These are synthetic unit-test fixtures, not GitHub receipts.
        return {
            "base_commit": {"sha": base},
            "merge_base_commit": {"sha": base},
            "status": "ahead",
            "ahead_by": len(commits),
            "behind_by": 0,
            "total_commits": len(commits),
            "commits": [{"sha": s} for s in commits],
            "files": [{"filename": p, "status": s} for p, s in files.items()],
        }

    def setUp(self):
        self.pr = self.fixture(
            PR_BASE, [f"{i:040x}" for i in range(1, 7)]
            + [LIVE_BASE, f"{7:040x}", CANDIDATE], PR_FILES)
        self.live = self.fixture(
            LIVE_BASE, [f"{7:040x}", CANDIDATE], LIVE_FILES)

    def test_exact_both_comparisons(self):
        result = check_dual_baseline_contract(self.pr, self.live)
        self.assertFalse(result["release_authorized"])
        self.assertEqual(result["live_paths"], 3)

    def test_same_base_is_not_accepted(self):
        with self.assertRaises(ValueError):
            check_dual_baseline_contract(self.pr, self.pr)

    def test_missing_second_compare(self):
        with self.assertRaises(ValueError):
            check_dual_baseline_contract(self.pr, None)

    def test_stale_head(self):
        self.live["commits"][-1]["sha"] = LIVE_BASE
        with self.assertRaises(ValueError):
            check_dual_baseline_contract(self.pr, self.live)

    def test_wrong_merge_base(self):
        self.live["merge_base_commit"]["sha"] = PR_BASE
        with self.assertRaises(ValueError):
            check_dual_baseline_contract(self.pr, self.live)

    def test_diverged_branch(self):
        self.live["behind_by"] = 1
        with self.assertRaises(ValueError):
            check_dual_baseline_contract(self.pr, self.live)

    def test_missing_file(self):
        self.live["files"].pop()
        with self.assertRaises(ValueError):
            check_dual_baseline_contract(self.pr, self.live)

    def test_extra_file(self):
        self.live["files"].append({"filename": "unexpected", "status": "added"})
        with self.assertRaises(ValueError):
            check_dual_baseline_contract(self.pr, self.live)

    def test_duplicate_file(self):
        self.live["files"][1] = copy.deepcopy(self.live["files"][0])
        with self.assertRaises(ValueError):
            check_dual_baseline_contract(self.pr, self.live)

    def test_renamed_file(self):
        self.live["files"][0]["previous_filename"] = "unexpected"
        with self.assertRaises(ValueError):
            check_dual_baseline_contract(self.pr, self.live)

    def test_wrong_status(self):
        self.live["files"][0]["status"] = "added"
        with self.assertRaises(ValueError):
            check_dual_baseline_contract(self.pr, self.live)

    def test_wrong_live_ancestry(self):
        self.live["commits"][0]["sha"] = f"{8:040x}"
        with self.assertRaises(ValueError):
            check_dual_baseline_contract(self.pr, self.live)

    def test_live_baseline_absent_from_pr(self):
        self.pr["commits"][6]["sha"] = f"{8:040x}"
        with self.assertRaises(ValueError):
            check_dual_baseline_contract(self.pr, self.live)

    def test_wrong_count(self):
        self.pr["ahead_by"] = 8
        with self.assertRaises(ValueError):
            check_dual_baseline_contract(self.pr, self.live)


if __name__ == "__main__":
    unittest.main()
