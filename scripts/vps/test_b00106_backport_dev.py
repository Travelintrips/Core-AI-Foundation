import unittest
from unittest.mock import Mock, patch
from types import SimpleNamespace

import deploy_b00106_backport_dev as release_module

from deploy_b00106_backport_dev import (
    ARTIFACT_DIGEST,
    ARTIFACT_ID,
    ARTIFACT_NAME,
    BASELINE_SHA,
    CANDIDATE_SHA,
    CI_RUNS,
    EXPECTED_FILES,
    EXPECTED_PR_FILES,
    PR_BASE_SHA,
    PR_BRANCH,
    PR_NUMBER,
    REVIEWER_LOGIN,
    OPENCLAW_ADVISORY_WORKFLOW_ID,
    OPENCLAW_ADVISORY_WORKFLOW_NAME,
    GateError,
    header_sha,
    read_worker_flags,
    start_backport_container,
    validate_dev_worker_flags_off,
    truthy,
    validate_artifacts,
    validate_baseline_candidate_diff,
    validate_live_baseline_identity,
    validate_task_prod_health,
    validate_b00106_flags,
    validate_compare,
    validate_pr_snapshot,
    validate_run_snapshot,
    validate_openclaw_advisory_snapshot,
    parse_nginx_model_route_port,
    validate_routed_policy_container,
)


def compare_fixture():
    return {
        "status": "ahead",
        "ahead_by": 11,
        "behind_by": 0,
        "total_commits": 11,
        "base_commit": {"sha": PR_BASE_SHA},
        "merge_base_commit": {"sha": PR_BASE_SHA},
        "commits": [{"sha": f"{i:040x}"} for i in range(10)] + [{"sha": CANDIDATE_SHA}],
        "files": [
            {"filename": path, "status": status}
            for path, status in EXPECTED_PR_FILES.items()
        ],
    }


def pr_fixture():
    return {
        "number": PR_NUMBER,
        "state": "open",
        "draft": False,
        "merged": False,
        "user": {"login": "Travelintrips"},
        "head": {"sha": CANDIDATE_SHA, "ref": PR_BRANCH, "repo": {"full_name": release_module.REPO}},
        "base": {"sha": PR_BASE_SHA, "repo": {"full_name": release_module.REPO}},
    }


def approval_fixture(state="APPROVED", sha=CANDIDATE_SHA):
    return [{
        "user": {"login": REVIEWER_LOGIN, "type": "User"},
        "author_association": "COLLABORATOR",
        "state": state,
        "commit_id": sha,
        "submitted_at": "2026-12-10T22:00:00Z",
    }]


def openclaw_advisory_run(
    *,
    run_id=7001,
    run_number=255,
    run_attempt=1,
    sha=CANDIDATE_SHA,
    pr_number=PR_NUMBER,
    status="completed",
    conclusion="success",
    workflow_id=OPENCLAW_ADVISORY_WORKFLOW_ID,
):
    return {
        "id": run_id,
        "name": OPENCLAW_ADVISORY_WORKFLOW_NAME,
        "workflow_id": workflow_id,
        "head_sha": sha,
        "head_branch": PR_BRANCH,
        "event": "pull_request",
        "status": status,
        "conclusion": conclusion,
        "run_number": run_number,
        "run_attempt": run_attempt,
        "updated_at": "2026-12-12T06:00:00Z",
        "head_repository": {"full_name": "Travelintrips/Core-AI-Foundation"},
        "pull_requests": [{
            "number": pr_number,
            "head": {"sha": sha},
            "base": {"sha": PR_BASE_SHA},
        }],
    }


def openclaw_advisory_fixture(*runs):
    return {"total_count": len(runs), "workflow_runs": list(runs)}


