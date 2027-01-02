import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { canonicalizeOwnerReviewDiff, ownerReviewDiffSha256 } from "../automatedOwnerReviewGitHubDiffService.js";
import { createOwnerReviewChunkManifest, verifyOwnerReviewChunkCoverage } from "../automatedOwnerReviewChunkManifest.js";

const sample = [
  { path: "src/b.ts", diffText: "@@ -1 +1 @@\n" + "+漢字\n".repeat(3000) },
  { path: "src/a.ts", diffText: "@@ -1 +1 @@\n" + "+alpha\n".repeat(12000) },
];
const binding = {
  repository: "Travelintrips/Core-AI-Foundation", pullRequestNumber: 2078,
  baseSha: "a".repeat(40), headSha: "b".repeat(40),
  diffSha256: ownerReviewDiffSha256(canonicalizeOwnerReviewDiff(sample)),
};
describe("Owner review chunk manifest (source only)", () => {
  it("deterministically covers the entire over-60k UTF-8 diff without gaps or byte splitting", () => {
    const plan = createOwnerReviewChunkManifest(binding, sample);
    expect(plan.totalBytes).toBeGreaterThan(60_000);
    expect(plan.chunks.map(c => c.text).join("")).toBe(canonicalizeOwnerReviewDiff(sample));
    expect(plan).toEqual(createOwnerReviewChunkManifest(binding, [...sample].reverse()));
    let offset = 0;
    for (const [i, chunk] of plan.chunks.entries()) {
      expect(chunk.ordinal).toBe(i + 1);
      expect(chunk.startByte).toBe(offset);
      const bytes = Buffer.byteLength(chunk.text);
      expect(bytes).toBeLessThanOrEqual(12_000);
      expect(chunk.endByte).toBe(offset + bytes);
      offset = chunk.endByte;
    }
    expect(offset).toBe(plan.totalBytes);
  });
  it("binds chunk digests to the exact head and base", () => {
    const a = createOwnerReviewChunkManifest(binding, sample);
    const b = createOwnerReviewChunkManifest({ ...binding, headSha: "c".repeat(40) }, sample);
    expect(a.commitment).not.toBe(b.commitment);
    expect(a.chunks.map(c => c.digest)).not.toEqual(b.chunks.map(c => c.digest));
  });
  it("rejects stale diff digest and duplicate paths", () => {
    expect(() => createOwnerReviewChunkManifest({ ...binding, diffSha256: "f".repeat(64) }, sample)).toThrow("OWNER_REVIEW_CHUNK_DIFF_MISMATCH");
    expect(() => createOwnerReviewChunkManifest(binding, [sample[0], sample[0]])).toThrow("OWNER_REVIEW_CHUNK_SCOPE_INVALID");
  });
  it("fails closed on one oversized line or oversized total", () => {
    for (const [text, error] of [
      ["x".repeat(12_001), "OWNER_REVIEW_CHUNK_LINE_TOO_LARGE"],
      ["x\n".repeat(192_001), "OWNER_REVIEW_CHUNK_TOTAL_TOO_LARGE"],
    ]) {
      const files = [{ path: "src/a.ts", diffText: text }];
      expect(() => createOwnerReviewChunkManifest({ ...binding,
        diffSha256: ownerReviewDiffSha256(canonicalizeOwnerReviewDiff(files)) }, files)).toThrow(error);
    }
  });
});

describe("Owner review chunk coverage identity", () => {
  const plan = createOwnerReviewChunkManifest(binding, sample);
  const results = plan.chunks.map(c => ({ commitment: plan.commitment, ordinal: c.ordinal, digest: c.digest }));
  it("accepts complete unique results even when callbacks arrive out of order", () => {
    expect(verifyOwnerReviewChunkCoverage(binding, sample, [...results].reverse())).toBe(true);
  });
  it("rejects missing, repeated, invalid ordinal and forged chunk digests", () => {
    expect(verifyOwnerReviewChunkCoverage(binding, sample, results.slice(1))).toBe(false);
    expect(verifyOwnerReviewChunkCoverage(binding, sample, [results[1], ...results.slice(1)])).toBe(false);
    expect(verifyOwnerReviewChunkCoverage(binding, sample, [{ ...results[0], ordinal: 0 }, ...results.slice(1)])).toBe(false);
    expect(verifyOwnerReviewChunkCoverage(binding, sample, [{ ...results[0], digest: "0".repeat(64) }, ...results.slice(1)])).toBe(false);
  });
  it("rejects evidence replayed for a different head", () => {
    expect(verifyOwnerReviewChunkCoverage({ ...binding, headSha: "c".repeat(40) }, sample, results)).toBe(false);
  });
});

