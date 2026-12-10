import { describe, expect, it } from "vitest";
import {
  REVIEWER_CREDENTIAL_NAME,
  REVIEWER_CREDENTIAL_TTL_MS,
  mayManageReviewerCredential,
  mayIssueReviewerCredential,
  reviewerCredentialExpiry,
} from "../agentRuntimeReviewerCredentialPolicy.js";

const DEV = { APP_ENV: "development", AI_AGENT_RUNTIME_REVIEWER_CREDENTIALS_ENABLED: "true" };
describe("dedicated DEV reviewer credential admission (synthetic, no DB)", () => {
  it("uses a distinct name", () => {
    expect(REVIEWER_CREDENTIAL_NAME).toBe("openclaw-cst-engineering-reviewer-dev");
  });
  it("is off by default", () => {
    expect(mayIssueReviewerCredential("owner", ["model:chat"], { APP_ENV: "dev" })).toBe(false);
  });
  it("permits only owner DEV issuance with the exact model scope", () => {
    expect(mayIssueReviewerCredential("owner", ["model:chat"], DEV)).toBe(true);
  });
  it.each(["admin", "worker", "reviewer", undefined])("denies role %s", (role) => {
    expect(mayIssueReviewerCredential(role, ["model:chat"], DEV)).toBe(false);
  });
  it.each(["prod", "production", undefined])("denies environment %s", (APP_ENV) => {
    expect(mayIssueReviewerCredential("owner", ["model:chat"], { ...DEV, APP_ENV })).toBe(false);
  });
  it("rejects non-exact scopes", () => {
    for (const scopes of [[], ["agent:work"], ["agent:presence"], ["model:chat", "agent:work"], ["model:chat", "model:chat"]]) {
      expect(mayIssueReviewerCredential("owner", scopes, DEV)).toBe(false);
    }
  });
  it("limits expiry to 10 minutes", () => {
    const now = new Date("2026-12-10T08:00:00Z");
    expect(reviewerCredentialExpiry(now).getTime() - now.getTime()).toBe(REVIEWER_CREDENTIAL_TTL_MS);
    expect(REVIEWER_CREDENTIAL_TTL_MS).toBe(600000);
  });
  it("permits owner revocation in DEV even while issuance is disabled", () => {
    expect(mayManageReviewerCredential("owner", { APP_ENV: "dev" })).toBe(true);
    expect(mayManageReviewerCredential("admin", DEV)).toBe(false);
    expect(mayManageReviewerCredential("owner", { APP_ENV: "production" })).toBe(false);
  });
});
