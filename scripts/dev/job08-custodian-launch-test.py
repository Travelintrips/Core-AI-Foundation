"""Offline checks for new custodian; never execute Docker or a DB query."""
import datetime as dt
from importlib.util import module_from_spec,spec_from_file_location
from pathlib import Path
import unittest
spec=spec_from_file_location("launcher",Path(__file__).with_name("job08-custodian-launch.py"))
m=module_from_spec(spec)
spec.loader.exec_module(m)

class Custodian(unittest.TestCase):
    def setUp(self):
        self.now=dt.datetime.now(dt.timezone.utc)
        self.manifest={"jobId":"12345678-1234-4234-9234-123456789abc","coreTaskId":"12345678-1234-4234-9234-123456789abd",
            "commandId":"12345678-1234-4234-9234-123456789abe","hubTaskId":196,"coreSha":"a"*40,"hubSha":"b"*40,
            "sourceSha256":"c"*64,"caSha256":"d"*64,"supervisorKeySha256":"e"*64,
            "deadline":(self.now+dt.timedelta(minutes=10)).isoformat(),"coreImageId":"sha256:"+"f"*64,"supervisorUid":995,"supervisorGid":995}
    def test_manifest_one_job_and_bounded_deadline(self):
        m.validate_manifest(self.manifest,self.now)
        for change in ({"hubTaskId":195},{"coreTaskId":self.manifest["jobId"]},{"supervisorUid":0},
                       {"deadline":(self.now+dt.timedelta(seconds=60)).isoformat()},
                       {"deadline":(self.now+dt.timedelta(minutes=31)).isoformat()},{"extra":"forbidden"}):
            with self.subTest(change=change),self.assertRaises(m.Hold): m.validate_manifest({**self.manifest,**change},self.now)
    def test_only_worker_pooler_and_one_env_key(self):
        good=b"JOB08_WORKER_DATABASE_URL=postgresql://job08_dev_worker_login.xssrfshdrtdfupgqwfdw:synthetic@aws-1-ap-southeast-2.pooler.supabase.com:6543/postgres\n"
        m.validate_worker_file(good)
        for bad in (good.replace(b"job08_dev_worker_login",b"postgres"),good.replace(b"6543",b"5432"),
                    good.replace(b"xssrfshdrtdfupgqwfdw",b"wrong"),good.replace(b"/postgres",b"/postgres?sslmode=disable"),
                    good+b"NODE_OPTIONS=malicious\n"):
            with self.assertRaises(m.Hold):m.validate_worker_file(bad)
    def test_fixed_bounded_container_no_port_or_secrets_in_argv(self):
        args=m.build_args(self.manifest)
        self.assertIn("--init",args)
        self.assertIn("--read-only",args)
        self.assertIn("--cap-drop",args)
        self.assertIn("no-new-privileges",args)
        self.assertIn("AI_DISPATCHER_ENABLED=false",args)
        self.assertNotIn("--privileged",args)
        self.assertNotIn("--publish",args)
        self.assertNotIn("--rm",args)
        self.assertNotIn("JOB08_WORKER_DATABASE_URL",str(args))
        self.assertEqual(args[-3:],["/bin/sh",self.manifest["coreImageId"],"/app/scripts/dev/job08-custodian-entry.sh"])

if __name__=="__main__": unittest.main()
