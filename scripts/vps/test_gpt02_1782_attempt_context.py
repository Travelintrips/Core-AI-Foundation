#!/usr/bin/env python3
"""Offline adversarial context tests; disposable public fixtures only."""
from __future__ import annotations

import copy
import hashlib
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import gpt02_1782_attempt_context as context

GID = "11111111-1111-4111-8111-111111111111"
OTHER = "22222222-2222-4222-8222-222222222222"
CLAIM = "33333333-3333-4333-8333-333333333333"
CREDENTIAL = "44444444-4444-4444-8444-444444444444"
CLOSED = b"server {\n" + context.GATE + b"\n}\n"


def document(gid=GID):
    return {
        "schema": context.CONTEXT_SCHEMA, "scope": context.SCOPE,
        "project": context.PROJECT, "jobId": context.JOB_ID, "issue": context.ISSUE,
        "generationId": gid, "canonicalIntentId": gid, "canonicalClaimId": CLAIM,
        "canonicalNonce": "A" * 43, "workerAttestationSha256": "a" * 64,
        "credentialId": CREDENTIAL, "credentialBinding": "b" * 64,
        "createdAtMs": 2000, "workerNotBeforeMs": 1000, "workerExpiresAtMs": 100000,
        "snapshotSha256": context.CLOSED_SHA256, "snapshotBytes": context.CLOSED_BYTES,
        "sourceHashes": {name: "c" * 64 for name in context.SOURCE_HASH_KEYS},
        "predecessorHashes": {name: "d" * 64 for name in context.PREDECESSOR_HASH_KEYS},
    }


class SchemaTests(unittest.TestCase):
    def test_production_baseline_is_exact_reviewed_b005(self):
        self.assertEqual(context.CLOSED_SHA256,
                         "65279449b8db413e3ff2f23c33290a87d4d47077235cdf1375cf119ed98e3e1c")
        self.assertEqual(context.CLOSED_BYTES, 50813)

    def test_context_schema_rejects_unknown_authority_and_checkpoint_fields(self):
        for field in ("authorizationGranted", "ownerVerified", "revision", "nextStep", "backupPath"):
            value = document()
            value[field] = True
            with self.subTest(field=field), self.assertRaises(context.ContextError):
                context.validate_context(value)

    def test_scope_and_native_bindings_are_exact(self):
        for field, value in (("project", "other"), ("jobId", "GPT02-1783"),
                             ("issue", "other"), ("canonicalIntentId", OTHER),
                             ("generationId", "../escape"), ("credentialBinding", "not-a-hash"),
                             ("canonicalNonce", "A" * 42 + "B")):
            item = document()
            item[field] = value
            with self.subTest(field=field), self.assertRaises(context.ContextError):
                context.validate_context(item)

    def test_timestamps_are_integers_not_bools_or_float_and_window_is_bounded(self):
        for field, value in (("createdAtMs", True), ("createdAtMs", 2000.0),
                             ("createdAtMs", -1), ("createdAtMs", 100000),
                             ("workerExpiresAtMs", 3_601_001)):
            item = document()
            item[field] = value
            with self.subTest(field=field, value=value), self.assertRaises(context.ContextError):
                context.validate_context(item)

    def test_json_rejects_duplicate_nan_float_and_invalid_unicode(self):
        for data in (b'{"x":1,"x":2}', b'{"x":NaN}', b'{"x":Infinity}',
                     b'{"x":1.1}', b'["not","object"]', b'{"x":"\xff"}'):
            with self.subTest(data=data), self.assertRaises(context.ContextError):
                context.json_object(data)

    def test_pointer_rejects_traversal_unknown_scope_and_extra_key(self):
        pointer = context.pointer_document(GID, "a" * 64)
        for update in ({"generationId": "../other"}, {"contextSha256": "A" * 64},
                       {"scope": "PROD"}, {"authority": True}):
            value = {**pointer, **update}
            with self.subTest(update=update), self.assertRaises(context.ContextError):
                context.validate_pointer(value)

    def test_source_hash_map_is_exact_without_self_pin_in_code(self):
        item = document()
        item["sourceHashes"]["unknown"] = "a" * 64
        with self.assertRaises(context.ContextError):
            context.validate_context(item)
        self.assertFalse(hasattr(context, "CONTEXT_SOURCE_SHA256"))
        self.assertFalse(hasattr(context, "PRIMARY_SHA256"))


@unittest.skipUnless(os.geteuid() == 0 and os.getegid() == 0,
                     "real root-owned fixture metadata requires root; never touches live files")