class ReviewedReleaseProfileTests(unittest.TestCase):
    def test_existing_release_candidate_and_rollback_identity_unchanged(self):
        profile = release_module.RELEASE_PROFILE
        self.assertEqual(profile.pr_number, 1982)
        self.assertEqual(profile.candidate_sha, "fa66f31238bb0024f077fea19af6e1286a116b6e")
        self.assertEqual(profile.live_baseline_sha, "387c802f8b2d6e92d6653b88ccb72496fec16510")
        self.assertEqual(profile.pr_base_sha, "49b44c3cb6b17b7141678e8c6df2db068f4e1353")
        self.assertNotEqual(profile.pr_base_sha, profile.live_baseline_sha)
        self.assertEqual(profile.pr_commit_count, 11)
        self.assertEqual(profile.live_commit_count, 14)

    def test_existing_evidence_requirements_unchanged(self):
        profile = release_module.RELEASE_PROFILE
        self.assertEqual(dict(profile.required_ci), {
            48887988051: "CI Verify",
            48887988162: "B001-06 DEV Backport PostgreSQL 17 QA",
            48887988598: "Task 189 DEV delegation",
        })
        self.assertEqual(profile.reviewer_login, "bizportal")
        self.assertEqual(profile.advisory_workflow_id, 442776735)
        self.assertEqual(profile.artifact_id, 16575282192)
        self.assertEqual(profile.artifact_digest, "sha256:95b04de80f2e3dc6b598436fe8e331da1056d5b05a63169485600c29bc5fdc7c")

    def test_profile_and_path_scopes_are_immutable(self):
        profile = release_module.RELEASE_PROFILE
        with self.assertRaises(AttributeError):
            profile.candidate_sha = "0" * 40
        with self.assertRaises(TypeError):
            profile.pr_files["unexpected.py"] = "added"
        with self.assertRaises(TypeError):
            profile.live_files["unexpected.py"] = "added"
        with self.assertRaises(TypeError):
            profile.required_ci[1] = "unexpected"

    def test_pr_scope_cannot_replace_live_scope(self):
        profile = release_module.RELEASE_PROFILE
        self.assertEqual(len(profile.pr_files), 12)
        self.assertEqual(len(profile.live_files), 13)
        with self.assertRaises(GateError):
            validate_baseline_candidate_diff(profile.pr_commit_count, dict(profile.pr_files))
        with self.assertRaises(GateError):
            validate_baseline_candidate_diff(profile.live_commit_count, dict(profile.pr_files))


class ExactCandidateCompareTests(unittest.TestCase):
    def test_exact_pr_base_candidate_and_allowlist_pass(self):
        result = validate_compare(compare_fixture())
        self.assertEqual(result["prBaseSha"], PR_BASE_SHA)
        self.assertEqual(result["candidateSha"], CANDIDATE_SHA)
        self.assertEqual(result["aheadBy"], 11)
        self.assertEqual(result["changedFileCount"], 12)

    def test_rejects_truncated_file_list(self):
        data = compare_fixture()
        data["files"] = data["files"][:-1]
        with self.assertRaisesRegex(GateError, "ancestry or changed-file list"):
            validate_compare(data)

    def test_rejects_unexpected_file_even_if_count_matches(self):
        data = compare_fixture()
        data["files"][0]["filename"] = "artifacts/api-server/src/routes/production.ts"
        with self.assertRaisesRegex(GateError, "exact B001-06 allowlist"):
            validate_compare(data)

    def test_rejects_wrong_pr_base(self):
        data = compare_fixture()
        data["base_commit"]["sha"] = "1" * 40
        with self.assertRaises(GateError):
            validate_compare(data)

    def test_rejects_wrong_merge_base(self):
        data = compare_fixture()
        data["merge_base_commit"]["sha"] = "2" * 40
        with self.assertRaises(GateError):
            validate_compare(data)

    def test_rejects_non_descendant_or_behind_candidate(self):
        data = compare_fixture()
        data["behind_by"] = 1
        with self.assertRaises(GateError):
            validate_compare(data)

    def test_rejects_renames(self):
        data = compare_fixture()
        data["files"][0]["previous_filename"] = "old-name"
        with self.assertRaisesRegex(GateError, "renamed"):
            validate_compare(data)


