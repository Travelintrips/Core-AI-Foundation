import { describe, expect, it } from "vitest";
import {
  canonicalizeOwnerReviewDiff,
  fetchVerifiedOwnerReviewDiff,
  ownerReviewDiffSha256,
} from "../automatedOwnerReviewGitHubDiffService.js";
import type { GitHubApiClient } from "../localCodingGitHubPublisherService.js";

function client(pr: Record<string, unknown>, files: unknown[]): GitHubApiClient {
  return {
    async request(_method, path) {
      if (path.endsWith("/pulls/2078")) return pr as never;
      if (path.endsWith("/pulls/2078/files?per_page=100")) return files as never;
      throw new Error("unexpected path " + path);
    },
  };
}

const pr = {
  state: "open",
  merged: false,
  base: { sha: "a".repeat(40) },
  head: { sha: "b".repeat(40) },
};
const files = [
  { filename: "src/a.ts", status: "modified", patch: "@@ -1,1 +1,2 @@\n+export const a = 1;" },
  { filename: "src/b.ts", status: "modified", patch: "@@ -2,1 +2,2 @@\n+export const b = 2;" },
];

describe("verified Owner review GitHub diff", () => {
  it("fetches and hashes a deterministic sorted diff", async () => {
    const result = await fetchVerifiedOwnerReviewDiff({
      repository: "Travelintrips/Core-AI-Foundation",
      pullRequestNumber: 2078,
      client: client(pr, files),
    });
    expect(result.changedFiles).toEqual(["src/a.ts", "src/b.ts"]);
    expect(result.diffSha256).toBe(ownerReviewDiffSha256(canonicalizeOwnerReviewDiff(result.diffFiles)));
  });

  it("rejects a stale base, head, or diff digest", async () => {
    await expect(fetchVerifiedOwnerReviewDiff({
      repository: "Travelintrips/Core-AI-Foundation",
      pullRequestNumber: 2078,
      expectedBaseSha: "c".repeat(40),
      client: client(pr, files),
    })).rejects.toThrow("OWNER_REVIEW_BASE_SHA_STALE");
    await expect(fetchVerifiedOwnerReviewDiff({
      repository: "Travelintrips/Core-AI-Foundation",
      pullRequestNumber: 2078,
      expectedHeadSha: "c".repeat(40),
      client: client(pr, files),
    })).rejects.toThrow("OWNER_REVIEW_HEAD_SHA_STALE");
    await expect(fetchVerifiedOwnerReviewDiff({
      repository: "Travelintrips/Core-AI-Foundation",
      pullRequestNumber: 2078,
      expectedDiffSha256: "c".repeat(64),
      client: client(pr, files),
    })).rejects.toThrow("OWNER_REVIEW_DIFF_SHA_STALE");
  });

  it("supports added, removed, and renamed text files with unified patches", async () => {
    const result = await fetchVerifiedOwnerReviewDiff({
      repository: "Travelintrips/Core-AI-Foundation",
      pullRequestNumber: 2078,
      client: client(pr, [
        { filename: "src/new.ts", status: "added", patch: "@@ -0,0 +1 @@\\n+export const x = 1;" },
        { filename: "src/old.ts", status: "removed", patch: "@@ -1 +0,0 @@\\n-export const x = 1;" },
        { filename: "src/renamed.ts", status: "renamed", patch: "@@ -1 +1 @@\\n-old\\n+new" },
      ]),
    });
    expect(result.changedFiles).toEqual(["src/new.ts", "src/old.ts", "src/renamed.ts"]);
  });

  it("rejects unsafe paths and files without a textual patch", async () => {
    for (const item of [
      { filename: "../secrets", status: "modified", patch: "@@ -1 +1 @@\\n+x" },
      { filename: "src/a.ts", status: "modified" },
      { filename: "src\\\\escape.ts", status: "modified", patch: "@@ -1 +1 @@\\n+x" },
    ]) {
      await expect(fetchVerifiedOwnerReviewDiff({
        repository: "Travelintrips/Core-AI-Foundation",
        pullRequestNumber: 2078,
        client: client(pr, [item]),
      })).rejects.toThrow("OWNER_REVIEW_DIFF_FILE_UNSUPPORTED");
    }
  });

  it("never falls back to the general coding or GitHub worker token", async () => {
    await expect(fetchVerifiedOwnerReviewDiff({
      repository: "Travelintrips/Core-AI-Foundation",
      pullRequestNumber: 2078,
      env: {
        AI_CODING_GITHUB_TOKEN: "general-write-token",
        GITHUB_TOKEN: "general-token",
        GH_TOKEN: "general-token",
      },
    })).rejects.toThrow("OWNER_REVIEW_GITHUB_READ_TOKEN_MISSING");
  });

  it("rejects closed or merged pull requests", async () => {
    await expect(fetchVerifiedOwnerReviewDiff({
      repository: "Travelintrips/Core-AI-Foundation",
      pullRequestNumber: 2078,
      client: client({ ...pr, state: "closed" }, files),
    })).rejects.toThrow("OWNER_REVIEW_PR_NOT_OPEN");
  });
});

