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
