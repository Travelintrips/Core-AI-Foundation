import test, {after} from "node:test";
import assert from "node:assert/strict";
import {execFileSync, spawnSync} from "node:child_process";
import {createHash} from "node:crypto";
import {mkdtempSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {fileURLToPath} from "node:url";
import {compareReviewFiles, SOURCE_PACKETS} from "./issue1947_phase0_review_coverage.mjs";

const cwd = mkdtempSync(join(tmpdir(), "phase0-review-files-"));
after(() => rmSync(cwd, {recursive: true, force: true}));
const git = (args, input = "") => execFileSync("git", ["-c", "user.name=QA",
  "-c", "user.email=qa@example.invalid", "-c", "commit.gpgsign=false", ...args],
  {cwd, input, encoding: "utf8"}).trim();
git(["init", "-q", "--object-format=sha1"]);
const ref = "refs/remotes/origin/develop";
const pin = sha => git(["update-ref", ref, sha]);
const blob = value => git(["hash-object", "-w", "--stdin"], value);
const change = (path, value, mode = "100644") => git(["update-index", "--add",
  "--cacheinfo", mode, blob(value), path]);
const commit = (title, ...parents) => git(["commit-tree", git(["write-tree"]),
  ...parents.flatMap(p => ["-p", p]), "-m", title]);
const packet = (pr, base, paths) => {
  const head = commit("candidate " + pr, base);
  return {pr, base, head, merge: commit("merge " + pr, base, head),
    count: paths.length, pathsDigest: createHash("sha256")
      .update(JSON.stringify(paths.sort())).digest("hex")};
};
const base = commit("base");
const rt = "api/standalone.ts", verifier = "dev/check.mjs", qa = "qa/test.mjs";
change(rt, "runtime");
change(verifier, "original");
const a = packet(1, base, [rt, verifier]);
change(qa, "test");
const b = packet(2, a.merge, [qa]);
change("other.txt", "unrelated");
const middle = commit("unrelated", b.merge);
change(verifier, "updated");
change("extra path.txt", "new test");
const c = packet(3, middle, ["extra path.txt", verifier]);
const history = [a, b, c];
const tip = commit("develop", c.merge);
function compare(sha = tip, packets = history) {
  pin(sha);
  return compareReviewFiles(cwd, sha, packets);
}
function modify(fn) {
  git(["read-tree", tip]);
  fn();
  return commit("later", tip);
}
function noAuthority(result) {
  for (const k of ["reviewVerified", "ownerConsentAuthorized", "releaseAuthorized",
    "databaseAuthorized", "workerAuthorized", "prodAuthorized"]) assert.equal(result[k], false);
}

test("CLI has fixed, immutable source packets and no packet input option", () => {
  assert.deepEqual(SOURCE_PACKETS.map(p => [p.pr, p.count]),
    [[1972, 70], [1975, 6], [2005, 3], [2006, 4], [2008, 3]]);
  assert.ok(Object.isFrozen(SOURCE_PACKETS) && SOURCE_PACKETS.every(Object.isFrozen));
  const script = fileURLToPath(new URL("./issue1947_phase0_review_coverage.mjs", import.meta.url));
  const result = spawnSync(process.execPath, [script, tip, "1"], {cwd, encoding: "utf8"});
  assert.equal(result.status, 2);
  assert.match(result.stderr, /ARGUMENTS/);
});
test("latest packet replaces only its changed paths, with unrelated history allowed", () => {
  const report = compare();
  assert.equal(report.initialFiles, 3);
  assert.deepEqual(report.updates, [{path: verifier, from: 1, to: 3}]);
  assert.equal(report.filesCompared, 4);
  assert.equal(report.matches, 4);
  assert.deepEqual(report.differences, []);
  assert.match(report.inventorySha256, /^[a-f0-9]{64}$/);
  assert.equal(report.inventorySha256, compare().inventorySha256);
  noAuthority(report);
});
test("compares develop even when HEAD is detached on a different candidate", () => {
  const candidate = modify(() => change(verifier, "candidate version"));
  git(["update-ref", "--no-deref", "HEAD", candidate]);
  assert.equal(git(["rev-parse", "HEAD"]), candidate);
  const result = compare(tip);
  assert.equal(result.develop, tip);
  assert.equal(result.matches, 4);
  assert.equal(compare(candidate).differences[0].path, verifier);
});
test("a later change outside these paths is not an assertion about the whole tree", () => {
  const sha = modify(() => change("untracked-scope.ts", "not in packet"));
  const report = compare(sha);
  assert.equal(report.develop, sha);
  assert.equal(report.matches, 4);
  assert.equal(report.inventorySha256, compare().inventorySha256);
  noAuthority(report);
});
for (const [name, path, fn] of [
  ["changed content", rt, () => change(rt, "edited")],
  ["old version restored", verifier, () => change(verifier, "original")],
  ["permission only", rt, () => change(rt, "runtime", "100755")],
  ["symlink", rt, () => change(rt, "runtime", "120000")],
  ["removed", qa, () => git(["update-index", "--force-remove", qa])],
  ["newer packet only", "extra path.txt", () => change("extra path.txt", "different")],
  ["directory replacing a file", rt, () => {
    git(["update-index", "--force-remove", rt]);
    change(rt + "/child", "runtime");
  }]
]) test("reports the exact drift for " + name, () => {
  const report = compare(modify(fn));
  assert.equal(report.matches, 3);
  assert.deepEqual(report.differences.map(x => x.path), [path]);
  assert.notEqual(report.inventorySha256, compare().inventorySha256);
  noAuthority(report);
});
test("missing history or a different develop pin is never a match", () => {
  pin(tip);
  assert.throws(() => compareReviewFiles(cwd, tip.slice(0, 8), history), /DEVELOP_PIN/);
  assert.throws(() => compareReviewFiles(cwd, c.merge, history), /DEVELOP_MOVED/);
  git(["update-ref", "-d", ref]);
  assert.throws(() => compareReviewFiles(cwd, tip, history), /LOCAL_HISTORY_UNAVAILABLE/);
});
test("a merge reachable only through a side branch is not a develop merge", () => {
  git(["read-tree", tip]);
  assert.throws(() => compare(commit("side branch", b.merge, c.merge)), /FIRST_PARENT_ORDER/);
});
for (const [name, packets, reason] of [
  ["missing packets", [], /PACKET_COUNT/],
  ["wrong order", [b, a, c], /FIRST_PARENT_ORDER/],
  ["duplicate PR", [a, b, {...c, pr: b.pr}], /PR_ID/],
  ["same merge under different number", [a, b, {...b, pr: 4}], /FIRST_PARENT_ORDER/],
  ["different head", [a, {...b, head: a.head}, c], /PARENTS/],
  ["incorrect path count", [a, b, {...c, count: 1}], /PACKET_PATHS/],
  ["incorrect path digest", [a, b, {...c, pathsDigest: a.pathsDigest}], /PACKET_PATHS/]
]) test("rejects " + name, () => assert.throws(() => compare(tip, packets), reason));

test("a replacement ref cannot conceal file changes", () => {
  const edited = modify(() => change(rt, "modified runtime"));
  git(["replace", edited, tip]);
  try {
    assert.equal(compare(edited).differences[0].path, rt);
  } finally {
    git(["replace", "-d", edited]);
  }
});