class LiveBaselineIdentityTests(unittest.TestCase):
    def test_exact_live_baseline_identity_passes(self):
        result = validate_live_baseline_identity(BASELINE_SHA, "", "commit")
        self.assertEqual(result["baselineSha"], BASELINE_SHA)
        self.assertTrue(result["trackedTreeClean"])
        self.assertTrue(result["untrackedFilesIgnored"])
        self.assertEqual(result["objectType"], "commit")

    def test_rejects_wrong_live_baseline_head(self):
        with self.assertRaisesRegex(GateError, "exact live DEV baseline"):
            validate_live_baseline_identity("1" * 40, "", "commit")

    def test_rejects_dirty_live_baseline_checkout(self):
        with self.assertRaisesRegex(GateError, "tracked changes"):
            validate_live_baseline_identity(BASELINE_SHA, " M tracked-file", "commit")

    def test_rejects_missing_live_baseline_commit_object(self):
        with self.assertRaisesRegex(GateError, "commit object is unavailable"):
            validate_live_baseline_identity(BASELINE_SHA, "", "missing")

    def test_exact_baseline_to_candidate_diff_passes(self):
        result = validate_baseline_candidate_diff(14, dict(EXPECTED_FILES))
        self.assertEqual(result["commitCount"], 14)
        self.assertEqual(result["changedFileCount"], 13)
        self.assertEqual(result["baselineSha"], BASELINE_SHA)

    def test_rejects_wrong_baseline_to_candidate_commit_count(self):
        with self.assertRaisesRegex(GateError, "exactly 14 commits"):
            validate_baseline_candidate_diff(13, dict(EXPECTED_FILES))

    def test_rejects_incomplete_baseline_to_candidate_file_list(self):
        actual = dict(EXPECTED_FILES)
        actual.pop(next(iter(actual)))
        with self.assertRaisesRegex(GateError, "exact 13-file baseline allowlist"):
            validate_baseline_candidate_diff(14, actual)


class TaskProdHealthTests(unittest.TestCase):
    def test_running_healthy_container_and_public_endpoint_pass(self):
        container = {
            "Id": "task-prod-id",
            "State": {
                "Running": True,
                "Status": "running",
                "Health": {"Status": "healthy"},
            },
        }
        result = validate_task_prod_health(container, 200, {"status": "ok"})
        self.assertEqual(result["containerHealth"], "healthy")
        self.assertEqual(result["publicHealth"], "ok")

    def test_rejects_unhealthy_task_prod_container(self):
        container = {
            "State": {
                "Running": True,
                "Status": "running",
                "Health": {"Status": "unhealthy"},
            },
        }
        with self.assertRaisesRegex(GateError, "Docker-healthy"):
            validate_task_prod_health(container, 200, {"status": "ok"})

    def test_rejects_task_prod_container_without_healthcheck(self):
        container = {"State": {"Running": True, "Status": "running"}}
        with self.assertRaisesRegex(GateError, "Docker-healthy"):
            validate_task_prod_health(container, 200, {"status": "ok"})

    def test_rejects_public_task_prod_health_failure(self):
        container = {
            "State": {
                "Running": True,
                "Status": "running",
                "Health": {"Status": "healthy"},
            },
        }
        with self.assertRaisesRegex(GateError, "public health endpoint"):
            validate_task_prod_health(container, 503, {"status": "error"})


