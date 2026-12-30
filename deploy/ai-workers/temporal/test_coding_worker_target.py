import os
import runpy
import unittest
from pathlib import Path
from unittest.mock import patch

SOURCE = Path(__file__).with_name("coding-worker.py")


class WorkerApiTargetTests(unittest.TestCase):
    def test_defaults_to_internal_dev_core_api(self):
        with patch.dict(os.environ, {}, clear=True):
            source = runpy.run_path(str(SOURCE))
        self.assertEqual(source["API_BASE"], "http://core-ai-dev:8080/api")

    def test_dedicated_temporal_dev_target_overrides_legacy_shared_base(self):
        with patch.dict(
            os.environ,
            {
                "TEMPORAL_CODING_AI_CORE_BASE_URL": "http://core-ai-dev:8080/api",
                "AI_CORE_BASE_URL": "https://aicore.cstlogistic.co.id/api",
            },
            clear=True,
        ):
            source = runpy.run_path(str(SOURCE))
        self.assertEqual(source["API_BASE"], "http://core-ai-dev:8080/api")

    def test_dedicated_target_is_normalized(self):
        with patch.dict(
            os.environ,
            {"TEMPORAL_CODING_AI_CORE_BASE_URL": "http://core-ai-dev:8080/api/"},
            clear=True,
        ):
            source = runpy.run_path(str(SOURCE))
        self.assertEqual(source["API_BASE"], "http://core-ai-dev:8080/api")


if __name__ == "__main__":
    unittest.main(verbosity=2)
