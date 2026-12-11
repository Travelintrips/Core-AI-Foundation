import { afterEach, describe, expect, it } from "vitest";
import {
  allowOpenAiForAuthenticatedService,
  allowIssue1968ReviewerRequestContext,
  canManageIssue1968Reviewer,
  ISSUE1968_REVIEW_TARGET_SHA,
  ISSUE1968_REVIEW_TARGET_PATCH_SHA256,
  ISSUE1968_REVIEW_TARGET_REPO,
  ISSUE1968_REVIEW_TARGET_PR,
  ISSUE1968_REVIEWER_NAME,
} from "../agentRuntimeOpenAiPolicy.js";

const ID = "33333333-3333-4333-8333-333333333333";
function service(overrides: Record<string, unknown> = {}) {
  const now = Date.now();
  return {
    id: ID,
    name: ISSUE1968_REVIEWER_NAME,
    scopes: ["model:chat"],
    createdAt: new Date(now - 60_000),
    expiresAt: new Date(now + 9 * 60_000),
    metadata: {
      source: "owner-issue1968-one-time-issuance",
      environment: "CST-DEV",
      issuedAt: new Date(now - 60_000).toISOString(),
      generationId: ID,
      issue: 1968,
      purpose: "source-only-review",
      reviewerAgent: "cst-engineering-reviewer",
      executorAgent: "gpt02-dev",
      reviewTargetRepo: ISSUE1968_REVIEW_TARGET_REPO,
      reviewTargetPr: ISSUE1968_REVIEW_TARGET_PR,
      reviewTargetSha: ISSUE1968_REVIEW_TARGET_SHA,
      reviewTargetPatchSha256: ISSUE1968_REVIEW_TARGET_PATCH_SHA256,
    },
    ...overrides,
  };
}
describe("Issue #1968 OpenAI reviewer policy", () => {
  it("exposes reviewer management only to the Owner role", () => {
    expect(canManageIssue1968Reviewer("owner")).toBe(true);
    expect(canManageIssue1968Reviewer("admin")).toBe(false);
    expect(canManageIssue1968Reviewer("staff")).toBe(false);
    expect(canManageIssue1968Reviewer(undefined)).toBe(false);
  });
  afterEach(() => {
    delete process.env["APP_ENV"];
    delete process.env["ISSUE1968_REVIEWER_OPENAI_ENABLED"];
    delete process.env["ISSUE1968_REVIEW_TARGET_SHA"];
    delete process.env["ISSUE1968_REVIEWER_APPROVED_SERVICE_ID"];
    delete process.env["ISSUE1968_REVIEWER_APPROVED_GENERATION_ID"];
  });
  function enable() {
    process.env["APP_ENV"] = "development";
    process.env["ISSUE1968_REVIEWER_OPENAI_ENABLED"] = "true";
    process.env["ISSUE1968_REVIEW_TARGET_SHA"] = ISSUE1968_REVIEW_TARGET_SHA;
    process.env["ISSUE1968_REVIEWER_APPROVED_SERVICE_ID"] = ID;
    process.env["ISSUE1968_REVIEWER_APPROVED_GENERATION_ID"] = ID;
  }
  it("is denied by default even when the service has model:chat", () => {
    expect(allowOpenAiForAuthenticatedService(service(), "dedicated-service", "")).toBe(false);
  });
  it("allows only the exact active, approved, short-lived Issue #1968 reviewer", () => {
    enable();
    expect(allowOpenAiForAuthenticatedService(service(), "dedicated-service", "")).toBe(true);
  });
  it("requires approval for the exact current credential generation", () => {
    enable();
    process.env["ISSUE1968_REVIEWER_APPROVED_GENERATION_ID"] = "44444444-4444-4444-8444-444444444444";
    expect(allowOpenAiForAuthenticatedService(service(), "dedicated-service", "")).toBe(false);
    delete process.env["ISSUE1968_REVIEWER_APPROVED_GENERATION_ID"];
    expect(allowOpenAiForAuthenticatedService(service(), "dedicated-service", "")).toBe(false);
  });
  it("accepts a renewed token whose issuance time is newer than the original DB createdAt", () => {
    enable();
    const now = Date.now();
    const renewed = service({
      createdAt: new Date(now - 90 * 24 * 60 * 60_000),
      expiresAt: new Date(now + 9 * 60_000),
      metadata: { ...service().metadata, issuedAt: new Date(now - 60_000).toISOString() },
    });
    expect(allowOpenAiForAuthenticatedService(renewed, "dedicated-service", "")).toBe(true);
  });
  it("binds each reviewer request to the exact target and authenticated generation", () => {
    const credential = service();
    const context = {
      issue: 1968,
      purpose: "source-only-review",
      reviewerAgent: "cst-engineering-reviewer",
      executorAgent: "gpt02-dev",
      reviewTargetRepo: ISSUE1968_REVIEW_TARGET_REPO,
      reviewTargetPr: ISSUE1968_REVIEW_TARGET_PR,
      reviewTargetSha: ISSUE1968_REVIEW_TARGET_SHA,
      reviewTargetPatchSha256: ISSUE1968_REVIEW_TARGET_PATCH_SHA256,
      generationId: ID,
    };
    expect(allowIssue1968ReviewerRequestContext(context, credential)).toBe(true);
    expect(allowIssue1968ReviewerRequestContext({ ...context, generationId: "44444444-4444-4444-8444-444444444444" }, credential)).toBe(false);
    expect(allowIssue1968ReviewerRequestContext({ ...context, reviewTargetSha: "0".repeat(40) }, credential)).toBe(false);
    expect(allowIssue1968ReviewerRequestContext({ ...context, reviewTargetRepo: "Travelintrips/Core-AI-Foundation" }, credential)).toBe(false);
    expect(allowIssue1968ReviewerRequestContext({ ...context, reviewTargetPr: 1984 }, credential)).toBe(false);
    expect(allowIssue1968ReviewerRequestContext({ ...context, extra: true }, credential)).toBe(false);
    expect(allowIssue1968ReviewerRequestContext(context, service({ name: "openclaw-pc-worker-dev" }))).toBe(false);
  });
  it("rejects wrong service ID and wrong name", () => {
    enable();
    expect(allowOpenAiForAuthenticatedService(service({ id: "44444444-4444-4444-8444-444444444444" }), "dedicated-service", "")).toBe(false);
    expect(allowOpenAiForAuthenticatedService(service({ name: "openclaw-pc-worker-dev" }), "dedicated-service", "")).toBe(false);
  });
  it("rejects extra scopes and missing expiry", () => {
    enable();
    expect(allowOpenAiForAuthenticatedService(service({ scopes: ["model:chat", "agent:work"] }), "dedicated-service", "")).toBe(false);
    expect(allowOpenAiForAuthenticatedService(service({ expiresAt: null }), "dedicated-service", "")).toBe(false);
  });
  it("rejects a changed candidate, issue, reviewer, or purpose", () => {
    enable();
    for (const metadata of [
      { ...service().metadata, reviewTargetSha: "0".repeat(40) },
      { ...service().metadata, reviewTargetPatchSha256: "0".repeat(64) },
      { ...service().metadata, reviewTargetRepo: "Travelintrips/Core-AI-Foundation" },
      { ...service().metadata, reviewTargetPr: 1984 },
      { ...service().metadata, issue: 1947 },
      { ...service().metadata, reviewerAgent: "other" },
      { ...service().metadata, purpose: "routine" },
    ]) {
      expect(allowOpenAiForAuthenticatedService(service({ metadata }), "dedicated-service", "")).toBe(false);
    }
  });
  it("rejects disabled flag, non-DEV, missing issuance time, and leases longer than ten minutes", () => {
    enable();
    process.env["ISSUE1968_REVIEWER_OPENAI_ENABLED"] = "false";
    expect(allowOpenAiForAuthenticatedService(service(), "dedicated-service", "")).toBe(false);
    enable();
    process.env["APP_ENV"] = "production";
    expect(allowOpenAiForAuthenticatedService(service(), "dedicated-service", "")).toBe(false);
    enable();
    expect(allowOpenAiForAuthenticatedService(service({ metadata: { ...service().metadata, issuedAt: undefined } }), "dedicated-service", "")).toBe(false);
    enable();
    expect(allowOpenAiForAuthenticatedService(service({ expiresAt: new Date(Date.now() + 11 * 60_000) }), "dedicated-service", "")).toBe(false);
  });
});