class IndependentApprovalTests(unittest.TestCase):
    def test_exact_bizportal_approval_passes(self):
        result = validate_pr_snapshot(pr_fixture(), approval_fixture())
        self.assertEqual(result["reviewer"], "bizportal")
        self.assertEqual(result["reviewState"], "APPROVED")

    def test_rejects_approval_for_old_sha(self):
        with self.assertRaisesRegex(GateError, "approval for the exact candidate"):
            validate_pr_snapshot(pr_fixture(), approval_fixture(sha="3" * 40))

    def test_rejects_changes_requested_after_approval(self):
        reviews = approval_fixture() + [{
            "user": {"login": REVIEWER_LOGIN, "type": "User"},
            "author_association": "COLLABORATOR",
            "state": "CHANGES_REQUESTED",
            "commit_id": CANDIDATE_SHA,
            "submitted_at": "2026-12-10T22:10:00Z",
        }]
        with self.assertRaisesRegex(GateError, "approval for the exact candidate"):
            validate_pr_snapshot(pr_fixture(), reviews)

    def test_rejects_self_approval(self):
        pr = pr_fixture()
        pr["user"]["login"] = REVIEWER_LOGIN.upper()
        with self.assertRaisesRegex(GateError, "Independent reviewer"):
            validate_pr_snapshot(pr, approval_fixture())

    def test_rejects_other_repository(self):
        for side in ("head", "base"):
            with self.subTest(side=side):
                pr = pr_fixture()
                pr[side]["repo"]["full_name"] = "unrelated/example"
                with self.assertRaises(GateError):
                    validate_pr_snapshot(pr, approval_fixture())

    def test_rejects_nonhuman_approval(self):
        reviews = approval_fixture()
        reviews[0]["user"]["type"] = "Bot"
        with self.assertRaisesRegex(GateError, "approval for the exact candidate"):
            validate_pr_snapshot(pr_fixture(), reviews)

    def test_rejects_unqualified_reviewer_association(self):
        for association in ("NONE", "CONTRIBUTOR", None):
            with self.subTest(association=association):
                reviews = approval_fixture()
                reviews[0]["author_association"] = association
                with self.assertRaises(GateError):
                    validate_pr_snapshot(pr_fixture(), reviews)

    def test_rejects_newer_review_on_other_commit(self):
        reviews = approval_fixture()
        newer = approval_fixture(state="CHANGES_REQUESTED", sha="3" * 40)[0]
        newer["submitted_at"] = "2026-12-10T22:10:00Z"
        reviews.append(newer)
        with self.assertRaises(GateError):
            validate_pr_snapshot(pr_fixture(), reviews)

    def test_rejects_ambiguous_latest_decisions(self):
        reviews = approval_fixture() + approval_fixture(state="CHANGES_REQUESTED")
        with self.assertRaises(GateError):
            validate_pr_snapshot(pr_fixture(), reviews)

    def test_rejects_malformed_review_timestamp(self):
        reviews = approval_fixture()
        reviews[0]["submitted_at"] = "2026-99-99T25:00:00Z"
        with self.assertRaises(GateError):
            validate_pr_snapshot(pr_fixture(), reviews)

    def test_rejects_draft_or_merged_pr(self):
        pr = pr_fixture()
        pr["draft"] = True
        with self.assertRaises(GateError):
            validate_pr_snapshot(pr, approval_fixture())
        pr = pr_fixture()
        pr["merged"] = True
        with self.assertRaises(GateError):
            validate_pr_snapshot(pr, approval_fixture())


class ExactOpenClawAdvisoryTests(unittest.TestCase):
    def test_exact_head_openclaw_advisory_passes(self):
        result = validate_openclaw_advisory_snapshot(
            openclaw_advisory_fixture(openclaw_advisory_run())
        )
        self.assertEqual(result["runId"], 7001)
        self.assertEqual(result["headSha"], CANDIDATE_SHA)
        self.assertEqual(result["pr"], PR_NUMBER)
        self.assertEqual(result["conclusion"], "success")

    def test_missing_openclaw_advisory_run_blocks(self):
        with self.assertRaisesRegex(GateError, "no exact-head run"):
            validate_openclaw_advisory_snapshot(openclaw_advisory_fixture())

    def test_wrong_sha_or_pr_binding_blocks(self):
        with self.assertRaisesRegex(GateError, "no exact-head run"):
            validate_openclaw_advisory_snapshot(
                openclaw_advisory_fixture(openclaw_advisory_run(sha="f" * 40))
            )
        with self.assertRaisesRegex(GateError, "no exact-head run"):
            validate_openclaw_advisory_snapshot(
                openclaw_advisory_fixture(openclaw_advisory_run(pr_number=1983))
            )

    def test_wrong_workflow_identity_blocks(self):
        with self.assertRaisesRegex(GateError, "no exact-head run"):
            validate_openclaw_advisory_snapshot(
                openclaw_advisory_fixture(openclaw_advisory_run(workflow_id=1))
            )

    def test_failed_or_in_progress_latest_advisory_blocks_even_after_older_pass(self):
        passed = openclaw_advisory_run(run_id=7001, run_number=254)
        failed = openclaw_advisory_run(
            run_id=7002, run_number=255, status="completed", conclusion="failure"
        )
        with self.assertRaisesRegex(GateError, "Latest OpenClaw Advisory Review"):
            validate_openclaw_advisory_snapshot(
                openclaw_advisory_fixture(passed, failed)
            )
        running = openclaw_advisory_run(
            run_id=7003, run_number=256, status="in_progress", conclusion=None
        )
        with self.assertRaisesRegex(GateError, "Latest OpenClaw Advisory Review"):
            validate_openclaw_advisory_snapshot(
                openclaw_advisory_fixture(passed, running)
            )

    def test_rejects_malformed_or_oversized_run_listing(self):
        with self.assertRaisesRegex(GateError, "unavailable or oversized"):
            validate_openclaw_advisory_snapshot({"workflow_runs": "not-a-list"})
        with self.assertRaisesRegex(GateError, "unavailable or oversized"):
            validate_openclaw_advisory_snapshot({"workflow_runs": [{}] * 101})


