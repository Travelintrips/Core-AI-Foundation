import base64
import hashlib
import importlib.util
import json
import unittest
from pathlib import Path
from unittest.mock import Mock

spec=importlib.util.spec_from_file_location("launch",Path(__file__).with_name("gpt02-publisher-launch.py"))
launch=importlib.util.module_from_spec(spec)
spec.loader.exec_module(launch)

class PublisherLaunchTests(unittest.TestCase):
    def setUp(self):
        der=bytes.fromhex("302a300506032b6570032100")+bytes(32)
        self.image="sha256:"+"a"*64
        self.env={"APP_ENV":"development","NODE_ENV":"development",
            "GPT02_PUBLISHER_LAUNCH_ENABLED":"true","GPT02_PUBLISHER_ENABLED":"false","GPT02_PUBLISHER_IMAGE_ID":self.image,
            launch.PUBLIC_KEY:base64.b64encode(der).decode(),
            launch.PUBLIC_PIN:hashlib.sha256(der).hexdigest(),
            "UNRELATED_SECRET":"synthetic-never-forward"}
        self.network={"Name":launch.NETWORK,"Driver":"bridge","IPAM":{"Config":[{"Gateway":launch.GATEWAY}]}}
        self.inspect=Mock(side_effect=lambda *a: self.image+"\n" if a[0]=="image" else json.dumps([self.network]))
        self.path=Mock()

    def test_only_fixed_isolated_mounts_and_public_env_are_passed(self):
        args=launch.build_command(self.env,self.inspect,self.path)
        self.assertIn("--pull=never",args)
        self.assertIn("--read-only",args)
        self.assertIn("GPT02_PUBLISHER_ENABLED=true",args)
        self.assertEqual(args[args.index("--cap-drop")+1],"ALL")
        self.assertEqual(args[args.index("--publish")+1],"172.20.0.1:18892:18892")
        self.assertNotIn("--privileged",args)
        self.assertNotIn("--pid",args)
        self.assertNotIn("--env-file",args)
        self.assertNotIn("UNRELATED_SECRET"," ".join(args))
        mounts=[args[i+1] for i,x in enumerate(args) if x=="--mount"]
        self.assertEqual(len(mounts),5)
        self.assertEqual([x for x in mounts if not x.endswith(",readonly")],
            [f"type=bind,source={p},target={p}" for p in (launch.PROOF_DIR,launch.REPLAY_DIR)])
        self.assertFalse(any("/run/credentials" in x or "/var/run/docker.sock" in x or "letsencrypt" in x for x in mounts))
        self.assertTrue(any("server-key.pem" in x and x.endswith(",readonly") for x in mounts))
        self.assertEqual([args[i+1] for i,x in enumerate(args) if x=="--env" and "=" not in args[i+1]],
            [launch.PUBLIC_KEY,launch.PUBLIC_PIN])

    def test_disabled_wrong_environment_and_mutable_image_are_denied_before_inspection(self):
        for changed in ({"GPT02_PUBLISHER_LAUNCH_ENABLED":"false"},{"APP_ENV":"production"},{"GPT02_PUBLISHER_IMAGE_ID":"node:22-alpine"}):
            with self.subTest(changed=changed),self.assertRaises(RuntimeError):
                launch.build_command({**self.env,**changed},self.inspect,self.path)
        self.inspect.assert_not_called()
        self.path.assert_not_called()

    def test_missing_pinned_image_or_wrong_bridge_denied(self):
        self.inspect.side_effect=None
        self.inspect.return_value="sha256:"+"b"*64
        with self.assertRaisesRegex(RuntimeError,"PUBLISHER_IMAGE_NOT_PRESENT"):
            launch.build_command(self.env,self.inspect,self.path)
        self.inspect.side_effect=[self.image,json.dumps([{**self.network,"IPAM":{"Config":[{"Gateway":"10.0.0.1"}]}}])]
        with self.assertRaisesRegex(RuntimeError,"PUBLISHER_NETWORK_NOT_PINNED"):
            launch.build_command(self.env,self.inspect,self.path)
        self.path.assert_not_called()

    def test_unit_defaults_host_launch_closed_but_container_listener_is_explicit(self):
        unit=(Path(__file__).with_name("gpt02-worker-proof-publisher.service")).read_text()
        env=(Path(__file__).with_name("gpt02-worker-proof-publisher.env.example")).read_text()
        self.assertNotIn("Environment=GPT02_PUBLISHER_LAUNCH_ENABLED",unit)
        self.assertIn("ExecStop=-/usr/bin/docker stop --time 5 gpt02-worker-proof-publisher-dev",unit)
        self.assertIn("GPT02_PUBLISHER_LAUNCH_ENABLED=false",env)
        self.assertNotIn("Environment=GPT02_PUBLISHER_ENABLED=false",unit)
        self.assertIn('"--env", "GPT02_PUBLISHER_ENABLED=true"',(Path(__file__).with_name("gpt02-publisher-launch.py")).read_text())

    def test_unavailable_tls_or_state_never_returns_launch_command(self):
        self.path.side_effect=RuntimeError("PUBLISHER_PATH_UNSAFE")
        with self.assertRaisesRegex(RuntimeError,"PUBLISHER_PATH_UNSAFE"):
            launch.build_command(self.env,self.inspect,self.path)

if __name__=="__main__":
    unittest.main()