describe("DEV multipart diff opt-in",()=>{
  const env={APP_ENV:"development",CST_AUTOMATED_OWNER_REVIEW_ENABLED:"true",CST_OWNER_REVIEWER_PUBLIC_KEY:"BEGIN PUBLIC KEY",CST_AUTOMATED_OWNER_REVIEW_MULTIPART_ENABLED:"true"};
  const patch="@@ -0,0 +1,4000 @@\n"+("+const content = 1234;\n").repeat(4000);
  const large=[{filename:"src/large.ts",status:"added",patch,additions:4000,deletions:0}];
  const args={repository:"Travelintrips/Core-AI-Foundation",pullRequestNumber:2078,allowMultipart:true,client:client({...pr,changed_files:1},large)};
  it("raises the bound only with official DEV opt-in and validates reported coverage",async()=>{
    const diff=await fetchVerifiedOwnerReviewDiff({...args,env});
    expect(Buffer.byteLength(diff.canonicalDiff)).toBeGreaterThan(60000);
    await expect(fetchVerifiedOwnerReviewDiff({...args,env:{...env,APP_ENV:"production"}})).rejects.toThrow("OWNER_REVIEW_DIFF_TOO_LARGE");
    await expect(fetchVerifiedOwnerReviewDiff({...args,env,allowMultipart:false})).rejects.toThrow("OWNER_REVIEW_DIFF_TOO_LARGE");
    await expect(fetchVerifiedOwnerReviewDiff({...args,env,client:client({...pr,changed_files:1},[{...large[0],additions:4001}])})).rejects.toThrow("OWNER_REVIEW_DIFF_PATCH_INCOMPLETE");
    await expect(fetchVerifiedOwnerReviewDiff({...args,env,client:client({...pr,changed_files:1},[{...large[0],patch:patch.replace("+1,4000","+1,4001")}])})).rejects.toThrow("OWNER_REVIEW_DIFF_PATCH_INCOMPLETE");
  });
  it("rejects moved or incomplete PR snapshots before dispatch",async()=>{
    let reads=0;
    const moving:GitHubApiClient={async request(_method,path){
      if(path.endsWith("/pulls/2078"))return {...pr,changed_files:1,head:{sha:(++reads===1?"b":"c").repeat(40)}} as never;
      return large as never;
    }};
    await expect(fetchVerifiedOwnerReviewDiff({...args,env,client:moving})).rejects.toThrow("OWNER_REVIEW_PR_SNAPSHOT_CHANGED");
  });
});

describe("expanded DEV multipart diff budget", () => {
  const env={APP_ENV:"development",CST_AUTOMATED_OWNER_REVIEW_ENABLED:"true",CST_OWNER_REVIEWER_PUBLIC_KEY:"BEGIN PUBLIC KEY",CST_AUTOMATED_OWNER_REVIEW_MULTIPART_ENABLED:"true"};
  const args={repository:"Travelintrips/Core-AI-Foundation",pullRequestNumber:2078,allowMultipart:true,env};
  const make=(n:number)=>client({...pr,changed_files:1},[{filename:"src/large.ts",status:"added",
    patch:"@@ -0,0 +1,"+n+" @@\n"+("+"+"x".repeat(98)+"\n").repeat(n),additions:n,deletions:0}]);
  it("admits a complete 370 KB exact snapshot only with DEV opt-in",async()=>{
    const diff=await fetchVerifiedOwnerReviewDiff({...args,client:make(3700)});
    expect(Buffer.byteLength(diff.canonicalDiff)).toBeGreaterThan(370_000);
    await expect(fetchVerifiedOwnerReviewDiff({...args,allowMultipart:false,client:make(3700)})).rejects.toThrow("OWNER_REVIEW_DIFF_TOO_LARGE");
    await expect(fetchVerifiedOwnerReviewDiff({...args,env:{...env,APP_ENV:"production"},client:make(3700)})).rejects.toThrow("OWNER_REVIEW_DIFF_TOO_LARGE");
  });
  it("rejects an exact snapshot above the expanded 384 KB limit",async()=>{
    await expect(fetchVerifiedOwnerReviewDiff({...args,client:make(3840)})).rejects.toThrow("OWNER_REVIEW_DIFF_TOO_LARGE");
  });
});
