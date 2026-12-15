"""Read only pinned Git objects and a local DEV bundle, without granting authority.

Supply the deployed baseline, merge and both parents independently. Hashing a
bundle identifies its bytes, not its builder or provenance. No receipt is read.
"""
import hashlib
import os
import re
import stat
import subprocess
from dataclasses import dataclass
from pathlib import Path


@dataclass(frozen=True)
class SourceInventory:
    tree_sha: str
    inventory_sha256: str
    changed_file_count: int


@dataclass(frozen=True)
class ReleaseSnapshot:
    baseline_sha: str
    source_sha: str
    merge_base_parent: str
    pr_head_sha: str
    tree_sha: str
    bundle_sha256: str
    inventory_sha256: str


class SnapshotDenied(ValueError):
    pass


def _git(cwd, *args):
    # No inherited Git directory, alternate object store, overrides or credentials.
    env = dict(PATH=os.environ.get("PATH", os.defpath),
               LC_ALL="C", GIT_CONFIG_NOSYSTEM="1", GIT_CONFIG_GLOBAL=os.devnull,
               GIT_GRAFT_FILE=os.devnull, GIT_NO_LAZY_FETCH="1",
               GIT_ALLOW_PROTOCOL="", GIT_OPTIONAL_LOCKS="0")
    try:
        return subprocess.check_output(
            ["git", "--no-replace-objects", "-c", "core.commitGraph=false", *args],
            cwd=cwd, env=env, stdin=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            timeout=20)
    except (OSError, ValueError, TypeError, subprocess.SubprocessError):
        raise SnapshotDenied("Local Git evidence unavailable") from None


def _commit(cwd, sha):
    raw = _git(cwd, "cat-file", "commit", sha)
    # cat-file commit can peel an annotated tag. Require the pinned object itself.
    if hashlib.sha1(b"commit %d\0" % len(raw) + raw).hexdigest() != sha:
        raise SnapshotDenied("Commit object mismatch")
    headers = raw.partition(b"\n\n")[0].split(b"\n")
    if not re.fullmatch(rb"tree [0-9a-f]{40}", headers[0]):
        raise SnapshotDenied("Missing commit tree")
    return headers[0][5:].decode("ascii"), [h[7:] for h in headers if h.startswith(b"parent ")]


def _inventory(raw):
    # Preserve raw path bytes, including tabs and newlines. A rename is D + A.
    parts = raw.split(b"\0")
    if parts.pop() or not parts or len(parts) % 2:
        raise SnapshotDenied("Empty or incomplete inventory")
    rows = {}
    for header, path in zip(parts[::2], parts[1::2]):
        if (not path or path in rows or not re.fullmatch(
                rb":[0-7]{6} [0-7]{6} [0-9a-f]{40} [0-9a-f]{40} [ADMT]", header)):
            raise SnapshotDenied("Invalid inventory record")
        rows[path] = header
    digest = hashlib.sha256(b"CST_DEV_ISSUE1947_RELEASE_INVENTORY_V1\0")
    for path in sorted(rows):
        digest.update(rows[path] + b"\0" + path + b"\0")
    return digest.hexdigest(), len(rows)


def read_source_inventory(*, cwd, baseline_sha, source_sha, merge_base_parent, pr_head_sha):
    """Compare the complete baseline-to-merge diff, independent of local HEAD."""
    pins = (baseline_sha, source_sha, merge_base_parent, pr_head_sha)
    if (any(type(s) is not str or not re.fullmatch("[0-9a-f]{40}", s) or not s.strip("0")
            for s in pins) or len(set(pins[1:])) != 3 or baseline_sha in (source_sha, pr_head_sha)):
        raise SnapshotDenied("Exact commit pins required")
    if (_git(cwd, "rev-parse", "--is-inside-work-tree", "--is-shallow-repository")
            != b"true\nfalse\n" or re.search(
                rb"^(extensions\.partialclone|remote\..+\.promisor)$",
                _git(cwd, "config", "--local", "--name-only", "--list"), re.M | re.I)):
        raise SnapshotDenied("Full local checkout required")
    tree, parents = _commit(cwd, source_sha)
    if parents != [merge_base_parent.encode(), pr_head_sha.encode()]:
        raise SnapshotDenied("Merge parents mismatch")
    if _commit(cwd, pr_head_sha)[0] != tree:
        raise SnapshotDenied("PR head and merge trees differ")
    for sha in {baseline_sha, merge_base_parent}:
        _commit(cwd, sha)
    _git(cwd, "merge-base", "--is-ancestor", baseline_sha, merge_base_parent)
    raw = _git(cwd, "diff-tree", "--raw", "-r", "-z", "--no-abbrev", "--no-commit-id",
               "--no-renames", "--no-relative", "--no-ext-diff", "--no-textconv",
               "--ignore-submodules=none", baseline_sha, source_sha, "--")
    digest, count = _inventory(raw)
    return SourceInventory(tree, digest, count)


def _bundle_digest(cwd, bundle_path):
    try:
        path = Path(cwd) / bundle_path
        before = path.lstat()
        if not stat.S_ISREG(before.st_mode) or not before.st_size:
            raise SnapshotDenied("Nonempty regular bundle required")
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        with os.fdopen(fd, "rb") as bundle:
            if not os.path.samestat(before, os.fstat(fd)):
                raise SnapshotDenied("Bundle changed")
            digest = hashlib.file_digest(bundle, "sha256")
            after = os.fstat(fd)
            if (after.st_size != before.st_size or after.st_ctime_ns != before.st_ctime_ns
                    or not os.path.samestat(after, path.lstat())):
                raise SnapshotDenied("Bundle changed")
            return digest.hexdigest()
    except SnapshotDenied:
        raise
    except (OSError, TypeError, ValueError):
        raise SnapshotDenied("Local bundle unavailable") from None


def read_release_snapshot(*, cwd, baseline_sha, source_sha, merge_base_parent, pr_head_sha,
                          bundle_path):
    """Return hashes only. Relative bundle paths are relative to cwd."""
    source = read_source_inventory(cwd=cwd, baseline_sha=baseline_sha, source_sha=source_sha,
                                   merge_base_parent=merge_base_parent, pr_head_sha=pr_head_sha)
    return ReleaseSnapshot(baseline_sha, source_sha, merge_base_parent, pr_head_sha,
                           source.tree_sha, _bundle_digest(cwd, bundle_path), source.inventory_sha256)
