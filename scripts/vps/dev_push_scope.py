"""Route a single verified develop push. This can only suppress a shared release."""
import os
import re
import subprocess

ISOLATED = frozenset({
    "deploy/ai-workers/tenant_pos_dev_executor.py",
    "deploy/ai-workers/test_tenant_pos_dev_executor.py",
    "deploy/ai-workers/tenant_pos_dev_storage_smoke.mjs",
    "deploy/ai-workers/systemd/ai-core-tenant-pos-dev@.service",
    "deploy/ai-workers/tenant-pos-dev.md",
})
CONTROL = frozenset({
    ".github/workflows/hostinger-dev-deploy.yml",
    "scripts/vps/dev_push_scope.py",
    "scripts/vps/test_dev_source_only_release_gate.py",
})

# The canonical SOP is a documentation-only policy artifact, not runtime
# release authority. Reuse the existing routing-only verification path.
GOVERNANCE_SOP = "CST-GLOBAL-DEVELOPMENT-SOP.md"
GOVERNANCE_BOOTSTRAP = frozenset({
    GOVERNANCE_SOP,
    "scripts/vps/dev_push_scope.py",
    "scripts/vps/test_dev_source_only_release_gate.py",
})


def classify(event, ref, before, target, git):
    if event != "push" or ref != "refs/heads/develop":
        return "shared"
    if not all(re.fullmatch("[0-9a-f]{40}", s) and s != "0" * 40
               for s in (before, target)):
        return "shared"
    if git("rev-parse", "HEAD").strip() != target:
        raise ValueError("checkout does not match push")
    # A shallow checkout includes the first parent. Multi-commit pushes
    # must use the original full live-SHA gate, never just their final diff.
    if git("rev-parse", "HEAD^1").strip() != before:
        return "shared"
    raw = git("diff", "--raw", "-z", "--no-renames", "--no-ext-diff",
              "--ignore-submodules=none", before, target, "--")
    fields = raw.split("\0")
    if fields.pop() or not fields or len(fields) % 2:
        return "shared"
    paths = set()
    modified = set()
    for header, path in zip(fields[::2], fields[1::2]):
        parts = header.split()
        if len(parts) != 5 or (parts[0], parts[1], parts[4]) not in {
            (":100644", "100644", "M"), (":000000", "100644", "A")
        }:
            return "shared"
        paths.add(path)
        if parts[4] == "M":
            modified.add(path)
    # A single verified push containing only the existing SOP or this exact
    # reviewed classifier/test bootstrap is not a request to release DEV.
    # Mixed, added, renamed, deleted, multi-commit, manual and PROD changes
    # continue to the original shared gate, never this governance route.
    if paths == modified and (paths == {GOVERNANCE_SOP} or
                              paths == GOVERNANCE_BOOTSTRAP):
        return "routing-only"
    if paths & ISOLATED and paths <= ISOLATED | {"AGENTS.md"}:
        return "tenant-executor"
    if paths <= CONTROL and "scripts/vps/dev_push_scope.py" in paths:
        return "routing-only"
    return "shared"


def read_git(*args):
    return subprocess.check_output(["git", *args], timeout=20).decode("utf-8")


if __name__ == "__main__":
    route = classify(os.environ["GITHUB_EVENT_NAME"], os.environ["GITHUB_REF"],
                     os.getenv("PUSH_BEFORE", ""), os.environ["GITHUB_SHA"], read_git)
    print("route=" + route)