class ExactCiAndArtifactTests(unittest.TestCase):
    def test_exact_ci_run_passes(self):
        run_id = 48887988051
        result = validate_run_snapshot({
            "id": run_id,
            "name": CI_RUNS[run_id],
            "head_sha": CANDIDATE_SHA,
            "head_branch": PR_BRANCH,
            "event": "pull_request",
            "status": "completed",
            "conclusion": "success",
        }, run_id, CI_RUNS[run_id])
        self.assertEqual(result["conclusion"], "success")

    def test_rejects_success_for_wrong_sha(self):
        run_id = 48887988162
        with self.assertRaises(GateError):
            validate_run_snapshot({
                "id": run_id,
                "name": CI_RUNS[run_id],
                "head_sha": "4" * 40,
                "head_branch": PR_BRANCH,
                "event": "pull_request",
                "status": "completed",
                "conclusion": "success",
            }, run_id, CI_RUNS[run_id])

    def test_rejects_skipped_postgres_qa(self):
        run_id = 48887988162
        with self.assertRaises(GateError):
            validate_run_snapshot({
                "id": run_id,
                "name": CI_RUNS[run_id],
                "head_sha": CANDIDATE_SHA,
                "head_branch": PR_BRANCH,
                "event": "pull_request",
                "status": "completed",
                "conclusion": "skipped",
            }, run_id, CI_RUNS[run_id])

    def test_exact_build_artifact_passes(self):
        result = validate_artifacts({"artifacts": [{
            "id": ARTIFACT_ID,
            "name": ARTIFACT_NAME,
            "digest": ARTIFACT_DIGEST,
            "expired": False,
            "size_in_bytes": 20528421,
        }]})
        self.assertEqual(result["artifactId"], ARTIFACT_ID)

    def test_rejects_changed_artifact_digest(self):
        with self.assertRaises(GateError):
            validate_artifacts({"artifacts": [{
                "id": ARTIFACT_ID,
                "name": ARTIFACT_NAME,
                "digest": "sha256:" + "0" * 64,
                "expired": False,
            }]})


