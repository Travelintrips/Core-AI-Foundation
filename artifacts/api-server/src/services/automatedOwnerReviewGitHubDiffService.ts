import { createHash } from "node:crypto";
import {isAutomatedOwnerReviewEnabled} from "./automatedOwnerReviewReceipt.js";
import {
  createGitHubApiClient,
  parseGitHubRepository,
  type GitHubApiClient,
} from "./localCodingGitHubPublisherService.js";

export interface VerifiedOwnerReviewDiff {
  repository: string;
  pullRequestNumber: number;
  baseSha: string;
  headSha: string;
  diffSha256: string;
  baseBranch: string;
  headRepository: string;
  draft: boolean;
  changedFiles: string[];
  diffFiles: Array<{ path: string; diffText: string }>;
  canonicalDiff: string;
}

const MAX_REVIEW_FILES = 100;
const MAX_DIFF_BYTES = 60_000;
// Bounded DEV multipart only; chunk count, per-chunk and synthesis limits remain independent.
export const MAX_OWNER_REVIEW_MULTIPART_DIFF_BYTES = 384_000;

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function stringValue(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function safePath(value: string): boolean {
  return Boolean(value) &&
    value.length <= 500 &&
    !value.startsWith("/") &&
    !value.includes("\\") &&
    !value.split("/").some((part) => part === "." || part === "..") &&
    !value.includes("\0");
}

export function canonicalizeOwnerReviewDiff(
  files: Array<{ path: string; diffText: string }>,
): string {
  return canonicalOwnerReviewDiffWithRanges(files).canonical;
}

export function canonicalOwnerReviewDiffWithRanges(
  files: Array<{ path: string; diffText: string }>,
) {
  const separator = "\n--- OWNER REVIEW FILE ---\n";
  // Preserve the legacy locale ordering and make comparator ties independent
  // of input order. Any cross-host collation variance fails the bound SHA check.
  const ordered = [...files].sort((a,b) => a.path.localeCompare(b.path) ||
    (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  let cursor = 0;
  const ranges = ordered.map((file,index) => {
    const header = "FILE " + file.path + "\n";
    const start = cursor + Buffer.byteLength(header,"utf8");
    const end = start + Buffer.byteLength(file.diffText,"utf8");
    cursor = end + (index === ordered.length-1 ? 0 : Buffer.byteLength(separator));
    return {path:file.path,start,end};
  });
  const canonical = ordered.map(file=>"FILE "+file.path+"\n"+file.diffText).join(separator);
  return {canonical,ranges};
}

export function ownerReviewDiffSha256(canonicalDiff: string): string {
  return createHash("sha256").update(canonicalDiff, "utf8").digest("hex");
}

/**
 * Fetch the PR snapshot and unified diff from GitHub itself. A reviewer or
 * caller-supplied SHA/digest is never trusted as the source of truth.
 * Binary/oversized diffs fail closed. Text added, modified, removed, and
 * renamed files are supported through their unified diff patches.
 */
export async function fetchVerifiedOwnerReviewDiff(input: {
  repository: string;
  pullRequestNumber: number;
  expectedBaseSha?: string;
  expectedHeadSha?: string;
  expectedDiffSha256?: string;
  allowMultipart?: boolean;
  client?: GitHubApiClient;
  env?: NodeJS.ProcessEnv;
}): Promise<VerifiedOwnerReviewDiff> {
  if (!/^Travelintrips\/[A-Za-z0-9._-]+$/.test(input.repository) ||
      !Number.isSafeInteger(input.pullRequestNumber) || input.pullRequestNumber <= 0) {
    throw new Error("OWNER_REVIEW_PR_TARGET_INVALID");
  }

  const env = input.env ?? process.env;
  const token = env["CST_OWNER_REVIEW_GITHUB_READ_TOKEN"]?.trim() || "";
  if (!input.client && !token) {
    throw new Error("OWNER_REVIEW_GITHUB_READ_TOKEN_MISSING");
  }
  const client = input.client ?? createGitHubApiClient(token);
  const { owner, repo } = parseGitHubRepository(input.repository);
  const base = "/repos/" + encodeURIComponent(owner) + "/" + encodeURIComponent(repo);

  const pr = asRecord(await client.request(
    "GET",
    base + "/pulls/" + input.pullRequestNumber,
  ));
  if (pr["state"] !== "open" || pr["merged"] === true) {
    throw new Error("OWNER_REVIEW_PR_NOT_OPEN");
  }
  const baseSha = stringValue(asRecord(pr["base"])["sha"]).toLowerCase();
  const headSha = stringValue(asRecord(pr["head"])["sha"]).toLowerCase();
  if (!/^[a-f0-9]{40}$/.test(baseSha) || !/^[a-f0-9]{40}$/.test(headSha)) {
    throw new Error("OWNER_REVIEW_PR_SHA_INVALID");
  }
  if (input.expectedBaseSha && input.expectedBaseSha.toLowerCase() !== baseSha) {
    throw new Error("OWNER_REVIEW_BASE_SHA_STALE");
  }
  if (input.expectedHeadSha && input.expectedHeadSha.toLowerCase() !== headSha) {
    throw new Error("OWNER_REVIEW_HEAD_SHA_STALE");
  }

  const payload = await client.request<unknown[]>(
    "GET",
    base + "/pulls/" + input.pullRequestNumber + "/files?per_page=" + MAX_REVIEW_FILES,
  );
  if (!Array.isArray(payload) || payload.length === 0 || payload.length >= MAX_REVIEW_FILES) {
    throw new Error("OWNER_REVIEW_DIFF_FILE_COUNT_UNSUPPORTED");
  }

  const multipartAllowed = input.allowMultipart === true && isAutomatedOwnerReviewEnabled(env) &&
    env["CST_AUTOMATED_OWNER_REVIEW_MULTIPART_ENABLED"] === "true";
  const diffFiles: Array<{ path: string; diffText: string }> = [];
  for (const item of payload) {
    const row = asRecord(item);
    const path = stringValue(row["filename"]);
    const status = stringValue(row["status"]);
    const patch = stringValue(row["patch"]);
    if (!safePath(path) ||
        !["added", "modified", "removed", "renamed"].includes(status) ||
        !patch.trim()) {
      throw new Error("OWNER_REVIEW_DIFF_FILE_UNSUPPORTED");
    }
    if(multipartAllowed){
      // GitHub may omit/truncate patches. Check reported line totals rather than
      // accepting a large but incomplete textual response.
      if(!Number.isSafeInteger(row["additions"]) || !Number.isSafeInteger(row["deletions"]))
        throw new Error("OWNER_REVIEW_DIFF_PATCH_STATS_MISSING");
      let adds=0,removes=0,oldRemaining=0,newRemaining=0,inHunk=false;
      const lines=patch.split("\n");
      for(let i=0;i<lines.length;i++){
        const line=lines[i];
        if(i===lines.length-1&&line==="")continue;
        const h=/^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(line);
        if(h){
          if(inHunk&&(oldRemaining!==0||newRemaining!==0))throw new Error("OWNER_REVIEW_DIFF_PATCH_INCOMPLETE");
          inHunk=true;oldRemaining=Number(h[1]??1);newRemaining=Number(h[2]??1);
        }else if(inHunk&&line.startsWith("+")){adds++;newRemaining--;}
        else if(inHunk&&line.startsWith("-")){removes++;oldRemaining--;}
        else if(inHunk&&line.startsWith(" ")){oldRemaining--;newRemaining--;}
        else if(inHunk&&line==="\\ No newline at end of file")continue;
        else throw new Error("OWNER_REVIEW_DIFF_PATCH_INCOMPLETE");
        if(oldRemaining<0||newRemaining<0)throw new Error("OWNER_REVIEW_DIFF_PATCH_INCOMPLETE");
      }
      if(!inHunk||oldRemaining!==0||newRemaining!==0||adds!==row["additions"]||removes!==row["deletions"])
        throw new Error("OWNER_REVIEW_DIFF_PATCH_INCOMPLETE");
    }
    diffFiles.push({ path, diffText: patch });
  }

  const changedFiles = diffFiles.map((file) => file.path).sort();
  if (new Set(changedFiles).size !== changedFiles.length) {
    throw new Error("OWNER_REVIEW_DIFF_DUPLICATE_PATH");
  }
  const canonicalDiff = canonicalizeOwnerReviewDiff(diffFiles);
  if (Buffer.byteLength(canonicalDiff, "utf8") > (multipartAllowed ? MAX_OWNER_REVIEW_MULTIPART_DIFF_BYTES : MAX_DIFF_BYTES)) {
    throw new Error("OWNER_REVIEW_DIFF_TOO_LARGE");
  }
  const diffSha256 = ownerReviewDiffSha256(canonicalDiff);
  if (input.expectedDiffSha256 && input.expectedDiffSha256.toLowerCase() !== diffSha256) {
    throw new Error("OWNER_REVIEW_DIFF_SHA_STALE");
  }

  if (multipartAllowed) {
    // Reject a PR that moved while the file snapshot was retrieved.
    const current=asRecord(await client.request("GET",base+"/pulls/"+input.pullRequestNumber));
    if(current["state"]!=="open" || current["merged"]===true ||
      stringValue(asRecord(current["base"])["sha"]).toLowerCase()!==baseSha ||
      stringValue(asRecord(current["head"])["sha"]).toLowerCase()!==headSha ||
      Number(pr["changed_files"])!==diffFiles.length || Number(current["changed_files"])!==diffFiles.length) {
      throw new Error("OWNER_REVIEW_PR_SNAPSHOT_CHANGED_OR_INCOMPLETE");
    }
  }
  return {
    repository: input.repository,
    pullRequestNumber: input.pullRequestNumber,
    baseSha,
    headSha,
    diffSha256,
    baseBranch: stringValue(asRecord(pr["base"])["ref"]),
    headRepository: stringValue(asRecord(asRecord(pr["head"])["repo"])["full_name"]),
    draft: pr["draft"] === true,
    changedFiles,
    diffFiles,
    canonicalDiff,
  };
}
