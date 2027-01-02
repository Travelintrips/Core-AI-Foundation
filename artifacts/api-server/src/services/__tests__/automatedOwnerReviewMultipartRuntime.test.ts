import {createHash} from "node:crypto";
import {describe,expect,it} from "vitest";
import {canonicalizeOwnerReviewDiff,ownerReviewDiffSha256,type VerifiedOwnerReviewDiff} from "../automatedOwnerReviewGitHubDiffService.js";
import {buildOwnerReviewMultipartPlan} from "../automatedOwnerReviewMultipartService.js";
import {buildMultipartStep,chunkExternalId,isOwnerReviewMultipartEnabled,reviewMultipartMetadata,verifyMultipartMetadata,readMultipartOutputs} from "../automatedOwnerReviewMultipartRuntime.js";
const files=[{path:"src/a.ts",diffText:"@@ -1 +1,1200 @@\n"+("+const value = true;\n").repeat(1200)}];
const canonicalDiff=canonicalizeOwnerReviewDiff(files);
const diff:VerifiedOwnerReviewDiff={repository:"Travelintrips/Core-AI-Foundation",pullRequestNumber:2078,
  baseSha:"a".repeat(40),headSha:"b".repeat(40),diffSha256:ownerReviewDiffSha256(canonicalDiff),
  baseBranch:"main",headRepository:"Travelintrips/Core-AI-Foundation",draft:true,changedFiles:["src/a.ts"],diffFiles:files,canonicalDiff};
const plan=buildOwnerReviewMultipartPlan(diff,files);
const root="f".repeat(36), ext="owner-review-123";
const output=(i:number)=>{
  const response=JSON.stringify({verdict:"APPROVED",summary:"Reviewed exact chunk; no security or integrity issues found.",reviewedFiles:["src/a.ts"],findings:[],limitations:[],
    policyChecks:{securityReviewed:true,authorizationReviewed:true,dataIntegrityReviewed:true,concurrencyReviewed:true,regressionReviewed:true}});
  return {ordinal:i,commitment:plan.commitment,digest:plan.chunks[i-1].digest,response,responseSha256:createHash("sha256").update(response).digest("hex")};
};
describe("native multipart protocol (offline)",()=>{
 it("requires independent explicit DEV opt-in",()=>{
  expect(isOwnerReviewMultipartEnabled({APP_ENV:"development",CST_AUTOMATED_OWNER_REVIEW_ENABLED:"true"})).toBe(false);
  expect(isOwnerReviewMultipartEnabled({APP_ENV:"production",CST_AUTOMATED_OWNER_REVIEW_ENABLED:"true",CST_AUTOMATED_OWNER_REVIEW_MULTIPART_ENABLED:"true"})).toBe(false);
  expect(isOwnerReviewMultipartEnabled({APP_ENV:"development",CST_AUTOMATED_OWNER_REVIEW_ENABLED:"true",CST_OWNER_REVIEWER_PUBLIC_KEY:"BEGIN PUBLIC KEY",CST_AUTOMATED_OWNER_REVIEW_MULTIPART_ENABLED:"true"})).toBe(true);
 });
 it("delivers first bounded chunk then advances using validated prefix",()=>{
  const first=buildMultipartStep(diff,plan,root,ext,[]);
  const second=buildMultipartStep(diff,plan,root,ext,[output(1)]);
  expect(first.kind).toBe("CHUNK");expect(first.ordinal).toBe(1);expect(second.ordinal).toBe(2);
  expect(first.externalCommandId).toBe(chunkExternalId(root,plan.commitment,1));
  expect(first.externalCommandId).not.toBe(second.externalCommandId);
  expect(Buffer.byteLength(first.instruction)).toBeLessThanOrEqual(20000);
  expect(first.instruction).toContain(plan.chunks[0].text);
 });
 it("does not expose synthesis until all validated evidence is present",()=>{
  const all=plan.chunks.map(c=>output(c.ordinal));
  expect(buildMultipartStep(diff,plan,root,ext,all.slice(0,-1)).kind).toBe("CHUNK");
  const synthesis=buildMultipartStep(diff,plan,root,ext,all);
  expect(synthesis.kind).toBe("SYNTHESIS");expect(synthesis.externalCommandId).toBe(ext);
  expect(synthesis.instruction).toContain("Preserve every finding");
  expect(()=>buildMultipartStep(diff,plan,root,ext,[output(2)])).toThrow("STORED_SEQUENCE_INVALID");
  expect(()=>buildMultipartStep(diff,plan,root,ext,[{...output(1),response:"tampered"}])).toThrow("RESPONSE_DIGEST_INVALID");
 });
 it("rejects corrupt stored response shapes before reuse",()=>{
  for(const outputs of [[null],[{...output(1),ordinal:"1"}],[{...output(1),responseSha256:"bad"}],[output(2)]]){
   expect(()=>readMultipartOutputs({ownerReviewMultipartOutputs:outputs})).toThrow("STORED_SEQUENCE_INVALID");
  }
  expect(readMultipartOutputs({ownerReviewMultipartOutputs:[output(1)]})).toEqual([output(1)]);
 });
 it("validates stored manifest commitment before steps",()=>{
  const session=reviewMultipartMetadata(diff);
  expect(()=>verifyMultipartMetadata({ownerReviewMultipart:session},plan)).not.toThrow();
  expect(()=>verifyMultipartMetadata({ownerReviewMultipart:{...session,chunkCount:999}},plan)).toThrow("SESSION_MISMATCH");
 });
});

