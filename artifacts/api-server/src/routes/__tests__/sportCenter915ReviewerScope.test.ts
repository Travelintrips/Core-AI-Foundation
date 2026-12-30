import { describe, expect, it } from "vitest";
import {
  canPrepareSportCenter915Reviewer,
  SC915_REVIEWER_NAME, SC915_TARGET_REPO, SC915_TARGET_PR,
  SC915_TARGET_SHA, SC915_PATCH_SHA256, SC915_MAX_CALLS,
} from "../sportCenter915ReviewerScope.js";
const now = Date.parse("2026-12-11T08:30:00.000Z");
const id = "11111111-1111-4111-8111-111111111111";
const gen = "22222222-2222-4222-8222-222222222222";
const time = (m: number) => new Date(now + m * 60000);
const service = () => ({
  id, isActive: true, name: SC915_REVIEWER_NAME, scopes: ["model:chat"],
  createdAt: time(-2), expiresAt: time(8),
  metadata: {
    source: "owner-sc915-one-time-issuance", generationId: gen,
    issuedAt: time(-2).toISOString(), issue: 1986,
    environment: "CST-DEV", purpose: "source-only-review",
    reviewerAgent: "cst-engineering-reviewer",
    reviewTargetRepo: SC915_TARGET_REPO, reviewTargetPr: SC915_TARGET_PR,
    reviewTargetSha: SC915_TARGET_SHA, reviewTargetPatchSha256: SC915_PATCH_SHA256,
  },
});
const gate = () => ({ appEnv: "development", approvalMode: "dedicated-service",
  issue1986Enabled: true, routineOpenAiEnabled: false,
  approvedServiceId: id, approvedGenerationId: gen,
  ownerApprovedTargetSha: SC915_TARGET_SHA,
  ownerApprovedPatchSha256: SC915_PATCH_SHA256 });
const allow = (s: unknown = service(), g = gate(), at = now) => canPrepareSportCenter915Reviewer(s,g,at);

describe("Issue #1986 SC915 reviewer scope — source-only, never an issuance route", () => {
  it("pins exactly 4 maximum calls and accepts only fully authenticated mock claims", () => {
    expect(SC915_MAX_CALLS).toBe(4);
    expect(allow()).toBe(true);
  });
  it("rejects disabled policy or accidental routine OpenAI use", () => {
    expect(allow(service(),{...gate(),issue1986Enabled:false})).toBe(false);
    expect(allow(service(),{...gate(),approvalMode:"disabled"})).toBe(false);
    expect(allow(service(),{...gate(),routineOpenAiEnabled:true})).toBe(false);
  });
  it("rejects wrong environment", () => expect(allow(service(),{...gate(),appEnv:"production"})).toBe(false));
  it("rejects unrelated issue1968 reviewer service identity and worker scopes", () => {
    expect(allow({...service(),name:"openclaw-issue1968-reviewer-dev"})).toBe(false);
    expect(allow({...service(),scopes:["agent:work"]})).toBe(false);
    expect(allow({...service(),scopes:["model:chat","agent:work"]})).toBe(false);
  });
  it("rejects revoked or unverified token-row activity", () => {
    expect(allow({...service(),isActive:false})).toBe(false);
    expect(allow({...service(),isActive:undefined})).toBe(false);
    expect(allow({...service(),isActive:"true"})).toBe(false);
  });
  it("rejects unapproved service ID and generation", () => {
    expect(allow({...service(),id:gen})).toBe(false);
    expect(allow(service(),{...gate(),approvedGenerationId:id})).toBe(false);
    expect(allow({...service(),metadata:{...service().metadata,generationId:id}})).toBe(false);
  });
  it("rejects wrong repository or PR", () => {
    expect(allow({...service(),metadata:{...service().metadata,reviewTargetRepo:"Travelintrips/AI-Task-Hub"}})).toBe(false);
    expect(allow({...service(),metadata:{...service().metadata,reviewTargetPr:360}})).toBe(false);
  });
  it("rejects stale or mismatched SHA and patch hash, including changed Owner pin", () => {
    expect(allow({...service(),metadata:{...service().metadata,reviewTargetSha:"a".repeat(40)}})).toBe(false);
    expect(allow({...service(),metadata:{...service().metadata,reviewTargetPatchSha256:"b".repeat(64)}})).toBe(false);
    expect(allow(service(),{...gate(),ownerApprovedTargetSha:"c".repeat(40)})).toBe(false);
    expect(allow(service(),{...gate(),ownerApprovedPatchSha256:"d".repeat(64)})).toBe(false);
  });
  it("rejects excessive lease, expired credentials and future issuance", () => {
    expect(allow({...service(),expiresAt:time(9)})).toBe(false);
    expect(allow({...service(),expiresAt:time(-1)})).toBe(false);
    expect(allow({...service(),metadata:{...service().metadata,issuedAt:time(1).toISOString()}})).toBe(false);
    expect(allow({...service(),createdAt:time(1)})).toBe(false);
  });
  it("rejects incorrect issuance source, issue, purpose or reviewer", () => {
    for(const [key,value] of [["source","owner-issue1968-one-time-issuance"],["issue",1968],["purpose","deployment"],["reviewerAgent","unknown"]] as const){
      expect(allow({...service(),metadata:{...service().metadata,[key]:value}})).toBe(false);
    }
  });
  it("rejects missing, invalid or client-supplied pseudo-identity", () => {
    expect(allow(null)).toBe(false);
    expect(allow({...service(),id:"not-a-uuid"})).toBe(false);
    expect(allow({...service(),metadata:{...service().metadata,generationId:"bad"}})).toBe(false);
    expect(allow({...service(),metadata:null})).toBe(false);
  });
});