class DefaultOffPolicyTests(unittest.TestCase):
    def test_empty_defaults_are_denied(self):
        validate_b00106_flags({
            "AI_PRODUCTION_WORKERS_ALLOWED": "false",
            "AI_AGENT_RUNTIME_OPENAI_APPROVED_SERVICE_IDS": "",
            "B00106_REVIEWER_ISSUANCE_ENABLED": "false",
        })

    def test_rejects_openai_approval_mode(self):
        with self.assertRaisesRegex(GateError, "OpenAI approval mode"):
            validate_b00106_flags({
                "AI_AGENT_RUNTIME_OPENAI_APPROVAL_MODE": "dedicated-service",
                "AI_PRODUCTION_WORKERS_ALLOWED": "false",
            })

    def test_rejects_nonempty_openai_allowlist(self):
        with self.assertRaisesRegex(GateError, "allowlist"):
            validate_b00106_flags({
                "AI_AGENT_RUNTIME_OPENAI_APPROVAL_MODE": "disabled",
                "AI_AGENT_RUNTIME_OPENAI_APPROVED_SERVICE_IDS": "11111111-1111-4111-8111-111111111111",
                "AI_PRODUCTION_WORKERS_ALLOWED": "false",
            })

    def test_rejects_reviewer_issuance(self):
        with self.assertRaisesRegex(GateError, "issuance is enabled"):
            validate_b00106_flags({
                "B00106_REVIEWER_ISSUANCE_ENABLED": "true",
                "AI_PRODUCTION_WORKERS_ALLOWED": "false",
            })

    def test_rejects_any_b00106_worker_activation_flag(self):
        with self.assertRaisesRegex(GateError, "B001-06 activation flag"):
            validate_b00106_flags({
                "B00106_REVIEWER_WORKER_ENABLED": "true",
                "AI_PRODUCTION_WORKERS_ALLOWED": "false",
            })

    def test_rejects_b00106_dispatch_flag_without_enabled_suffix(self):
        with self.assertRaisesRegex(GateError, "B001-06 activation flag"):
            validate_b00106_flags({
                "B00106_WORKER_DISPATCH": "true",
                "AI_PRODUCTION_WORKERS_ALLOWED": "false",
            })

    def test_rejects_production_workers(self):
        with self.assertRaisesRegex(GateError, "Production worker dispatch"):
            validate_b00106_flags({"AI_PRODUCTION_WORKERS_ALLOWED": "true"})

    def test_reads_baseline_worker_flags_for_audit_without_preserving_them(self):
        flags = read_worker_flags({
            "AI_DEV_SAFE_WORKERS_ENABLED": "true",
            "AI_DISPATCHER_ENABLED": "true",
        })
        self.assertEqual(flags, {
            "AI_DEV_SAFE_WORKERS_ENABLED": "true",
            "AI_DISPATCHER_ENABLED": "true",
        })

    def test_candidate_worker_and_dispatcher_flags_must_both_be_off(self):
        flags = validate_dev_worker_flags_off({
            "AI_DEV_SAFE_WORKERS_ENABLED": "false",
            "AI_DISPATCHER_ENABLED": "false",
        })
        self.assertEqual(flags, {
            "AI_DEV_SAFE_WORKERS_ENABLED": "false",
            "AI_DISPATCHER_ENABLED": "false",
        })

    def test_candidate_rejects_any_worker_or_dispatcher_true(self):
        with self.assertRaisesRegex(GateError, "must be explicitly OFF"):
            validate_dev_worker_flags_off({
                "AI_DEV_SAFE_WORKERS_ENABLED": "true",
                "AI_DISPATCHER_ENABLED": "false",
            })
        with self.assertRaisesRegex(GateError, "must be explicitly OFF"):
            validate_dev_worker_flags_off({
                "AI_DEV_SAFE_WORKERS_ENABLED": "false",
                "AI_DISPATCHER_ENABLED": "true",
            })

    def test_container_launcher_rejects_worker_or_dispatcher_enablement(self):
        with self.assertRaisesRegex(GateError, "requires both DEV worker flags OFF"):
            start_backport_container(None, "candidate", 18082, "image", CANDIDATE_SHA, "true", "false")
        with self.assertRaisesRegex(GateError, "requires both DEV worker flags OFF"):
            start_backport_container(None, "candidate", 18082, "image", CANDIDATE_SHA, "false", "true")

    def test_rejects_ambiguous_existing_worker_flags(self):
        with self.assertRaisesRegex(GateError, "not explicit"):
            read_worker_flags({"AI_DEV_SAFE_WORKERS_ENABLED": "true"})

    def test_truthy_and_header_sha_helpers(self):
        self.assertTrue(truthy("TRUE"))
        self.assertFalse(truthy("disabled"))
        self.assertEqual(header_sha({"x-cst-commit-sha": CANDIDATE_SHA}), CANDIDATE_SHA)


