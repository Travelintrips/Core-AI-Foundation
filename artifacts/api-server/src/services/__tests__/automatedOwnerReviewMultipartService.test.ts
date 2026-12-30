import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { canonicalizeOwnerReviewDiff, ownerReviewDiffSha256 } from "../automatedOwnerReviewGitHubDiffService.js";
import { buildOwnerReviewMultipartPlan, validateOwnerReviewMultipartCandidate } from "../automatedOwnerReviewMultipartService.js";

const files = [
  {path:"src/a.ts",diffText:"@@ -1,1 +1,4001 @@\n 10000 characters of context\n"+("+const item = 1234;\n").repeat(4000)},
  {path:"src/b.ts",diffText:"@@ -1 +1 @@\n+const beta = 5678;"},
];
const binding = {repository:"Travelintrips/Core-AI-Foundation",pullRequestNumber:2078,
  baseSha:"a".repeat(40),headSha:"b".repeat(40),diffSha256:ownerReviewDiffSha256(canonicalizeOwnerReviewDiff(files))};
const plan = buildOwnerReviewMultipartPlan(binding, files);
const checks = {securityReviewed:true,authorizationReviewed:true,dataIntegrityReviewed:true,concurrencyReviewed:true,regressionReviewed:true};
const review = (paths:string[], extras:Record<string,unknown>={}) => ({
  verdict:"APPROVED",summary:"Technical source review of the exact bound review snapshot.",
  reviewedFiles:paths,findings:[],limitations:[],policyChecks:checks,...extras,
});
const encode = (ordinal:number, value:unknown) => {
  const chunk=plan.chunks[ordinal-1], response=JSON.stringify(value);
  return {commitment:plan.commitment,ordinal,digest:chunk.digest,response,responseSha256:createHash("sha256").update(response).digest("hex")};
};
const clean = plan.chunks.map(c=>encode(c.ordinal,review(c.reviewedFiles)));
const synthesis = review(files.map(f=>f.path));
describe("multipart native candidate evidence (no authority)",()=>{
  it("partitions exact bytes and scopes every chunk from trusted file offsets",()=>{
    expect(plan.chunkCount).toBeGreaterThan(1);
    expect(plan.chunks.map(c=>c.text).join("")).toBe(canonicalizeOwnerReviewDiff(files));
    expect(plan.coveredPatchBytes).toBe(plan.expectedPatchBytes);
    expect(plan.expectedPatchBytes).toBe(files.reduce((n,f)=>n+Buffer.byteLength(f.diffText),0));
    expect(new Set(plan.chunks.flatMap(c=>c.reviewedFiles))).toEqual(new Set(files.map(f=>f.path)));
  });
  it("accepts complete coherent chunk outputs and separate synthesis",()=>{
    const result=validateOwnerReviewMultipartCandidate({binding,files,outputs:[...clean].reverse(),synthesis});
    expect(result.review.verdict).toBe("APPROVED");
    expect(result.chunkResponseDigests).toEqual(clean.map(c=>c.responseSha256));
  });
  it("rejects missing, duplicate and tampered results",()=>{
    for(const outputs of [clean.slice(1),[clean[0],...clean.slice(0,-1)], [{...clean[0],response:clean[0].response+" "},...clean.slice(1)]]) {
      expect(()=>validateOwnerReviewMultipartCandidate({binding,files,outputs,synthesis})).toThrow(/COVERAGE_INVALID|RESPONSE_DIGEST_INVALID/);
    }
  });
  it("rejects stale commitment and invalid ordinals",()=>{
    for(const output of [{...clean[0],commitment:"0".repeat(64)},{...clean[0],digest:"0".repeat(64)},{...clean[0],ordinal:0},{...clean[0],ordinal:1.5}]){
      expect(()=>validateOwnerReviewMultipartCandidate({binding,files,outputs:[output,...clean.slice(1)],synthesis})).toThrow("COVERAGE_INVALID");
    }
  });
  it("rejects oversized synthesis and accepts conservative synthesis",()=>{
    expect(()=>validateOwnerReviewMultipartCandidate({binding,files,outputs:clean,synthesis:{summary:"x".repeat(128001)}})).toThrow("SYNTHESIS_SIZE_INVALID");
    expect(validateOwnerReviewMultipartCandidate({binding,files,outputs:clean,synthesis:review(files.map(f=>f.path),{verdict:"REVISE",limitations:["Cross-file review requires correction."]})}).review.verdict).toBe("REVISE");
  });
  it("rejects a false chunk file coverage report",()=>{
    const outputs=[encode(1,review(["src/b.ts"])),...clean.slice(1)];
    expect(()=>validateOwnerReviewMultipartCandidate({binding,files,outputs,synthesis})).toThrow("CHUNK_SEMANTIC_INVALID");
  });
  it("cannot downgrade a REVISE verdict or omit limitations in synthesis",()=>{
    const outputs=[encode(1,review(plan.chunks[0].reviewedFiles,{verdict:"REVISE",limitations:["Cross-file verification remains incomplete."]})),...clean.slice(1)];
    expect(()=>validateOwnerReviewMultipartCandidate({binding,files,outputs,synthesis})).toThrow("SYNTHESIS_EVIDENCE_LOST");
    const withoutLimit=[encode(1,review(plan.chunks[0].reviewedFiles,{verdict:"REVISE"})),...clean.slice(1)];
    expect(()=>validateOwnerReviewMultipartCandidate({binding,files,outputs:withoutLimit,synthesis})).toThrow("SYNTHESIS_VERDICT_DOWNGRADED");
  });
  it("anchors deletion-and-addition evidence to a new-file line in the exact hunk",()=>{
    const localFiles=[{path:"src/changed.ts",diffText:"@@ -10,2 +10,2 @@\n-old value here\n+new value here\n context here"}];
    const localBinding={...binding,diffSha256:ownerReviewDiffSha256(canonicalizeOwnerReviewDiff(localFiles))};
    const localPlan=buildOwnerReviewMultipartPlan(localBinding,localFiles);
    const finding={id:"F-001",severity:"MINOR",category:"CORRECTNESS",file:"src/changed.ts",lineStart:10,lineEnd:10,title:"Changed value",evidenceSnippet:"-old value here\n+new value here",explanation:"This evidence covers the replaced value.",recommendation:"Review the changed value."};
    const candidate=review(["src/changed.ts"],{findings:[finding]});
    const response=JSON.stringify(candidate);
    const outputs=[{commitment:localPlan.commitment,ordinal:1,digest:localPlan.chunks[0].digest,response,responseSha256:createHash("sha256").update(response).digest("hex")}];
    expect(validateOwnerReviewMultipartCandidate({binding:localBinding,files:localFiles,outputs,synthesis:candidate}).review.findings).toHaveLength(1);
    const wrong=review(["src/changed.ts"],{findings:[{...finding,lineStart:11,lineEnd:11}]});
    const wrongResponse=JSON.stringify(wrong);
    expect(()=>validateOwnerReviewMultipartCandidate({binding:localBinding,files:localFiles,outputs:[{...outputs[0],response:wrongResponse,responseSha256:createHash("sha256").update(wrongResponse).digest("hex")}],synthesis:wrong})).toThrow("FINDING_OUTSIDE_CHUNK");
  });
  it("rejects evidence spanning separate hunks and trailing deletions",()=>{
    const localFiles=[{path:"src/changed.ts",diffText:"@@ -10,3 +10,2 @@\n+new line first\n context line\n-trailing deleted\n@@ -20 +20 @@\n+another new line"}];
    const localBinding={...binding,diffSha256:ownerReviewDiffSha256(canonicalizeOwnerReviewDiff(localFiles))};
    const localPlan=buildOwnerReviewMultipartPlan(localBinding,localFiles);
    for(const snippet of ["-trailing deleted","context line\n-trailing deleted\n@@ -20 +20 @@\n+another new line"]){
      const finding={id:"F-001",severity:"MINOR",category:"CORRECTNESS",file:"src/changed.ts",lineStart:10,lineEnd:11,title:"Out of range",evidenceSnippet:snippet,explanation:"This evidence is outside the new-file span.",recommendation:"Reject the unsupported finding."};
      const candidate=review(["src/changed.ts"],{findings:[finding]});
      const response=JSON.stringify(candidate);
      const outputs=[{commitment:localPlan.commitment,ordinal:1,digest:localPlan.chunks[0].digest,response,responseSha256:createHash("sha256").update(response).digest("hex")}];
      expect(()=>validateOwnerReviewMultipartCandidate({binding:localBinding,files:localFiles,outputs,synthesis:candidate})).toThrow("FINDING_OUTSIDE_CHUNK");
    }
  });
  it("rejects findings outside the exact reviewed chunk",()=>{
    const f={id:"F-001",severity:"MINOR",category:"CORRECTNESS",file:"src/a.ts",lineStart:1,lineEnd:1,title:"Misplaced evidence",evidenceSnippet:" 10000 characters of context",explanation:"This is an intentionally misplaced evidence snippet.",recommendation:"Reject the misplaced finding."};
    const index=plan.chunks.findIndex(c=>c.reviewedFiles.includes("src/a.ts")&&!c.text.includes(f.evidenceSnippet));
    expect(index).toBeGreaterThan(0);
    const outputs=clean.map((c,i)=>i===index?encode(c.ordinal,review(plan.chunks[i].reviewedFiles,{findings:[f]})):c);
    expect(()=>validateOwnerReviewMultipartCandidate({binding,files,outputs,synthesis})).toThrow("FINDING_OUTSIDE_CHUNK");
  });
});
