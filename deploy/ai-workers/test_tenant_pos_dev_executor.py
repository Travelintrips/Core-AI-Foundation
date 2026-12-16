import contextlib
import io
import os
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch
import tenant_pos_dev_executor as op


class TestOperator(unittest.TestCase):
    def setUp(self):
        self.env = dict(op.ENV, SESSION_SECRET="test")
        self.env.update({key: "postgres://tenant-pos-dev-postgres/test" for key in op.DB})
        self.old = dict(Id=op.OLD, Image=op.IMAGE, State={"Running": True},
                        NetworkSettings={"Networks": {op.NET: {"IPAddress": op.IP}}})
        self.lines = ["GOOGLE_CLIENT_ID=x", "GOOGLE_CLIENT_SECRET=y",
                      "GOOGLE_CALLBACK_URL=" + op.CALLBACK]

    def config(self):
        self.old["Config"] = {"Env": [k + "=" + v for k, v in self.env.items()]}
        return op.config(self.old, self.lines)

    def test_valid(self):
        self.assertIn("ENABLE_DEV_LOGIN=false", self.config())

    def test_bad_input(self):
        for key in [*op.DB, *op.ENV, "SESSION_SECRET"]:
            with self.subTest(key=key), patch.dict(self.env, {key: "wrong\nEXTRA=1"}):
                self.assertRaises(ValueError, self.config)

    def test_extra_env(self):
        self.lines.append("OPENAI_API_KEY=bad")
        self.assertRaises(ValueError, self.config)

    def test_callback(self):
        self.lines[-1] += ".invalid"
        self.assertRaises(ValueError, self.config)

    def test_target(self):
        self.old["Id"] = "other"
        self.assertRaises(ValueError, self.config)

    def test_deny(self):
        for args in [["prod"], ["activate", "prod"], ["openclaw"], [], ["shell"]]:
            self.assertRaises(ValueError, op.run, args)
        with patch.object(op.os, "geteuid", return_value=1000):
            self.assertRaises(ValueError, op.run, ["activate"])

    def test_recovery(self):
        with patch.object(op, "docker", return_value="candidate") as docker, \
             patch.object(op, "Path") as path, patch.object(op, "hashlib") as hashes, \
             patch.object(op, "config"), patch.object(op, "check"), \
             patch.object(op, "inspect", side_effect=[self.old, {"NetworkSettings": {
                 "Networks": {op.NET: {"IPAddress": "172.28.0.4"}}}}, {"State": {"Running": False}}]), \
             patch.object(op, "ready", side_effect=[None, RuntimeError(), None]) as ready:
            path.return_value.is_symlink.return_value = False
            path.return_value.stat.return_value.st_uid = 0
            path.return_value.stat.return_value.st_mode = 0o600
            hashes.sha256.return_value.hexdigest.return_value = (
                "e6188bf095c307c1ee71388ad16d01cfc46a489dd9c39a697efbae65a249cc75")
            self.assertRaises(RuntimeError, op.activate)
            docker.assert_any_call("rm", "-f", "candidate")
            docker.assert_called_with("start", op.OLD)
            ready.assert_called_with(op.URL, False)


class TestCandidateIntakeBoundary(unittest.TestCase):
    def setUp(self):
        self.result = {"stage": "ARTIFACT_VALIDATED", "environment": "DEV",
                       "releaseAuthorized": False, "executorAccepted": False,
                       "runtimeActivated": False, "prodAuthorized": False}

    def test_intake_never_uses_runtime(self):
        with patch.object(op.os, "geteuid", return_value=0), \
             patch.object(op, "intake_candidate", return_value=self.result) as intake, \
             patch.object(op, "inspect") as inspect, \
             patch.object(op, "activate") as activate, \
             patch.object(op, "verify_live") as verify, \
             patch.object(op, "docker") as docker, \
             contextlib.redirect_stdout(io.StringIO()) as output:
            op.run(["intake"])
            intake.assert_called_once_with()
            for operation in (inspect, activate, verify, docker):
                operation.assert_not_called()
            self.assertIn('"releaseAuthorized": false', output.getvalue())

    def test_no_arbitrary_intake_arguments(self):
        with patch.object(op.os, "geteuid", return_value=0):
            for args in (["intake", "prod"], ["intake", "archive.zip"]):
                with self.subTest(args=args), self.assertRaises(ValueError):
                    op.run(args)

    def test_nonroot_rejected(self):
        with patch.object(op.os, "geteuid", return_value=1000):
            with self.assertRaises(ValueError):
                op.run(["intake"])

    def test_refuse_authorization_claim(self):
        with patch.object(op, "_read_pinned_candidate", return_value=b"dummy"), \
             patch("tenant_pos_dev_candidate_intake.verify_pinned_bytes",
                   return_value={**self.result, "releaseAuthorized": True}):
            with self.assertRaises(ValueError):
                op.intake_candidate()

    def test_fixed_file_and_metadata_synthetic(self):
        # Simulate only root ownership in an ordinary temporary directory.
        # Files are real synthetic fixtures and no installed operator is used.
        actual_fstat = os.fstat
        def simulated_root(fd):
            info = actual_fstat(fd)
            return SimpleNamespace(st_mode=info.st_mode, st_uid=0,
                                   st_nlink=info.st_nlink, st_size=info.st_size)
        with tempfile.TemporaryDirectory() as root:
            stage = Path(root, op.INTAKE_DIR)
            stage.mkdir(mode=0o700)
            artifact = stage / op.INTAKE_FILE
            artifact.write_bytes(b"synthetic")
            artifact.chmod(0o600)
            with patch.object(op, "INTAKE_ROOT", Path(root)), \
                 patch.object(op.os, "fstat", side_effect=simulated_root):
                self.assertEqual(op._read_pinned_candidate(), b"synthetic")
                artifact.chmod(0o644)
                with self.assertRaises(ValueError):
                    op._read_pinned_candidate()
                artifact.unlink()
                outside = Path(root, "unrelated")
                outside.write_bytes(b"synthetic")
                artifact.symlink_to(outside)
                with self.assertRaises(OSError):
                    op._read_pinned_candidate()

    def test_wrong_owner_is_rejected(self):
        with patch.object(op.os, "fstat", return_value=SimpleNamespace(
                st_mode=0o040700, st_uid=1000)):
            with self.assertRaises(ValueError):
                op._require_private_directory(1)
