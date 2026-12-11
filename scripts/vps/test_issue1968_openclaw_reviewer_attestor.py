#!/usr/bin/env python3
from __future__ import annotations
import json
from pathlib import Path
import sqlite3
import sys
import tempfile
import unittest
import uuid

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

sys.path.insert(0, str(Path(__file__).parent))
import issue1968_openclaw_reviewer_attestor as att

HEAD = "439574cc0954c3113f593050d908adeae9d6e201"
SESSION = "11111111-1111-4111-8111-111111111111"
RUN = "openclaw-run-issue1968-1"
SESSION_KEY = "agent:cst-engineering-reviewer:issue1968-pr360-439574cc0954c3113f593050d908adeae9d6e201"


def event(seq, kind, status, tool=None, call=None, **overrides):
    row = {
        "sequence": seq, "kind": kind, "action": kind + "." + status,
        "status": status, "error_code": None, "agent_id": att.REVIEWER_AGENT,
        "session_key": SESSION_KEY, "session_id": SESSION, "run_id": RUN,
        "tool_name": tool, "tool_call_id": call,
    }
    row.update(overrides)
    return row


class ReviewerAttestorTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.db = self.root / "audit.sqlite"
        self.config = self.root / "openclaw.json"
        self.snapshot = self.root / "snapshot"
        self.snapshot.mkdir()
        self.report_path = self.root / "report.json"
        self.paths = [f"artifacts/api-server/scripts/security/file-{i:02d}.py" for i in range(30)]
        diff = "".join(f"diff --git a/{p} b/{p}\n" for p in self.paths).encode()
        (self.snapshot / "PR360.diff").write_bytes(diff)
        self.manifest = {
            "kind": "CST_DEV_ISSUE1968_OPENCLAW_REVIEW_SNAPSHOT_V1",
            "repository": att.REVIEWER_REPO,
            "pullRequest": 360,
            "baseRef": "develop",
            "baseSha": "c48d855ad88ac25b22e93d4709a3f7595c6c05dc",
            "headSha": "439574cc0954c3113f593050d908adeae9d6e201",
            "patchSha256": att.sha256(diff),
            "changedFiles": [{"path": p} for p in self.paths],
        }
        (self.snapshot / "MANIFEST.json").write_text(json.dumps(self.manifest), encoding="utf-8")
        deny = ["exec", "process", "write", "edit", "apply_patch", "group:plugins"]
        self.config.write_text(json.dumps({
            "logging": {"audit": {"enabled": True, "executionIdentity": True, "messages": "off"}},
            "agents": {"entries": {att.REVIEWER_AGENT: {
                "tools": {"allow": ["ls", "read"], "deny": deny},
                "skills": [], "subagents": {"allowAgents": []},
            }}},
            "bindings": [],
        }), encoding="utf-8")
        self.report = {
            "repository": att.REVIEWER_REPO,
            "pullRequest": 360,
            "baseSha": self.manifest["baseSha"],
            "headSha": self.manifest["headSha"],
            "patchSha256": self.manifest["patchSha256"],
            "reviewerAgent": att.REVIEWER_AGENT,
            "executorAgent": att.EXECUTOR_AGENT,
            "sessionId": SESSION,
            "verdict": "PASS_SOURCE_ONLY",
            "reviewedPaths": self.paths.copy(),
            "unreviewedPaths": [],
            "findings": [],
        }
        self.report_path.write_text(json.dumps(self.report), encoding="utf-8")
        self.events = [
            event(1, "agent_run", "started"),
            event(2, "tool_action", "started", "ls", "call-1"),
            event(3, "tool_action", "succeeded", "ls", "call-1"),
            event(4, "tool_action", "started", "read", "call-2"),
            event(5, "tool_action", "succeeded", "read", "call-2"),
            event(6, "agent_run", "succeeded"),
        ]
        conn = sqlite3.connect(self.db)
        conn.execute("""CREATE TABLE audit_events (
            sequence INTEGER PRIMARY KEY, kind TEXT, action TEXT, status TEXT,
            error_code TEXT, agent_id TEXT, session_key TEXT, session_id TEXT,
            run_id TEXT, tool_name TEXT, tool_call_id TEXT
        )""")
        conn.executemany(
            "INSERT INTO audit_events VALUES (?,?,?,?,?,?,?,?,?,?,?)",
            [(x["sequence"],x["kind"],x["action"],x["status"],x["error_code"],
              x["agent_id"],x["session_key"],x["session_id"],x["run_id"],
              x["tool_name"],x["tool_call_id"]) for x in self.events],
        )
        conn.commit()
        conn.close()

    def tearDown(self):
        self.tmp.cleanup()

    def test_valid_snapshot_config_report_and_audit_pass(self):
        att.validate_openclaw_config(self.config)
        manifest = att.read_manifest(self.snapshot)
        report = att.read_json(self.report_path, att.MAX_REPORT_BYTES)
        att.validate_report(report, manifest, SESSION)
        events = att.read_audit_events(
            self.db, run_id=RUN, session_key=SESSION_KEY, session_id=SESSION,
        )
        result = att.validate_audit_events(
            events, run_id=RUN, session_key=SESSION_KEY, session_id=SESSION, head_sha=HEAD,
        )
        self.assertEqual(result["toolNames"], ["ls", "read"])
        self.assertEqual(result["toolCallCount"], 2)

    def test_non_readonly_tool_is_rejected(self):
        bad = [dict(x) for x in self.events]
        bad[1]["tool_name"] = "exec"
        with self.assertRaisesRegex(att.Refuse, "NON_READONLY_TOOL"):
            att.validate_audit_events(bad, run_id=RUN, session_key=SESSION_KEY, session_id=SESSION, head_sha=HEAD)

    def test_failed_tool_action_is_rejected(self):
        bad = [dict(x) for x in self.events]
        bad[2]["status"] = "failed"
        with self.assertRaisesRegex(att.Refuse, "NOT_SUCCESSFUL"):
            att.validate_audit_events(bad, run_id=RUN, session_key=SESSION_KEY, session_id=SESSION, head_sha=HEAD)

    def test_wrong_session_or_agent_is_rejected(self):
        bad = [dict(x) for x in self.events]
        bad[0]["agent_id"] = "main"
        with self.assertRaisesRegex(att.Refuse, "IDENTITY_OR_ERROR"):
            att.validate_audit_events(bad, run_id=RUN, session_key=SESSION_KEY, session_id=SESSION, head_sha=HEAD)

    def test_missing_successful_run_is_rejected(self):
        bad = [dict(x) for x in self.events if not (x["kind"] == "agent_run" and x["status"] == "succeeded")]
        with self.assertRaisesRegex(att.Refuse, "AGENT_RUN_NOT_SUCCESSFUL"):
            att.validate_audit_events(bad, run_id=RUN, session_key=SESSION_KEY, session_id=SESSION, head_sha=HEAD)

    def test_incomplete_review_coverage_is_rejected(self):
        report = dict(self.report)
        report["reviewedPaths"] = report["reviewedPaths"][:-1]
        with self.assertRaisesRegex(att.Refuse, "REPORT_SCOPE_OR_VERDICT"):
            att.validate_report(report, self.manifest, SESSION)

    def test_revise_report_cannot_issue_pass_receipt(self):
        report = dict(self.report)
        report["verdict"] = "REVISE"
        with self.assertRaisesRegex(att.Refuse, "REPORT_SCOPE_OR_VERDICT"):
            att.validate_report(report, self.manifest, SESSION)

    def test_receipt_signature_roundtrip_and_tamper_rejection(self):
        claims = att.build_claims(self.manifest, SESSION, 1796987000000)
        key = Ed25519PrivateKey.generate()
        pin = att.public_spki_sha256(key.public_key())
        envelope, digest = att.sign_envelope(claims, key, pin)
        self.assertEqual(att.verify_envelope(envelope, key.public_key(), pin), digest)
        altered = json.loads(json.dumps(envelope))
        altered["claims"]["reviewedSignerSourceSha"] = "0" * 40
        with self.assertRaisesRegex(att.Refuse, "SIGNATURE_INVALID"):
            att.verify_envelope(altered, key.public_key(), pin)

    def test_stale_head_session_is_rejected(self):
        with self.assertRaisesRegex(att.Refuse, "SESSION_KEY_MISMATCH"):
            att.validate_audit_events(
                self.events, run_id=RUN, session_key=SESSION_KEY,
                session_id=SESSION, head_sha="1" * 40,
            )

    def test_unrelated_synthetic_key_cannot_verify_receipt(self):
        claims = att.build_claims(self.manifest, SESSION, 1796987000000)
        reviewer = Ed25519PrivateKey.generate()
        unrelated = Ed25519PrivateKey.generate()
        reviewer_pin = att.public_spki_sha256(reviewer.public_key())
        unrelated_pin = att.public_spki_sha256(unrelated.public_key())
        envelope, _ = att.sign_envelope(claims, reviewer, reviewer_pin)
        self.assertNotEqual(reviewer_pin, unrelated_pin)
        with self.assertRaisesRegex(att.Refuse, "IDENTITY_OR_PIN_INVALID"):
            att.verify_envelope(envelope, unrelated.public_key(), unrelated_pin)
        with self.assertRaisesRegex(att.Refuse, "SIGNATURE_INVALID"):
            att.verify_envelope(envelope, unrelated.public_key(), reviewer_pin)

    def test_config_with_write_tool_is_rejected(self):
        config = json.loads(self.config.read_text())
        config["agents"]["entries"][att.REVIEWER_AGENT]["tools"]["allow"] = ["ls", "read", "write"]
        self.config.write_text(json.dumps(config))
        with self.assertRaisesRegex(att.Refuse, "ALLOWLIST_MISMATCH"):
            att.validate_openclaw_config(self.config)


if __name__ == "__main__":
    unittest.main(verbosity=2)