describe("reviewer hardening regressions", () => {
  it("fails closed without throwing on stale or malformed candidate validation", () => {
    expect(verifyOwnerReviewChunkCoverage({...binding, diffSha256: "0".repeat(64)}, sample, [])).toBe(false);
    expect(verifyOwnerReviewChunkCoverage(binding, [sample[0],sample[0]], [])).toBe(false);
    expect(verifyOwnerReviewChunkCoverage({...binding, headSha: "invalid"}, sample, [])).toBe(false);
  });
  it("rejects NUL, lone surrogate and normalized or case-ambiguous paths", () => {
    for (const files of [
      [{path:"a.ts", diffText:"bad\0text"}],
      [{path:"a.ts", diffText:"bad\uD800text"}],
      [{path:"A.ts",diffText:"text"},{path:"a.ts",diffText:"text"}],
      [{path:"caf\u00e9.ts",diffText:"text"},{path:"cafe\u0301.ts",diffText:"text"}],
    ]) {
      expect(() => createOwnerReviewChunkManifest({...binding,
        diffSha256:ownerReviewDiffSha256(canonicalizeOwnerReviewDiff(files))},files)).toThrow("OWNER_REVIEW_CHUNK_SCOPE_INVALID");
    }
  });
  it("handles pathological bounded line packing without losing coverage", () => {
    const files = [{path:"a.ts",diffText:("x".repeat(7_000)+"\n").repeat(35)}];
    const canonical=canonicalizeOwnerReviewDiff(files);
    const plan=createOwnerReviewChunkManifest({...binding,diffSha256:ownerReviewDiffSha256(canonical)},files);
    expect(plan.chunkCount).toBeGreaterThan(32);
    expect(plan.chunkCount).toBeLessThanOrEqual(44);
    expect(plan.chunks.map(c=>c.text).join("")).toBe(canonical);
  });
  it("rejects malformed ordinals and digest/ordinal mismatch", () => {
    const plan=createOwnerReviewChunkManifest(binding,sample);
    const results=plan.chunks.map(c=>({commitment:plan.commitment,ordinal:c.ordinal,digest:c.digest}));
    for(const ordinal of [1.5,NaN,Infinity]) {
      expect(verifyOwnerReviewChunkCoverage(binding,sample,[{...results[0],ordinal},...results.slice(1)])).toBe(false);
    }
    expect(verifyOwnerReviewChunkCoverage(binding,sample,[{...results[0],digest:results[1].digest},...results.slice(1)])).toBe(false);
  });
});

describe("bounded expanded multipart diff", () => {
  it("preserves the exact legacy commitment", () => {
    const plan = createOwnerReviewChunkManifest(binding, sample);
    const old = createHash("sha256").update(JSON.stringify(["CST_OWNER_REVIEW_CHUNKS_V1",
      binding.repository, binding.pullRequestNumber, binding.baseSha, binding.headSha, binding.diffSha256,
      12_000, 256_000, 44, plan.totalBytes, plan.chunkCount])).digest("hex");
    expect(plan.commitment).toBe(old);
  });
  it("covers a 370 KB diff within the unchanged 44 chunk transport budget", () => {
    const files = [{path:"src/large.ts", diffText:("+" + "x".repeat(98) + "\n").repeat(3700)}];
    const canonical = canonicalizeOwnerReviewDiff(files);
    const b = {...binding,diffSha256:ownerReviewDiffSha256(canonical)};
    const plan = createOwnerReviewChunkManifest(b, files);
    expect(plan.totalBytes).toBeGreaterThan(370_000);
    expect(plan.chunkCount).toBeLessThanOrEqual(44);
    expect(plan.chunks.map(c=>c.text).join("")).toBe(canonical);
    expect(plan.chunks.every(c=>Buffer.byteLength(c.text)<=12_000)).toBe(true);
    const result=plan.chunks.map(c=>({commitment:plan.commitment,ordinal:c.ordinal,digest:c.digest}));
    expect(verifyOwnerReviewChunkCoverage(b,files,result)).toBe(true);
    expect(verifyOwnerReviewChunkCoverage(b,files,result.slice(1))).toBe(false);
  });
  it("rejects a pathological expanded diff that needs over 44 chunks", () => {
    const files=[{path:"src/long.ts",diffText:("x".repeat(7000)+"\n").repeat(48)}];
    expect(()=>createOwnerReviewChunkManifest({...binding,
      diffSha256:ownerReviewDiffSha256(canonicalizeOwnerReviewDiff(files))},files)).toThrow("OWNER_REVIEW_CHUNK_COVERAGE_INVALID");
  });
});
