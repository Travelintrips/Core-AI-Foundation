"""Disposable local Git fixtures. No remotes, deployment or signing."""
import hashlib
import os
import subprocess
import tempfile
import unittest
from dataclasses import FrozenInstanceError
from pathlib import Path

from issue1947_release_snapshot import (
    ReleaseSnapshot, SnapshotDenied, read_release_snapshot, read_source_inventory,
)


class SnapshotFixture:
    def git(self, *args):
        env = dict(PATH=os.environ.get("PATH", os.defpath), GIT_CONFIG_NOSYSTEM="1",
                   GIT_CONFIG_GLOBAL=os.devnull, GIT_ALLOW_PROTOCOL="")
        return subprocess.check_output(
            ["git", "-c", "user.name=Fixture", "-c", "user.email=qa@example.invalid", *args],
            cwd=self.root, env=env, timeout=10).decode().strip()

    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.git("init", "-q", "--object-format=sha1", "--template=", "-b", "develop")
        for name in ("mode", "old", "content"):
            (self.root / name).write_bytes(b"before")
        self.git("add", "-A")
        self.git("commit", "-qm", "baseline")
        self.base = self.git("rev-parse", "HEAD")
        (self.root / "old").rename(self.root / "new\nname")
        (self.root / "content").write_bytes(b"after")
        (self.root / "mode").chmod(0o755)
        self.pins = self.merge()
        self.bundle = self.root / "bundle"

    def merge(self, parent=None):
        parent = parent or self.base
        self.git("add", "-A")
        self.tree = self.git("write-tree")
        head = self.git("commit-tree", self.tree, "-p", parent, "-m", "PR")
        merge = self.git("commit-tree", self.tree, "-p", parent, "-p", head, "-m", "merge")
        return dict(cwd=self.root, baseline_sha=self.base, source_sha=merge,
                    merge_base_parent=parent, pr_head_sha=head)


class SnapshotTests(SnapshotFixture, unittest.TestCase):
    def denied(self, **changes):
        with self.assertRaises(SnapshotDenied):
            read_source_inventory(**(self.pins | changes))

    def test_full_raw_inventory_binds_content_mode_and_both_sides_of_move(self):
        old = self.git("rev-parse", self.base + ":content")
        new = self.git("rev-parse", self.tree + ":content")
        zero = "0" * 40
        expected = (f"CST_DEV_ISSUE1947_RELEASE_INVENTORY_V1\0"
                    f":100644 100644 {old} {new} M\0content\0"
                    f":100644 100755 {old} {old} M\0mode\0"
                    f":000000 100644 {zero} {old} A\0new\nname\0"
                    f":100644 000000 {old} {zero} D\0old\0").encode()
        self.assertEqual(self.git("rev-parse", "HEAD"), self.base)
        result = read_source_inventory(**self.pins)
        self.assertEqual(result.tree_sha, self.tree)
        self.assertEqual(result.changed_file_count, 4)
        self.assertEqual(result.inventory_sha256, hashlib.sha256(expected).hexdigest())
        with self.assertRaises(FrozenInstanceError):
            result.changed_file_count = 1

    def test_late_change_past_300_and_files_before_first_parent(self):
        for i in range(311):
            (self.root / f"z{i:03}").write_bytes(b"x")
        first = read_source_inventory(**self.merge(self.pins["source_sha"]))
        self.assertEqual(first.changed_file_count, 315)
        (self.root / "z310").write_bytes(b"y")
        second = read_source_inventory(**self.merge(self.pins["source_sha"]))
        self.assertEqual(second.changed_file_count, 315)
        self.assertNotEqual(first.inventory_sha256, second.inventory_sha256)

    def test_pins_and_parent_order(self):
        for value in (None, "HEAD", self.base[:8], self.base.upper(), "0" * 40, "a" * 40):
            self.denied(baseline_sha=value)
        self.denied(merge_base_parent=self.pins["pr_head_sha"], pr_head_sha=self.base)
        self.denied(source_sha=self.base)
        self.denied(source_sha=self.pins["pr_head_sha"])
        self.denied(source_sha=self.tree)
        self.git("tag", "-a", "alias", "-m", "alias", self.pins["source_sha"])
        self.denied(source_sha=self.git("rev-parse", "alias"))

    def test_unrelated_baseline_and_empty_diff(self):
        other = self.git("commit-tree", self.git("rev-parse", "HEAD^{tree}"), "-m", "other")
        self.denied(baseline_sha=other)
        self.pins = self.merge(self.pins["source_sha"])
        self.denied(baseline_sha=self.pins["merge_base_parent"])

    def test_wrong_tree_cannot_be_hidden_by_replace(self):
        bad = self.git("commit-tree", self.git("rev-parse", "HEAD^{tree}"), "-p", self.base,
                       "-p", self.pins["pr_head_sha"], "-m", "different tree")
        self.git("replace", bad, self.pins["source_sha"])
        with self.assertRaisesRegex(SnapshotDenied, "trees differ"):
            read_source_inventory(**(self.pins | dict(source_sha=bad)))

    def test_shallow_and_partial_checkout(self):
        shallow = self.root / ".git" / "shallow"
        shallow.write_text(self.base + "\n")
        self.denied()
        shallow.unlink()
        self.git("config", "remote.origin.promisor", "true")
        self.denied()

    def test_nonempty_bundle_is_hashed_independently(self):
        inventory = read_source_inventory(**self.pins)
        self.bundle.write_bytes(b"a\0b")
        first = read_release_snapshot(**self.pins, bundle_path="bundle")
        self.assertEqual(first, ReleaseSnapshot(
            self.base, self.pins["source_sha"], self.base, self.pins["pr_head_sha"],
            self.tree, hashlib.sha256(b"a\0b").hexdigest(), inventory.inventory_sha256))
        self.bundle.write_bytes(b"changed")
        second = read_release_snapshot(**self.pins, bundle_path=self.bundle)
        self.assertNotEqual(first.bundle_sha256, second.bundle_sha256)
        self.assertEqual(first.inventory_sha256, second.inventory_sha256)
        with self.assertRaises(FrozenInstanceError):
            first.bundle_sha256 = second.bundle_sha256

    def test_missing_empty_nonregular_and_symlink_bundle(self):
        self.bundle.touch()
        (self.root / "link").symlink_to("content")
        os.mkfifo(self.root / "fifo")
        for name in ("missing", self.bundle, self.root, "link", "fifo"):
            with self.subTest(path=name), self.assertRaises(SnapshotDenied):
                read_release_snapshot(**self.pins, bundle_path=name)
