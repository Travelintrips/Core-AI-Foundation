import {test, after} from "node:test";
import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {mkdtempSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {compareMergeTree} from "./issue1947_phase0_cutover_merge_tree.mjs";

const dir = mkdtempSync(join(tmpdir(), "issue1947-tree-"));
after(() => rmSync(dir, {recursive:true, force:true}));
function git(args, input = "") {
  return execFileSync("git", ["-c", "user.name=QA", "-c", "user.email=qa@example.invalid",
    "-c", "commit.gpgsign=false", ...args], {cwd:dir, input, encoding:"utf8"}).trim();
}
git(["init", "-q", "--object-format=sha1"]);
const empty = git(["mktree"]);
const blob = git(["hash-object", "-w", "--stdin"], "fixture");
const tree = git(["mktree"], "100644 blob " + blob + "\tqa.txt\n");
const make = (name, id, ...parents) => git(["commit-tree", id,
  ...parents.flatMap(p => ["-p", p]), "-m", name]);
const base = make("base", empty);
const head = make("reviewed", tree, base);
const other = make("other", tree, base);
const merge = make("merge", tree, base, head);
const changed = make("changed", empty, base, head);

test("identical tree with ordered parents confers no authority", () => {
  const result = compareMergeTree(dir, merge, base, head);
  assert.equal(result.tree, tree);
  assert.equal(result.identicalTree, true);
  assert.ok(Object.isFrozen(result));
  for (const k of ["reviewVerified","ownerConsentAuthorized","releaseAuthorized",
    "databaseAuthorized","workerAuthorized","prodAuthorized"]) assert.equal(result[k], false);
});
for (const [name, pins, code] of [
  ["swapped parents", [merge,head,base], "PARENTS"],
  ["other commit with identical tree", [merge,base,other], "PARENTS"],
  ["changed merge result", [changed,base,head], "TREE_MISMATCH"],
  ["single parent", [head,base,other], "PARENTS"],
  ["third parent", [make("octopus",tree,base,head,other),base,head], "PARENTS"],
  ["missing merge", ["a".repeat(40),base,head], "OBJECT_UNAVAILABLE"],
  ["short ref", [merge.slice(0,8),base,head], "PINS"],
  ["symbolic ref", ["HEAD",base,head], "PINS"],
  ["duplicate pins", [merge,head,head], "PINS"],
  ["wrong type", [merge,base,null], "PINS"]
]) test(name, () => assert.throws(() => compareMergeTree(dir,...pins),
  {message:"ISSUE1947_MERGE_TREE_DENIED:"+code}));
test("a replacement ref cannot turn a different tree into a match", () => {
  git(["replace", changed, merge]);
  assert.throws(() => compareMergeTree(dir,changed,base,head), /TREE_MISMATCH/);
});
