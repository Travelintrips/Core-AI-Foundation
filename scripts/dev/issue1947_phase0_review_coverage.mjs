// Issue #1947, offline comparison of committed files only. No runtime import,
// credential, remote fetch, review decision, or authority to apply a change.
// Usage after a full fetch: node scripts/dev/issue1947_phase0_review_coverage.mjs <develop-sha>
// Supply the expected full develop SHA from an independent source, e.g. the PR event.
import {execFileSync} from "node:child_process";
import {createHash} from "node:crypto";
import {resolve} from "node:path";
import {fileURLToPath} from "node:url";
import {compareMergeTree} from "./issue1947_phase0_cutover_merge_tree.mjs";

// Each digest binds the complete sorted path list from that PR's source
// packet and changed-files listing. Authorship and approval are separate.
// #1972 and #1975 are the initial snapshots. Later PRs replace only the
// files they touched. New paths in those PRs are included in the comparison.
export const SOURCE_PACKETS = Object.freeze([
  Object.freeze({pr: 1972, count: 70,
    base: "4531ed63b8daa865ad84cdd2c5b10c4226ae9117",
    head: "1e980b63bcd4e655b8db9dcaba55c179164a83f8",
    merge: "aa16cd5eebe461384128b2c8521ca48960e195a5",
    pathsDigest: "d44393423965ac86cd6ceff4a8c7433a3b1b162ee7d5a6015ce23449c761d123"}),
  Object.freeze({pr: 1975, count: 6,
    base: "aa16cd5eebe461384128b2c8521ca48960e195a5",
    head: "c6475488f6efc00b13cad5db36054b9ef6f335c5",
    merge: "ae8866bb57029c7990b0bba74ce490fc914ebbda",
    pathsDigest: "032f90309d914ef669588a09e3f584ee99cec19bf1be1e73ce16d01a486209a2"}),
  Object.freeze({pr: 2005, count: 3,
    base: "3a85bf1e8c3db8fa1b117afa23ede8e5d2d986ed",
    head: "32afed6be742de203cdfd3abf4463ea53df038bd",
    merge: "c0e91c90c54dd662039347a81f41af3c25aea3f9",
    pathsDigest: "5b0d5e3b16319dd5df1ffecad896acf748388ba7c31a8474a141cc55a343d664"}),
  Object.freeze({pr: 2006, count: 4,
    base: "6f75326e51de2c9e83730a4b619ae55e6f4edd7d",
    head: "6b5ec114fc1432b56b14b5f63a5d2934e581aa6c",
    merge: "652eae2f4d8b3ab079682c693c6ccd298b97b63a",
    pathsDigest: "0ab318e09dde3a92998280e2f8904ab829ff002202931aab073352e56fca8730"}),
  Object.freeze({pr: 2008, count: 3,
    base: "664bfbdc72456a6db59a8d7a91b2b76c6c04d978",
    head: "277642eba890b5df12857e4fd55d4635c4dac77e",
    merge: "8a3fb27a54eeebfa512d3f000c1562be92b425c7",
    pathsDigest: "b1cd845d2564946a2ef280de428901dfbedddeb27d61ef484095a2c741d30ddb"}),
]);

const oid = /^[a-f0-9]{40}$/;
const ref = "refs/remotes/origin/develop";
const digest = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
function deny(code) {
  throw Error("ISSUE1947_COVERAGE_DENIED:" + code);
}
function read(cwd, ...args) {
  try {
    return execFileSync("git", ["--no-replace-objects", "--literal-pathspecs", ...args], {
      cwd, encoding: "utf8", timeout: 15000, maxBuffer: 4 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
      env: {...process.env, GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "", GIT_OPTIONAL_LOCKS: "0"}
    });
  } catch {
    deny("LOCAL_HISTORY_UNAVAILABLE");
  }
}
function splitRecords(raw) {
  if (raw === "") return [];
  if (!raw.endsWith("\0")) deny("INCOMPLETE_OUTPUT");
  return raw.slice(0, -1).split("\0");
}
function snapshot(cwd, sha, paths) {
  const entries = new Map();
  const output = read(cwd, "ls-tree", "-z", "--full-tree", sha, "--", ...paths);
  for (const line of splitRecords(output)) {
    const tab = line.indexOf("\t");
    const name = line.slice(tab + 1);
    const [mode, type, id] = line.slice(0, tab).split(" ");
    if (tab < 0 || !oid.test(id) || entries.has(name)) deny("INVALID_TREE");
    entries.set(name, {mode, type, id});
  }
  return entries;
}

