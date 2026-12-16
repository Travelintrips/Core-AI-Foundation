/**
 * Offline source comparison only. Pass full GitHub merge, base and PR head
 * SHAs (in that order) from an independently checked PR record.
 * No checkout, network lookup, review decision or permission to activate.
 * The compared commits need to be present locally. This does not attest
 * the working directory, the review itself, or any compiled artifact.
 */
import {execFileSync} from "node:child_process";
import {createHash} from "node:crypto";
import {resolve} from "node:path";
import {fileURLToPath} from "node:url";

const oid = /^[0-9a-f]{40}$/;
function deny(reason) {
  throw new Error("ISSUE1947_MERGE_TREE_DENIED:" + reason);
}

function readObject(cwd, type, sha) {
  let data;
  try {
    data = execFileSync("git", ["--no-replace-objects", "cat-file", type, sha], {
      cwd, timeout: 10000, maxBuffer: 4 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
      env: {...process.env, GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: ""}
    });
  } catch {
    deny("OBJECT_UNAVAILABLE");
  }
  // Git may peel an annotated tag. Require the supplied object itself.
  const id = createHash("sha1").update(type + " " + data.length + "\0").update(data).digest("hex");
  if (id !== sha) deny("OBJECT_ID");
  return data;
}

function commit(cwd, sha) {
  const raw = readObject(cwd, "commit", sha);
  const end = raw.indexOf("\n\n");
  if (end < 0) deny("COMMIT_HEADER");
  const headers = raw.subarray(0, end).toString("latin1").split("\n");
  const trees = headers.filter(line => line.startsWith("tree "));
  const tree = trees[0]?.slice(5);
  if (trees.length !== 1 || headers[0] !== trees[0] || !oid.test(tree)) deny("TREE_HEADER");
  const parents = headers.filter(line => line.startsWith("parent ")).map(line => line.slice(7));
  return {tree, parents};
}

export function compareMergeTree(cwd, merge, base, head) {
  const pins = [merge, base, head];
  if (pins.some(p => typeof p !== "string" || !oid.test(p)) || new Set(pins).size !== 3)
    deny("PINS");
  const {tree, parents} = commit(cwd, merge);
  if (parents.length !== 2 || parents[0] !== base || parents[1] !== head)
    deny("PARENTS");
  commit(cwd, base);
  if (commit(cwd, head).tree !== tree) deny("TREE_MISMATCH");
  readObject(cwd, "tree", tree);
  return Object.freeze({
    scope: "GIT_TREE_COMPARISON_ONLY", merge, base, head, tree, identicalTree: true,
    reviewVerified: false, ownerConsentAuthorized: false, releaseAuthorized: false,
    databaseAuthorized: false, workerAuthorized: false, prodAuthorized: false
  });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  try {
    if (process.argv.length !== 5) deny("ARGUMENTS");
    console.log(JSON.stringify(compareMergeTree(process.cwd(), ...process.argv.slice(2))));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 2;
  }
}
