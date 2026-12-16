import copy
import unittest

from tenant_pos_dev_config_patch import (
    CANDIDATE_SHA, SHEETS_ENV, CandidateRejected, project_issue87,
)


def fixture():
    return {
        "services": {
            "api": {
                "image": "synthetic-dev-image",
                "env_file": ["synthetic-dev.env"],
                "environment": {
                    "APP_ENV": "development",
                    "NODE_ENV": "development",
                    "DEPLOY_COMMIT_SHA": CANDIDATE_SHA,
                    SHEETS_ENV: "",
                    "OAUTH_FIXTURE": "synthetic-only",
                    "DB_FIXTURE": "synthetic-only",
                },
                "networks": {"isolated": {}},
                "restart": "unless-stopped",
                "volumes": ["synthetic-storage"],
            },
            "postgres": {"networks": {"isolated": {}}},
        },
        "networks": {"isolated": {"internal": True}},
    }


class ConfigPatchTest(unittest.TestCase):
    def test_exact_diff(self):
        before = fixture()
        snapshot = copy.deepcopy(before)
        expected = copy.deepcopy(before)
        del expected["services"]["api"]["environment"][SHEETS_ENV]
        out = project_issue87(before)
        self.assertTrue(out.changed)
        self.assertEqual(out.classification, "EXACT_EMPTY_OVERRIDE_OMITTED")
        self.assertEqual(out.manifest, expected)
        self.assertEqual(before, snapshot)

    def test_safe_result_representation(self):
        out = project_issue87(fixture())
        self.assertNotIn("synthetic-only", repr(out))
        self.assertIn("EXACT_EMPTY_OVERRIDE_OMITTED", repr(out))

    def test_idempotent(self):
        out = project_issue87(fixture())
        again = project_issue87(out.manifest)
        self.assertFalse(again.changed)
        self.assertEqual(again.manifest, out.manifest)

    def test_nonempty_preserved_by_rejection(self):
        for value in ("synthetic-value", " ", None, False, 0):
            with self.subTest(value_type=type(value).__name__):
                before = fixture()
                before["services"]["api"]["environment"][SHEETS_ENV] = value
                with self.assertRaisesRegex(CandidateRejected, "^SHEETS_OVERRIDE_NOT_EXPLICITLY_EMPTY$"):
                    project_issue87(before)
                self.assertEqual(before["services"]["api"]["environment"][SHEETS_ENV], value)

    def test_prod_markers_rejected(self):
        for key in ("APP_ENV", "NODE_ENV"):
            with self.subTest(key=key):
                before = fixture()
                before["services"]["api"]["environment"][key] = "production"
                with self.assertRaisesRegex(CandidateRejected, "^DEV_MARKERS_REQUIRED$"):
                    project_issue87(before)

    def test_wrong_release_rejected(self):
        before = fixture()
        before["services"]["api"]["environment"]["DEPLOY_COMMIT_SHA"] = "wrong-commit"
        with self.assertRaisesRegex(CandidateRejected, "^EXACT_CANDIDATE_REQUIRED$"):
            project_issue87(before)

    def test_missing_env_file_rejected(self):
        for value in (None, "", [], [" "], [None], {}):
            with self.subTest(value_type=type(value).__name__):
                before = fixture()
                before["services"]["api"]["env_file"] = value
                with self.assertRaisesRegex(CandidateRejected, "^EXISTING_ENV_FILE_REQUIRED$"):
                    project_issue87(before)

    def test_string_env_file_preserved(self):
        before = fixture()
        before["services"]["api"]["env_file"] = "synthetic-dev.env"
        self.assertEqual(project_issue87(before).manifest["services"]["api"]["env_file"],
                         "synthetic-dev.env")

    def test_environment_list_rejected(self):
        before = fixture()
        before["services"]["api"]["environment"] = ["GOOGLE_SERVICE_ACCOUNT_JSON="]
        with self.assertRaisesRegex(CandidateRejected, "^ENVIRONMENT_NOT_MAPPING$"):
            project_issue87(before)

    def test_unknown_layout_rejected(self):
        for before in (None, [], {}, {"services": {"api": []}}):
            with self.subTest(value_type=type(before).__name__):
                with self.assertRaises(CandidateRejected):
                    project_issue87(before)

    def test_non_api_scope_preserved(self):
        before = fixture()
        before["services"]["postgres"]["environment"] = {SHEETS_ENV: ""}
        out = project_issue87(before)
        self.assertEqual(out.manifest["services"]["postgres"],
                         before["services"]["postgres"])
        self.assertEqual(out.manifest["networks"], before["networks"])


if __name__ == "__main__":
    unittest.main()