// The parameterized comparator also works on disposable Git fixtures. The
// CLI never accepts caller-specified PRs or paths. Neither verifies reviews.
export function compareReviewFiles(cwd, expected, packets = SOURCE_PACKETS) {
  if (typeof expected !== "string" || !oid.test(expected)) deny("DEVELOP_PIN");
  if (!Array.isArray(packets) || packets.length < 2 || packets.length > 32)
    deny("PACKET_COUNT");
  const checkRef = () => {
    if (read(cwd, "rev-parse", "--verify", ref).trim() !== expected) deny("DEVELOP_MOVED");
  };
  checkRef();
  if (read(cwd, "cat-file", "-t", expected).trim() !== "commit") deny("DEVELOP_TYPE");
  const lineage = read(cwd, "rev-list", "--first-parent", "--max-count=65536", expected)
    .trim().split("\n");
  let position = lineage.length;
  const seen = new Set(), primary = new Map(), latest = new Map();
  for (const [index, packet] of packets.entries()) {
    const {pr, base, head, merge, count, pathsDigest} = packet;
    if (!Number.isSafeInteger(pr) || pr <= 0 || seen.has(pr)) deny("PR_ID");
    seen.add(pr);
    const at = lineage.indexOf(merge);
    if (at < 0 || at >= position) deny("FIRST_PARENT_ORDER");
    position = at;
    compareMergeTree(cwd, merge, base, head);
    const paths = splitRecords(read(cwd, "diff-tree", "--no-commit-id", "--name-only",
      "-r", "-z", "--no-renames", "--no-ext-diff", "--no-textconv", base, head)).sort();
    if (!paths.length || paths.length > 100 || paths.length !== count ||
        new Set(paths).size !== count || digest(paths) !== pathsDigest) deny("PACKET_PATHS");
    const files = snapshot(cwd, head, paths);
    for (const path of paths) {
      const file = files.get(path);
      if (file?.type !== "blob" || !["100644", "100755"].includes(file.mode))
        deny("SOURCE_NOT_REGULAR_FILE");
      const entry = {pr, ...file};
      if (index < 2) primary.set(path, entry);
      latest.set(path, entry);
    }
  }
  const paths = [...latest.keys()].sort();
  const actual = snapshot(cwd, expected, paths);
  const differences = [], updates = [], rows = [];
  for (const path of paths) {
    const original = primary.get(path), source = latest.get(path), file = actual.get(path);
    if (original && original.pr !== source.pr)
      updates.push({path, from: original.pr, to: source.pr});
    if (!file || file.type !== "blob" || file.mode !== source.mode || file.id !== source.id)
      differences.push({path, pr: source.pr, expected: source, actual: file ?? null});
    rows.push([path, source.pr, source.mode, source.id, file?.type, file?.mode, file?.id]);
  }
  checkRef();
  return Object.freeze({
    scope: "PHASE0_COMMITTED_FILE_COMPARISON_ONLY", develop: expected,
    sourcePRs: [...seen], initialFiles: primary.size, updates,
    filesCompared: paths.length, matches: paths.length - differences.length,
    differences, inventorySha256: digest(rows),
    reviewVerified: false, ownerConsentAuthorized: false, releaseAuthorized: false,
    databaseAuthorized: false, workerAuthorized: false, prodAuthorized: false
  });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  try {
    if (process.argv.length !== 3) deny("ARGUMENTS");
    const report = compareReviewFiles(process.cwd(), process.argv[2]);
    console.log(JSON.stringify(report));
    if (report.differences.length) process.exitCode = 2;
  } catch (error) {
    console.error(error.message);
    process.exitCode = 2;
  }
}