class RollbackOrderingTests(unittest.TestCase):
    def run_scenario(self, *, complete=False, rollback="qa-backup",
                     exists=True, identity="original", cleanup_error=False,
                     restore_error=False, static_cleanup_error=False,
                     health_sha=BASELINE_SHA):
        calls = []
        def remove(name):
            calls.append(("remove", name))
            if name == "qa-canary" and cleanup_error:
                raise OSError("synthetic canary cleanup")
        def inspect(name):
            calls.append(("inspect", name))
            return {"Id": identity if name == "qa-backup" else "original"}
        def command(*args):
            calls.append(tuple(args))
            if args[:2] == ("docker", "rename") and restore_error:
                raise RuntimeError("synthetic restore failure")
        def subprocess_mock(*args, **kwargs):
            calls.append(("backup_exists",))
            return SimpleNamespace(returncode=0 if exists else 1)
        def remove_static(path):
            calls.append(("remove_static",))
            if static_cleanup_error:
                raise OSError("synthetic static cleanup")
        release = SimpleNamespace(
            DEV="qa-live", remove=remove, inspect=inspect, command=command,
            wait=lambda *a: calls.append(("wait",)),
            smoke=lambda *a: calls.append(("smoke",)),
            verify_https_local=lambda *a: calls.append(("verify",)),
        )
        tempstatic = Mock()
        tempstatic.exists.return_value = static_cleanup_error
        failure = None
        with patch.object(release_module.subprocess, "run", side_effect=subprocess_mock), \
             patch.object(release_module.shutil, "rmtree", side_effect=remove_static), \
             patch.object(release_module, "read_health",
                          return_value=(200, {"x-cst-commit-sha": health_sha}, {"status": "ok"})), \
             patch("builtins.print") as log:
            try:
                release_module.finalize_backport(
                    release, "qa-canary", complete, rollback, None,
                    tempstatic, {"devContainerId": "original"})
            except Exception as exc:
                failure = exc
            restored = any("ROLLED_BACK_VERIFIED" in str(c) for c in log.call_args_list)
        return calls, failure, restored

    def test_restore_before_canary_cleanup(self):
        calls, error, restored = self.run_scenario()
        self.assertIsNone(error)
        self.assertTrue(restored)
        self.assertLess(calls.index(("inspect", "qa-backup")),
                        calls.index(("remove", "qa-live")))
        self.assertLess(calls.index(("verify",)), calls.index(("remove", "qa-canary")))

    def test_canary_cleanup_exception_does_not_prevent_rollback(self):
        calls, error, restored = self.run_scenario(cleanup_error=True)
        self.assertIsNone(error)
        self.assertTrue(restored)

    def test_missing_backup_never_removes_live(self):
        calls, error, restored = self.run_scenario(exists=False)
        self.assertIsInstance(error, GateError)
        self.assertFalse(restored)
        self.assertNotIn(("remove", "qa-live"), calls)

    def test_wrong_backup_identity_never_removes_live(self):
        calls, error, restored = self.run_scenario(identity="unrelated")
        self.assertIsInstance(error, GateError)
        self.assertFalse(restored)
        self.assertNotIn(("remove", "qa-live"), calls)

    def test_failure_before_swap_preserves_live(self):
        calls, error, restored = self.run_scenario(rollback=None)
        self.assertIsNone(error)
        self.assertFalse(restored)
        self.assertNotIn(("remove", "qa-live"), calls)

    def test_completed_release_does_not_rollback(self):
        calls, error, restored = self.run_scenario(complete=True)
        self.assertIsNone(error)
        self.assertFalse(restored)
        self.assertNotIn(("remove", "qa-live"), calls)

    def test_cleanup_exception_preserves_original_restore_failure(self):
        calls, error, restored = self.run_scenario(cleanup_error=True, restore_error=True)
        self.assertIsInstance(error, RuntimeError)
        self.assertEqual(str(error), "synthetic restore failure")
        self.assertFalse(restored)

    def test_static_cleanup_exception_does_not_undo_verified_rollback(self):
        calls, error, restored = self.run_scenario(static_cleanup_error=True)
        self.assertIsNone(error)
        self.assertTrue(restored)

    def test_wrong_public_baseline_sha_cannot_report_rollback_pass(self):
        calls, error, restored = self.run_scenario(health_sha="0" * 40)
        self.assertIsInstance(error, GateError)
        self.assertFalse(restored)


