import unittest
import subprocess
from datetime import datetime, timezone
from unittest.mock import patch
from urllib.error import URLError
import pr2081_premerge_executor as e
from pr2081_premerge_admission import Denied, HEAD, IMAGE

class ExecutorTests(unittest.TestCase):
    def setUp(self):
        self.cfg={"executor_sha256":"a"*64,"admission_sha256":"b"*64,
          "approved_pr_head":"c"*40,"port":18189,
          "database_url":f"postgresql://review_role.{e.DEV_PROJECT}:placeholder@aws-0-test.pooler.supabase.com:5432/postgres",
          "session_secret":"synthetic-"+"x"*32,"github_read_token":"synthetic-token",
          "reviewer_public_key":"-----BEGIN PUBLIC KEY-----\nsynthetic\n-----END PUBLIC KEY-----"}
        self.env=e.config_env(self.cfg)
        self.snap={"core-ai-dev":("id","sha256:77871d876251b1b35d841596261f606feecc674e84d02b7f1b354310e30f2274","start")}
    def die(self,reason,fn):
        with self.assertRaisesRegex(Denied,reason): fn()
    def test_baseline_unknown_no_go(self):
        self.die("BASELINE_SHA_UNVERIFIED",lambda:e.verify_baseline(self.snap,(200,"unknown",b'{"status":"ok"}')))
    def test_baseline_match(self):
        e.verify_baseline(self.snap,(200,e.BASELINE,b'{"status":"ok"}'))
    def test_old_baseline_sha_denied(self):
        self.die("BASELINE_SHA_UNVERIFIED",lambda:e.verify_baseline(self.snap,(200,"0f9f3508b359cdf03ff6271d53190d7ed19d6f68",b'{"status":"ok"}')))
    def test_old_baseline_image_denied_even_with_new_header(self):
        self.snap["core-ai-dev"]=("id","sha256:568a34c4068c5c99b493bcea7971e2a85524e89b050e1912511364721c3df2dd","start")
        self.die("BASELINE_IMAGE_MISMATCH",lambda:e.verify_baseline(self.snap,(200,e.BASELINE,b'{"status":"ok"}')))
    def test_previous_pinned_baseline_image_denied(self):
        self.snap["core-ai-dev"]=("id","sha256:f393f29ce111c57bcf7791f5e45125f5b672fbf6c6cbe52f6db73a2cc4ed2089","start")
        self.die("BASELINE_IMAGE_MISMATCH",lambda:e.verify_baseline(self.snap,(200,e.BASELINE,b'{"status":"ok"}')))
    def test_wrong_runtime_image(self):
        self.snap["core-ai-dev"]=("id","wrong","start")
        self.die("BASELINE_IMAGE_MISMATCH",lambda:e.verify_baseline(self.snap,(200,e.BASELINE,b'{"status":"ok"}')))
    def test_no_prod_credentials(self):
        self.cfg["database_url"]=self.cfg["database_url"].replace(e.DEV_PROJECT,"wrongproject")
        self.die("DEV_DB_PROJECT_MISMATCH",lambda:e.config_env(self.cfg))
    def test_no_broad_db_role(self):
        self.cfg["database_url"]=self.cfg["database_url"].replace("review_role.","postgres.")
        self.die("BROAD_DATABASE_ROLE_DENIED",lambda:e.config_env(self.cfg))
    def test_extra_env_rejected(self):
        self.cfg["provider_key"]="unrelated"
        self.die("CONFIG_SCOPE_MISMATCH",lambda:e.config_env(self.cfg))
    def test_no_private_key(self):
        self.cfg["reviewer_public_key"]+="PRIVATE KEY"
        self.die("REVIEW_PUBLIC_KEY_INVALID",lambda:e.config_env(self.cfg))
    def test_no_other_workers(self):
        self.assertEqual(self.env["AI_DEV_BACKGROUND_RUNTIME_ENABLED"],"false")
        self.assertEqual(self.env["AI_CORE_DEV_CONTINUITY_ENABLED"],"false")
        self.assertEqual(self.env["AI_DISPATCHER_ENABLED"],"false")
        self.assertEqual(self.env["AI_DEV_SAFE_WORKERS_ENABLED"],"false")
    def test_command_bound(self):
        args=e.launch_args(18189,600,self.env)
        self.assertIn("127.0.0.1:18189:3000",args)
        self.assertIn(IMAGE,args)
        self.assertIn("600s",args)
        self.assertIn("--rm",args)
        self.assertIn("--read-only",args)
        self.assertNotIn(self.cfg["github_read_token"],args)
        self.assertNotIn(self.cfg["database_url"],args)
        self.assertNotIn("--privileged",args)
        self.assertNotIn("--volume",args)
        self.assertNotIn("--network=host",args)
    def test_invalid_duration(self):
        self.die("GRANT_DURATION_INVALID",lambda:e.launch_args(18189,1801,self.env))
    def test_invalid_port(self):
        self.die("PORT_OUT_OF_SCOPE",lambda:e.launch_args(443,600,self.env))
    def test_wrong_flags(self):
        self.env["AI_DISPATCHER_ENABLED"]="true"
        self.die("REVIEW_ONLY_FLAGS_INVALID",lambda:e.launch_args(18189,600,self.env))
    def test_extra_runtime_env(self):
        self.env["OPENAI_API_KEY"]="synthetic"
        self.die("REVIEW_ONLY_FLAGS_INVALID",lambda:e.launch_args(18189,600,self.env))
    def test_distinct_late_objection_old_commit(self):
        issued=datetime(2026,12,31,8,0,tzinfo=timezone.utc)
        r={"state":"CHANGES_REQUESTED","commit_id":"b"*40,"user":{"login":"reviewer"},
           "submitted_at":"2026-12-31T08:01:00Z"}
        self.die("EXECUTOR_DISTINCT_OBJECTION",lambda:e.verify_distinct_objections([r],"a"*40,issued))
    def test_distinct_older_objection_other_commit(self):
        issued=datetime(2026,12,31,8,0,tzinfo=timezone.utc)
        e.verify_distinct_objections([{"state":"CHANGES_REQUESTED","commit_id":"b"*40,
           "user":{"login":"reviewer"},"submitted_at":"2026-12-31T07:59:00Z"}],"a"*40,issued)
    def test_missing_objection_timestamp_denied(self):
        issued=datetime(2026,12,31,8,0,tzinfo=timezone.utc)
        r={"state":"CHANGES_REQUESTED","commit_id":"b"*40,"user":{"login":"reviewer"}}
        self.die("EXECUTOR_OBJECTION_TIME_INVALID",lambda:e.verify_distinct_objections([r],"a"*40,issued))
    @patch.object(e.admission,"gh")
    @patch.object(e,"file_hash",side_effect=["a"*64,"b"*64])
    @patch.object(e,"secure_installed_file")
    @patch.object(e.os,"geteuid",return_value=0)
    def test_local_install_is_network_free(self,uid,secure,digest,gh):
        with patch.object(e,"__file__",str(e.INSTALL)), patch.object(e.admission,"__file__","/usr/local/sbin/pr2081_premerge_admission.py"):
            installed,sha=e.verify_local_install(self.cfg)
        self.assertEqual(sha,self.cfg["approved_pr_head"])
        self.assertEqual(len(installed),2)
        gh.assert_not_called()
    @patch.object(e.admission,"gh")
    @patch.object(e,"file_hash",return_value="d"*64)
    @patch.object(e,"secure_installed_file")
    @patch.object(e.os,"geteuid",return_value=0)
    def test_local_install_hash_mismatch_denied(self,uid,secure,digest,gh):
        with patch.object(e,"__file__",str(e.INSTALL)), patch.object(e.admission,"__file__","/usr/local/sbin/pr2081_premerge_admission.py"):
            self.die("INSTALL_HASH_MISMATCH",lambda:e.verify_local_install(self.cfg))
        gh.assert_not_called()
    def test_empty_secret_denied(self):
        self.env["CST_OWNER_REVIEW_GITHUB_READ_TOKEN"]=""
        self.die("REVIEW_ONLY_SECRET_INVALID",lambda:e.launch_args(18189,600,self.env))
    def candidate_meta(self):
        return {"id":"a"*64,"name":"/"+e.NAME,"image":IMAGE,"running":True,
          "labels":{"cst.scope":e.NAME,"cst.pr":"2081"},"networks":{e.NETWORK:{}},
          "mounts":[],"privileged":False,"readonly":True,
          "ports":{"3000/tcp":[{"HostIp":"127.0.0.1","HostPort":"18189"}]}}
    def test_candidate_exact_identity(self):
        e.assert_candidate_metadata(self.candidate_meta(),"a"*64,18189)
    def test_replaced_candidate_denied(self):
        m=self.candidate_meta(); m["id"]="b"*64
        self.die("CANDIDATE_IDENTITY_MISMATCH",lambda:e.assert_candidate_metadata(m,"a"*64,18189))
    def test_candidate_wrong_network_denied(self):
        m=self.candidate_meta(); m["networks"]["other"]={}
        self.die("CANDIDATE_ISOLATION_MISMATCH",lambda:e.assert_candidate_metadata(m,"a"*64,18189))
    def test_candidate_nonlocal_port_denied(self):
        m=self.candidate_meta(); m["ports"]["3000/tcp"][0]["HostIp"]="0.0.0.0"
        self.die("CANDIDATE_PORT_MISMATCH",lambda:e.assert_candidate_metadata(m,"a"*64,18189))
    def test_candidate_wrong_scope_denied(self):
        m=self.candidate_meta(); m["labels"]["cst.pr"]="2080"
        self.die("CANDIDATE_SCOPE_MISMATCH",lambda:e.assert_candidate_metadata(m,"a"*64,18189))
    @patch.object(e,"cmd",return_value="")
    @patch.object(e.subprocess,"run")
    def test_cleanup_reconciles_auto_removed(self,run,cmd):
        run.return_value=subprocess.CompletedProcess([],1)
        e.cleanup_candidate("a"*64)
        self.assertIn("a"*64,run.call_args.args[0])
        self.assertIn("id="+"a"*64,cmd.call_args.args)
    @patch.object(e,"cmd",return_value="a"*64)
    @patch.object(e.subprocess,"run")
    def test_cleanup_remaining_denied(self,run,cmd):
        run.return_value=subprocess.CompletedProcess([],1)
        self.die("CANDIDATE_CLEANUP_UNVERIFIED",lambda:e.cleanup_candidate("a"*64))
    def test_fails_in_source_worktree(self):
        self.die("EXECUTOR_NOT_INSTALLED_BY_CUSTODIAN",lambda:e.verify_install(self.cfg))
    @patch.object(e,"health")
    def test_health_probes(self,mock):
        mock.side_effect=[(200,HEAD,b"{}"),(200,HEAD,b'{"checks":{"db":{"status":"ok"},"schema":{"status":"ok"}}}'),(401,None,b"")]
        self.assertTrue(e.candidate_ready(18189))
    @patch.object(e,"health")
    def test_health_anonymous_denial_required(self,mock):
        mock.side_effect=[(200,HEAD,b"{}"),(200,HEAD,b'{"checks":{"db":{"status":"ok"},"schema":{"status":"ok"}}}'),(200,None,b"")]
        self.assertFalse(e.candidate_ready(18189))
    @patch.object(e,"health")
    def test_initial_socket_unavailable(self,mock):
        mock.side_effect=URLError("not ready")
        self.assertFalse(e.candidate_ready(18189))
    @patch.object(e,"health")
    def test_wrong_candidate_health_sha(self,mock):
        mock.return_value=(200,"unknown",b"{}")
        self.assertFalse(e.candidate_ready(18189))

if __name__=="__main__":
    unittest.main()