class FilesystemTests(unittest.TestCase):
    def setUp(self):
        # Root-only fixture must have trusted ancestors even on a CI checkout
        # in /home/runner (the runner-owned parent is intentionally rejected).
        # /var/lib is root-owned; this never uses the live GPT02 registry.
        temp = tempfile.TemporaryDirectory(prefix=".test-gpt02-context-", dir="/var/lib")
        self.addCleanup(temp.cleanup)
        self.base = Path(temp.name)
        self.root = self.base / "registry"
        self.root.mkdir(mode=0o700)
        for name in ("generations", "used-intents"):
            (self.root / name).mkdir(mode=0o700)
        self.addCleanup(patch.stopall)
        patch.object(context, "ROOT", self.root).start()
        patch.object(context, "CLOSED_SHA256", hashlib.sha256(CLOSED).hexdigest()).start()
        patch.object(context, "CLOSED_BYTES", len(CLOSED)).start()
        self.doc = document()
        self.raw = context.canonical_bytes(self.doc)
        self.sha = context.digest(self.raw)
        self.generation = self.root / "generations" / GID
        self.generation.mkdir(mode=0o700)
        self.write(self.generation / "context.json", self.raw)
        self.write(self.generation / "closed-vhost.conf", CLOSED)
        self.write(self.root / "used-intents" / (GID + ".json"), context.canonical_bytes({
            "schema": context.FENCE_SCHEMA, "scope": context.SCOPE,
            "generationId": GID, "contextSha256": self.sha,
        }))
        self.pointer = context.pointer_document(GID, self.sha)
        self.write(self.root / "pending.json", context.canonical_bytes(self.pointer))
        self.write(self.root / "active.json", context.canonical_bytes(self.pointer))

    def write(self, path, data):
        path.write_bytes(data)
        path.chmod(0o600)

    def terminal(self):
        self.write(self.generation / "terminal.json", context.canonical_bytes({
            "schema": context.TERMINAL_SCHEMA, "scope": context.SCOPE,
            "generationId": GID, "contextSha256": self.sha, "state": "TERMINAL_CLOSED",
            "closedAtMs": 5000, "evidenceSha256": "e" * 64,
            "readerE2eVerified": False, "jobCheckpointChanged": False,
        }))

    def test_matching_context_is_immutable_and_read_only(self):
        before = {str(p): (p.stat().st_ino, p.read_bytes())
                  for p in self.root.rglob("*") if p.is_file()}
        result = context.resolve_active(purpose="open")
        self.assertEqual(result.coordination, "MATCH")
        self.assertEqual(result.snapshot_bytes, CLOSED)
        with self.assertRaises(TypeError):
            result.document["scope"] = "PROD"
        with self.assertRaises(TypeError):
            result.document["sourceHashes"]["primary"] = "f" * 64
        self.assertEqual(before, {str(p): (p.stat().st_ino, p.read_bytes())
                                  for p in self.root.rglob("*") if p.is_file()})

    def test_absent_registry_is_idle_without_creating_files(self):
        missing = self.base / "absent"
        with patch.object(context, "ROOT", missing):
            self.assertIsNone(context.resolve_active())
            self.assertEqual(context.inspect_registry()["state"], "IDLE_CLOSED_UNVERIFIED")
            self.assertFalse(missing.exists())

    def test_pending_orphan_before_active_remains_fenced(self):
        (self.root / "active.json").unlink()
        for purpose in ("inspect", "open", "boot"):
            with self.subTest(purpose=purpose), self.assertRaises(context.ContextError):
                context.resolve_active(purpose=purpose)
        self.assertEqual(context.resolve_bound(GID, self.sha).coordination, "UNRESOLVED")

    def test_pending_before_any_context_is_fenced_not_idle(self):
        for path in self.generation.iterdir():
            path.unlink()
        self.generation.rmdir()
        (self.root / "active.json").unlink()
        self.assertEqual(context.inspect_registry()["state"], "UNRESOLVED")
        with self.assertRaises(context.ContextError):
            context.resolve_bound(GID, self.sha)

    def test_missing_pending_does_not_admit_opening(self):
        (self.root / "pending.json").unlink()
        with self.assertRaises(context.ContextError):
            context.resolve_active(purpose="open")
        self.assertEqual(context.resolve_bound(GID, self.sha).coordination, "UNRESOLVED")

    def test_corrupt_pointer_only_allows_bound_close_resolution(self):
        for data in (b"broken", b'{"scope":"PROD"}', b'{"x":1,"x":2}'):
            self.write(self.root / "active.json", data)
            with self.subTest(data=data), self.assertRaises(context.ContextError):
                context.resolve_active(purpose="boot")
            self.assertEqual(context.resolve_bound(GID, self.sha).coordination, "UNRESOLVED")

    def test_valid_other_active_or_pending_is_always_refused_by_old_closer(self):
        for name in ("active.json", "pending.json"):
            other = context.pointer_document(OTHER, "f" * 64)
            self.write(self.root / name, context.canonical_bytes(other))
            with self.subTest(name=name), self.assertRaisesRegex(context.ContextError, "OTHER_GENERATION_ACTIVE"):
                context.resolve_bound(GID, self.sha)
            self.write(self.root / name, context.canonical_bytes(self.pointer))

    def test_retired_old_context_refuses_even_with_missing_pointers(self):
        self.terminal()
        for name in ("active.json", "pending.json"):
            (self.root / name).unlink()
        with self.assertRaisesRegex(context.ContextError, "GENERATION_ALREADY_RETIRED"):
            context.resolve_bound(GID, self.sha)
        self.assertIsNone(context.resolve_active())

    def test_terminal_cannot_claim_e2e_or_checkpoint(self):
        self.terminal()
        path = self.generation / "terminal.json"
        value = context.json_object(path.read_bytes())
        for field in ("readerE2eVerified", "jobCheckpointChanged"):
            modified = {**value, field: True}
            self.write(path, context.canonical_bytes(modified))
            with self.subTest(field=field), self.assertRaises(context.ContextError):
                context.resolve_bound(GID, self.sha)

    def test_pointer_absence_with_unfinished_generation_is_not_idle(self):
        for name in ("active.json", "pending.json"):
            (self.root / name).unlink()
        with self.assertRaisesRegex(context.ContextError, "ORPHANED_GENERATION"):
            context.resolve_active()

    def test_fallback_uses_permanent_intent_hash_never_current_context_hash(self):
        self.assertEqual(context.resolve_fenced_bound(GID).context_sha256, self.sha)
        path = self.generation / "context.json"
        altered = {**self.doc, "canonicalClaimId": OTHER}
        self.write(path, context.canonical_bytes(altered))
        with self.assertRaisesRegex(context.ContextError, "CONTEXT_DIGEST_MISMATCH"):
            context.resolve_fenced_bound(GID)

    def test_missing_permanent_intent_denies_fallback_and_open_but_bound_close_is_unresolved(self):
        (self.root / "used-intents" / (GID + ".json")).unlink()
        with self.assertRaises(context.ContextError):
            context.resolve_fenced_bound(GID)
        with self.assertRaises(context.ContextError):
            context.resolve_active(purpose="open")
        self.assertEqual(context.resolve_bound(GID, self.sha).coordination, "UNRESOLVED")

    def test_marker_distinguishes_generations_and_contexts_without_hash_cycle(self):
        one = context.resolve_bound(GID, self.sha)
        opened = context.expected_opened(one)
        marker = context.open_comment(GID, self.sha)
        self.assertEqual(opened.replace(marker, context.GATE, 1), CLOSED)
        self.assertNotEqual(marker, context.open_comment(OTHER, self.sha))
        self.assertNotEqual(marker, context.open_comment(GID, "f" * 64))
        self.assertNotIn(b"snapshotOpened", self.raw)
        self.assertEqual(context.digest(self.raw), self.sha)

    def test_snapshot_digest_and_size_drift_rejected(self):
        self.write(self.generation / "closed-vhost.conf", CLOSED + b"\n")
        with self.assertRaisesRegex(context.ContextError, "SNAPSHOT_INVALID"):
            context.resolve_bound(GID, self.sha)

    def test_hardlinked_snapshot_rejected(self):
        os.link(self.generation / "closed-vhost.conf", self.base / "hardlink")
        with self.assertRaisesRegex(context.ContextError, "UNSAFE_FILE"):
            context.resolve_bound(GID, self.sha)

    def test_symlink_context_and_directory_rejected(self):
        path = self.generation / "context.json"
        target = self.base / "context-copy"
        path.rename(target)
        path.symlink_to(target)
        with self.assertRaises(context.ContextError):
            context.resolve_bound(GID, self.sha)
        path.unlink()
        target.rename(path)
        renamed = self.base / "renamed"
        self.generation.rename(renamed)
        self.generation.symlink_to(renamed)
        with self.assertRaises(context.ContextError):
            context.resolve_bound(GID, self.sha)

    def test_fifo_is_nonblocking_and_rejected(self):
        path = self.generation / "context.json"
        path.unlink()
        os.mkfifo(path, 0o600)
        with self.assertRaisesRegex(context.ContextError, "UNSAFE_FILE"):
            context.resolve_bound(GID, self.sha)

    def test_writable_or_wrong_mode_files_and_directories_rejected(self):
        file = self.generation / "context.json"
        for mode in (0o640, 0o644, 0o666, 0o700):
            file.chmod(mode)
            with self.subTest(mode=mode), self.assertRaises(context.ContextError):
                context.resolve_bound(GID, self.sha)
        file.chmod(0o600)
        self.generation.chmod(0o755)
        with self.assertRaisesRegex(context.ContextError, "UNSAFE_DIRECTORY"):
            context.resolve_bound(GID, self.sha)
        self.generation.chmod(0o700)
        self.root.chmod(0o770)
        with self.assertRaisesRegex(context.ContextError, "UNSAFE_DIRECTORY"):
            context.resolve_bound(GID, self.sha)

    def test_overlarge_context_rejected_before_json(self):
        self.write(self.generation / "context.json", b"x" * (context.MAX_CONTEXT_BYTES + 1))
        with self.assertRaisesRegex(context.ContextError, "UNSAFE_FILE"):
            context.resolve_bound(GID, self.sha)

    def test_read_replacement_race_is_detected(self):
        path = self.generation / "context.json"
        original_read = os.read
        changed = False

        def raced_read(fd, count):
            nonlocal changed
            data = original_read(fd, count)
            if data and not changed:
                changed = True
                replacement = self.generation / "replacement"
                self.write(replacement, self.raw)
                os.replace(replacement, path)
            return data

        with patch.object(os, "read", side_effect=raced_read):
            with self.assertRaisesRegex(context.ContextError, "READ_CHANGED"):
                context.read_root_file(path)

    def test_coordination_change_while_resolving_rejected(self):
        original = context._pointer
        calls = 0

        def pointer(name):
            nonlocal calls
            calls += 1
            if calls >= 3:
                return OTHER, "f" * 64
            return original(name)

        with patch.object(context, "_pointer", side_effect=pointer):
            with self.assertRaisesRegex(context.ContextError, "COORDINATION_UNRESOLVED"):
                context.resolve_active(purpose="open")

    def test_consumed_intent_fence_without_generation_never_looks_idle(self):
        # Crash immediately after the O_EXCL used-intents write.
        for name in (self.root / "active.json", self.root / "pending.json"):
            name.unlink()
        import shutil
        shutil.rmtree(self.generation)
        self.assertEqual(list((self.root / "generations").iterdir()), [])
        with self.assertRaisesRegex(context.ContextError, "ORPHANED_GENERATION"):
            context.resolve_active(purpose="boot")
        self.assertEqual(context.inspect_registry()["state"], "UNRESOLVED")

    def test_unknown_fence_after_previous_terminal_is_not_idle(self):
        self.terminal()
        (self.root / "active.json").unlink()
        (self.root / "pending.json").unlink()
        self.write(self.root / "used-intents" / (OTHER + ".json"),
                   context.canonical_bytes({
                       "schema": context.FENCE_SCHEMA, "scope": context.SCOPE,
                       "generationId": OTHER, "contextSha256": "e"*64,
                   }))
        with self.assertRaisesRegex(context.ContextError, "ORPHANED_GENERATION"):
            context.resolve_active(purpose="inspect")

    def test_empty_root_with_missing_fence_directory_is_not_idle(self):
        self.generation.joinpath("terminal.json").write_bytes(
            context.canonical_bytes({"schema": context.TERMINAL_SCHEMA, "scope": context.SCOPE,
                "generationId": GID, "contextSha256": self.sha, "state":"TERMINAL_CLOSED",
                "closedAtMs":1, "evidenceSha256":"e"*64,
                "readerE2eVerified":False,"jobCheckpointChanged":False}))
        (self.root / "active.json").unlink()
        (self.root / "pending.json").unlink()
        import shutil
        shutil.rmtree(self.root / "used-intents")
        self.assertEqual(context.inspect_registry()["state"], "UNRESOLVED")

    def test_public_inspection_never_claims_fresh_identity_or_e2e(self):
        result = context.inspect_registry()
        self.assertEqual(result["action"], "INSPECT_ONLY")
        self.assertFalse(result["readerE2eVerified"])
        self.assertFalse(result["jobCheckpointChanged"])
        self.assertNotIn("ownerVerified", result)
        self.assertNotIn("snapshot_bytes", result)


if __name__ == "__main__":
    unittest.main()