if __name__ == "__main__":
    unittest.main(verbosity=2)


class NginxModelRouteTests(unittest.TestCase):
    CONFIG = """
server {
    location = /api/ai/agent-runtime/v1/chat/completions {
        proxy_pass http://127.0.0.1:18086;
        proxy_set_header Host $host;
    }
}
"""

    def test_reads_exact_loopback_model_route_port(self):
        self.assertEqual(parse_nginx_model_route_port(self.CONFIG), 18086)

    def test_rejects_missing_model_route(self):
        with self.assertRaisesRegex(GateError, "missing or duplicated"):
            parse_nginx_model_route_port("server { location /health { return 200; } }")

    def test_rejects_duplicate_model_routes(self):
        with self.assertRaisesRegex(GateError, "missing or duplicated"):
            parse_nginx_model_route_port(self.CONFIG + self.CONFIG)

    def test_rejects_non_loopback_or_named_upstream(self):
        config = self.CONFIG.replace("127.0.0.1:18086", "localhost:18086")
        with self.assertRaisesRegex(GateError, "exactly one loopback"):
            parse_nginx_model_route_port(config)

    def test_rejects_multiple_proxy_pass_directives(self):
        config = self.CONFIG.replace(
            "proxy_set_header Host $host;",
            "proxy_pass http://127.0.0.1:18085;\n        proxy_set_header Host $host;",
        )
        with self.assertRaisesRegex(GateError, "exactly one loopback"):
            parse_nginx_model_route_port(config)


class RoutedPolicyContainerTests(unittest.TestCase):
    def container(self, port=18086):
        return {
            "Id": "policy-container-id",
            "Name": "/core-ai-usage-policy-dev-next-20261211",
            "State": {
                "Running": True,
                "Status": "running",
                "Health": {"Status": "healthy"},
            },
            "HostConfig": {
                "NetworkMode": "ai-core-workers_control",
                "ReadonlyRootfs": True,
                "SecurityOpt": ["no-new-privileges"],
                "CapDrop": ["ALL"],
                "PortBindings": {
                    "3000/tcp": [{"HostIp": "127.0.0.1", "HostPort": str(port)}],
                },
            },
        }

    def test_exact_active_routed_container_passes(self):
        result = validate_routed_policy_container(self.container(), 18086)
        self.assertEqual(result, {
            "containerId": "policy-container-id",
            "containerName": "core-ai-usage-policy-dev-next-20261211",
            "hostPort": 18086,
            "health": "healthy",
        })

    def test_rejects_unhealthy_routed_container(self):
        item = self.container()
        item["State"]["Health"]["Status"] = "unhealthy"
        with self.assertRaisesRegex(GateError, "running and Docker-healthy"):
            validate_routed_policy_container(item, 18086)

    def test_rejects_wrong_container_name(self):
        item = self.container()
        item["Name"] = "/unrelated-api"
        with self.assertRaisesRegex(GateError, "approved DEV usage-policy"):
            validate_routed_policy_container(item, 18086)

    def test_rejects_route_port_mismatch(self):
        with self.assertRaisesRegex(GateError, "loopback port binding"):
            validate_routed_policy_container(self.container(18085), 18086)

    def test_rejects_unexpected_network_or_unsafe_container(self):
        item = self.container()
        item["HostConfig"]["NetworkMode"] = "bridge"
        with self.assertRaisesRegex(GateError, "network is unexpected"):
            validate_routed_policy_container(item, 18086)
        item = self.container()
        item["HostConfig"]["ReadonlyRootfs"] = False
        with self.assertRaisesRegex(GateError, "security posture is unsafe"):
            validate_routed_policy_container(item, 18086)
