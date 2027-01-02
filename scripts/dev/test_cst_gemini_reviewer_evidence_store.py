import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from cst_gemini_reviewer_custody_admission import GrantDenied, canonical
from cst_gemini_reviewer_evidence_store import ProtectedEvidenceStore, _read, _run_name, _check
from cst_gemini_reviewer_authority_lookup import AuthorityLookup
import test_cst_gemini_reviewer_custody_ledger_contract as fixtures


class StoreTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.ref = ("123", "a"*40, "b"*40)
        self.f = fixtures.LedgerContractTest()
        self.f.setUp()
        self.args = self.f.make()
        for folder in ("e", "a"):
            p = self.root / folder
            p.mkdir(mode=0o700)
            (p / _run_name(*self.ref)).mkdir(mode=0o700)
        self.e = self.root / "e" / _run_name(*self.ref)
        self.a = self.root / "a" / _run_name(*self.ref)
        self.put(self.e / "context.json", self.args["context_raw"])
        self.put(self.e / "grant.json", self.args["grant_raw"])
        self.put(self.a / "identity.json", canonical(dict(runId=self.ref[0], actualSourceSha=self.ref[1],actualWorkflowSha=self.ref[2])))
        self.put(self.a / "source.bundle", fixtures.BUNDLE)
        self.put(self.a / "workflow.artifact", fixtures.WORKFLOW)
        self.efd = os.open(self.root / "e", os.O_DIRECTORY | os.O_RDONLY)
        self.afd = os.open(self.root / "a", os.O_DIRECTORY | os.O_RDONLY)
        self.addCleanup(os.close, self.efd)
        self.addCleanup(os.close, self.afd)

    def put(self, path, data):
        path.write_bytes(data)
        path.chmod(0o600)

    def store(self):
        return ProtectedEvidenceStore(envelope_fd=self.efd,envelope_owner=1001,artifact_fd=self.afd,artifact_owner=1002)

    def test_fixture_end_to_end_lookup(self):
        # Real file descriptors, fixture-only publisher ownership translation.
        with patch("cst_gemini_reviewer_evidence_store._check", side_effect=lambda st,owner,**kw: _check(st,os.getuid(),**kw)):
            store = self.store()
            lookup = AuthorityLookup(store.read_envelopes,store.read_artifacts,lambda:fixtures.NOW,
                **{k:self.args[k] for k in ("context_key","context_pin","grant_key","grant_pin","ledger_pin")})
            self.assertEqual(lookup(*self.ref).source_bundle,fixtures.BUNDLE)

    def test_duplicate_publisher_denied(self):
        with self.assertRaises(GrantDenied):
            ProtectedEvidenceStore(envelope_fd=self.efd,envelope_owner=1001,artifact_fd=self.afd,artifact_owner=1001)

    def test_bad_path(self):
        with self.assertRaises(GrantDenied):
            _run_name("../bad",*self.ref[1:])

    def test_symlink_denied(self):
        target = self.e / "grant.json"
        target.unlink()
        target.symlink_to(self.e / "context.json")
        with patch("cst_gemini_reviewer_evidence_store._check", side_effect=lambda st,owner,**kw: _check(st,os.getuid(),**kw)):
            with self.assertRaises(GrantDenied):
                self.store().read_envelopes(*self.ref)

    def test_bad_mode(self):
        p = self.e / "context.json"
        p.chmod(0o666)
        fd = os.open(self.e,os.O_DIRECTORY | os.O_RDONLY)
        try:
            with self.assertRaises(GrantDenied):
                _read(fd,"context.json",os.getuid(),8192)
        finally:
            os.close(fd)

    def test_mismatched_identity(self):
        self.put(self.a / "identity.json",canonical(dict(runId="124",actualSourceSha=self.ref[1],actualWorkflowSha=self.ref[2])))
        with patch("cst_gemini_reviewer_evidence_store._check", side_effect=lambda st,owner,**kw: _check(st,os.getuid(),**kw)):
            with self.assertRaises(GrantDenied):
                self.store().read_artifacts(*self.ref)
