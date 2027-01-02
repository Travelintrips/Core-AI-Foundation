import socket
import unittest
from unittest.mock import patch, Mock
from cst_gemini_reviewer_authority_listener import serve_authority_once
from cst_gemini_reviewer_custody_runtime import AuthorityEvidence, _exact
from cst_gemini_reviewer_custody_admission import GrantDenied
from cst_gemini_reviewer_delivery import send_frame, decode_json
from cst_team_onejob_peercred import PeerVerdict

class AuthorityListenerTest(unittest.TestCase):
    def exercise(self, req, evidence, peer=True):
        lookup = Mock(return_value=evidence)
        a,b = socket.socketpair()
        with a,b:
            a.settimeout(1)
            b.settimeout(1)
            send_frame(a, req)
            with patch("cst_gemini_reviewer_authority_listener.os.geteuid",return_value=1004), patch("cst_gemini_reviewer_authority_listener.os.getegid",return_value=1004), patch("cst_gemini_reviewer_authority_listener.verify_unix_peer",return_value=PeerVerdict(peer,"fixture")):
                try:
                    serve_authority_once(b,lookup,broker_uid=1002,broker_gid=1002,service_uid=1004,service_gid=1004)
                except GrantDenied:
                    return None,lookup.call_count
            size=int.from_bytes(_exact(a,4),"big")
            return decode_json(_exact(a,size)),lookup.call_count
    def setUp(self):
        self.req=dict(runId="123",sourceSha="a"*40,workflowSha="b"*40)
        self.ev=AuthorityEvidence(b"context",b"grant",b"source",b"workflow","a"*40,"b"*40)
    def test_roundtrip(self):
        result,count=self.exercise(self.req,self.ev)
        self.assertEqual(count,1)
        self.assertEqual(result["actualSourceSha"],"a"*40)
        self.assertEqual(result["context"],"Y29udGV4dA==")
    def test_wrong_peer(self):
        self.assertEqual(self.exercise(self.req,self.ev,False),(None,0))
    def test_extra_field(self):
        self.assertEqual(self.exercise(dict(self.req,pin="x"),self.ev),(None,0))
    def test_wrong_sha(self):
        self.assertEqual(self.exercise(self.req,AuthorityEvidence(b"c",b"g",b"s",b"w","c"*40,"b"*40)),(None,1))
    def test_empty_artifact(self):
        self.assertEqual(self.exercise(self.req,AuthorityEvidence(b"",b"g",b"s",b"w","a"*40,"b"*40)),(None,1))
