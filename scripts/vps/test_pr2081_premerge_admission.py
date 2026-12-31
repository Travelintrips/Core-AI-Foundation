import copy
import unittest
from datetime import datetime, timezone
from pr2081_premerge_admission import (REPO, PR, HEAD, BASE, IMAGE, CUSTODIAN,
    MANDATORY, Denied, canonical_grant, validate, decode_pages)

class AdmissionTest(unittest.TestCase):
    def setUp(self):
        self.now = datetime(2026,12,31,8,5,tzinfo=timezone.utc)
        self.pr = {"number": PR, "state":"open", "draft":False, "merged":False,
            "mergeable_state":"clean", "user":{"login":"Travelintrips"},
            "head":{"sha":HEAD,"repo":{"full_name":REPO}},
            "base":{"ref":"develop","sha":BASE,"repo":{"full_name":REPO}}}
        self.rules = [{"type":"required_status_checks","parameters":{
            "strict_required_status_checks_policy":True,
            "required_status_checks":[{"context":k,"integration_id":v} for k,v in MANDATORY.items()]}}]
        self.checks = [{"name":k,"app":{"id":v},"id":i,"head_sha":HEAD,
                        "status":"completed","conclusion":"success"}
                       for i,(k,v) in enumerate(MANDATORY.items())]
        self.reviews = [{"id":1,"user":{"login":CUSTODIAN},"state":"APPROVED","commit_id":HEAD,
            "author_association":"COLLABORATOR","submitted_at":"2026-12-31T08:00:00Z",
            "body":canonical_grant("2026-12-31T08:20:00Z")}]
        self.base, self.image = BASE, IMAGE
    def run_gate(self):
        return validate(self.pr,self.base,self.rules,self.checks,self.reviews,self.image,self.now)
    def deny(self, reason):
        with self.assertRaisesRegex(Denied, reason):
            self.run_gate()
    def test_cli_paginated_json(self):
        self.assertEqual(decode_pages('[1]\n[2]'), [[1],[2]])
        self.assertEqual(decode_pages('{"check_runs":[]}'), [{"check_runs":[]}])
    def test_valid_is_evidence_only(self):
        r=self.run_gate()
        self.assertEqual(r["decision"],"ADMISSION_EVIDENCE_PASS_ONLY")
        self.assertFalse(r["activation_authorized"])
        self.assertFalse(r["prod_authorized"])
    def test_source_only_approval(self):
        self.reviews[0]["body"]=""
        self.deny("EXPLICIT_RELEASE_GRANT_MISSING")
    def test_closed(self):
        self.pr["state"]="closed"
        self.deny("PR_NOT_OPEN_CLEAN")
    def test_draft(self):
        self.pr["draft"]=True
        self.deny("PR_NOT_OPEN_CLEAN")
    def test_base_drift(self):
        self.base="a"*40
        self.deny("HEAD_OR_BASE_CHANGED")
    def test_head_drift(self):
        self.pr["head"]["sha"]="b"*40
        self.deny("HEAD_OR_BASE_CHANGED")
    def test_fork(self):
        self.pr["head"]["repo"]["full_name"]="other/repo"
        self.deny("HEAD_OR_BASE_CHANGED")
    def test_image_drift(self):
        self.image="sha256:"+"a"*64
        self.deny("IMAGE_ID_MISMATCH")
    def test_rules_missing(self):
        self.rules=[]
        self.deny("REQUIRED_RULESET_MISSING")
    def test_wrong_app(self):
        self.checks[0]["app"]["id"]=1
        self.deny("MISSING_REQUIRED_CHECK")
    def test_newer_failure(self):
        c=copy.deepcopy(self.checks[0]); c.update(id=99, conclusion="failure")
        self.checks.append(c)
        self.deny("REQUIRED_CHECK_NOT_SUCCESS")
    def test_newer_pending(self):
        c=copy.deepcopy(self.checks[0]); c.update(id=99, status="in_progress",conclusion=None)
        self.checks.append(c)
        self.deny("REQUIRED_CHECK_NOT_SUCCESS")
    def test_unrelated_approval(self):
        self.reviews[0]["user"]["login"]="unknown"
        self.deny("CUSTODIAN_REVIEW_MISSING")
    def test_stale_approval(self):
        self.reviews[0]["commit_id"]="b"*40
        self.deny("CUSTODIAN_APPROVAL_STALE")
    def test_revoked_approval(self):
        r=copy.deepcopy(self.reviews[0]); r.update(id=2,state="DISMISSED",submitted_at="2026-12-31T08:01:00Z")
        self.reviews.append(r)
        self.deny("CUSTODIAN_APPROVAL_STALE")
    def test_scope_expansion(self):
        self.reviews[0]["body"]=self.reviews[0]["body"].replace("prod=false","prod=true")
        self.deny("RELEASE_GRANT_SCOPE_MISMATCH")
    def test_expired(self):
        self.reviews[0]["body"]=canonical_grant("2026-12-31T08:04:00Z")
        self.deny("RELEASE_GRANT_EXPIRED_OR_TOO_LONG")
    def test_excessive_duration(self):
        self.reviews[0]["body"]=canonical_grant("2026-12-31T09:00:00Z")
        self.deny("RELEASE_GRANT_EXPIRED_OR_TOO_LONG")
    def test_author_cannot_approve(self):
        self.pr["user"]["login"]=CUSTODIAN
        self.deny("CUSTODIAN_IS_AUTHOR")
    def test_distinct_changes_requested(self):
        r=copy.deepcopy(self.reviews[0]); r.update(id=2,state="CHANGES_REQUESTED",user={"login":"another"})
        self.reviews.append(r)
        self.deny("DISTINCT_CHANGES_REQUESTED")

if __name__=="__main__":
    unittest.main()
