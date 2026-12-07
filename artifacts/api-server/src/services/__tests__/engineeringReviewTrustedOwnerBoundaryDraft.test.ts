import { describe, expect, it, vi } from "vitest";
import jwt from "jsonwebtoken";
import {
  createTrustedOwnerIntentBoundaryDraft,
  type TrustedOwnerDraftBrowserContext,
  type TrustedOwnerDraftConsume,
  type TrustedOwnerDraftProviders,
  type TrustedReviewDraftConfig,
} from "../engineeringReviewTrustedOwnerBoundaryDraft.js";
import { OWNER_ATOMIC_DRAFT_INTENT } from "../engineeringReviewOwnerAtomicIntentDraft.js";

const SECRET = "synthetic-issue1947-trusted-owner-composition-secret-not-live";
const SOURCE = "6581745a9149ef5d6998b9f8ece11c697f5dba9c";
const DESIGN = "aa89221bcecf25eef5a40a4fe1f964583cc159df3f0650cfb950d555d5cab741";
const PROJECT = "xssrfshdrtdfupgqwfdw";
const ORIGIN = "https://dev.cstlogistic.co.id";

const cookie = (claims: Record<string, unknown> = { sub: 1001 }) =>
  jwt.sign(claims, SECRET, { algorithm: "HS256", expiresIn: "10m" });

function cfg(): TrustedReviewDraftConfig {
  return {
    reviewId: "issue1947-boundary-draft",
    devProjectId: PROJECT,
    server: {
      nodeEnv: "development",
      appEnv: "development",
      featureEnabled: "true",
      allowedOrigin: ORIGIN,
      expectedOwnerId: 1001,
      expectedSourceSha: SOURCE,
      expectedDesignSha256: DESIGN,
      protectedJobConflict: false,
    },
  };
}
type Mutable<T> = { -readonly [K in keyof T]: T[K] };
function providers(): Mutable<TrustedOwnerDraftProviders> {
  return {
    getServerSessionSecret: vi.fn(() => SECRET),
    loadFreshInternalUser: vi.fn(async () => ({
      id: 1001, status: "active", accountType: "internal",
      role: "owner", mustChangePassword: false,
    })),
    loadVerifiedTechnicalReview: vi.fn(async () => ({
      reviewerAgent: "cst-engineering-reviewer",
      executorAgent: "gpt02-dev",
      recommendation: "APPROVED" as const,
      sourceSha: SOURCE, designSha256: DESIGN, evidenceDigest: "b".repeat(64),
    })),
    verifyIndependentTechnicalReview: vi.fn(async () => true),
    verifySessionCsrf: vi.fn(async () => true),
    store: {
      issueReplacingPrevious: vi.fn(async () => "ISSUE_STORED" as const),
      consumeAndAppendIntentOnce: vi.fn(async () => "INTENT_CAPTURED" as const),
    },
  };
}
function browser(token = cookie()): TrustedOwnerDraftBrowserContext {
  return {
    method: "POST",
    origin: ORIGIN,
    sessionCookie: token,
    csrfToken: "synthetic-csrf-not-live",
  };
}
function confirm(token = cookie()): TrustedOwnerDraftConsume {
  return {
    ...browser(token),
    nonce: "a".repeat(48),
    intent: OWNER_ATOMIC_DRAFT_INTENT,
  };
}
function noGo(result: {
  ownerApprovalRecorded: false; implementationAuthorized: false;
  mergePermitted: false; dispatchPermitted: false; releaseDecision: "NO_GO";
}) {
  expect(result.ownerApprovalRecorded).toBe(false);
  expect(result.implementationAuthorized).toBe(false);
  expect(result.mergePermitted).toBe(false);
  expect(result.dispatchPermitted).toBe(false);
  expect(result.releaseDecision).toBe("NO_GO");
}

describe("CST-DEV #1947 trusted Owner intent boundary — UNMOUNTED, synthetic only", () => {
  it("issues only a synthetic nonce with actual session-shaped JWT + server-trusted review", async () => {
    const d=providers(),boundary=createTrustedOwnerIntentBoundaryDraft(cfg(),d);
    const result=await boundary.issue(browser());
    expect(result.code).toBe("DRAFT_NONCE_ISSUED");
    expect(result.nonce).toMatch(/^[0-9a-f]{48}$/);
    expect(d.store.issueReplacingPrevious).toHaveBeenCalledOnce();
    noGo(result);
  });

  it("synthetic confirmation does not record Owner approval, release or dispatch", async () => {
    const d=providers(),boundary=createTrustedOwnerIntentBoundaryDraft(cfg(),d);
    const result=await boundary.consume(confirm());
    expect(result.code).toBe("DRAFT_INTENT_CAPTURED");
    expect(d.store.consumeAndAppendIntentOnce).toHaveBeenCalledOnce();
    noGo(result);
  });

  it("rejects self-reported Owner identity, reviewer, environment and hash fields in request", async () => {
    for (const injected of [
      {ownerId:1001}, {review:{recommendation:"APPROVED"}},
      {server:{featureEnabled:"true"}}, {sourceSha:SOURCE},
      {expectedOwnerId:1001}, {devProjectId:PROJECT},
    ]) {
      const d=providers(),boundary=createTrustedOwnerIntentBoundaryDraft(cfg(),d);
      const result=await boundary.issue({ ...browser(), ...injected });
      expect(result.code).toBe("NOT_ELIGIBLE");
      expect(d.store.issueReplacingPrevious).not.toHaveBeenCalled();
      expect(d.loadVerifiedTechnicalReview).not.toHaveBeenCalled();
      noGo(result);
    }
  });

  it("fails closed on a real technical REVISE review fetched by server", async () => {
    const d=providers();
    d.loadVerifiedTechnicalReview=vi.fn(async () => ({
      reviewerAgent:"cst-engineering-reviewer",executorAgent:"gpt02-dev",
      recommendation:"REVISE" as const,sourceSha:SOURCE,designSha256:DESIGN,evidenceDigest:"b".repeat(64),
    }));
    const boundary=createTrustedOwnerIntentBoundaryDraft(cfg(),d);
    const r=await boundary.issue(browser());
    expect(r.code).toBe("NOT_ELIGIBLE");
    expect(d.store.issueReplacingPrevious).not.toHaveBeenCalled();
    noGo(r);
  });

  it("rejects purpose-tagged magic_login JWT even with the existing shared secret", async () => {
    const d=providers(),boundary=createTrustedOwnerIntentBoundaryDraft(cfg(),d);
    const result=await boundary.issue(browser(cookie({sub:1001,purpose:"magic_login"})));
    expect(result.code).toBe("NOT_ELIGIBLE");
    expect(d.store.issueReplacingPrevious).not.toHaveBeenCalled();
    noGo(result);
  });

  it("rejects purpose-tagged password_reset JWT even when correctly signed", async () => {
    const d=providers(),boundary=createTrustedOwnerIntentBoundaryDraft(cfg(),d);
    const r=await boundary.issue(browser(cookie({
      sub:1001,purpose:"password_reset",passwordChangedAt:null,
    })));
    expect(r.code).toBe("NOT_ELIGIBLE");
    expect(d.store.issueReplacingPrevious).not.toHaveBeenCalled();
  });

  it("rejects missing and invalid Owner cookie, prior to store access", async () => {
    const d=providers(),boundary=createTrustedOwnerIntentBoundaryDraft(cfg(),d);
    expect((await boundary.issue({...browser(),sessionCookie:undefined})).code).toBe("NOT_ELIGIBLE");
    expect((await boundary.issue(browser("not-a-jwt"))).code).toBe("NOT_ELIGIBLE");
    expect(d.store.issueReplacingPrevious).not.toHaveBeenCalled();
  });

  it("rejects another internal user or a demoted Owner", async () => {
    const d=providers(),boundary=createTrustedOwnerIntentBoundaryDraft(cfg(),d);
    expect((await boundary.issue(browser(cookie({sub:1002})))).code).toBe("NOT_ELIGIBLE");
    d.loadFreshInternalUser=vi.fn(async () => ({
      id:1001,status:"active",accountType:"internal",role:"manager",
    }));
    const second=createTrustedOwnerIntentBoundaryDraft(cfg(),d);
    expect((await second.issue(browser())).code).toBe("NOT_ELIGIBLE");
    expect(d.store.issueReplacingPrevious).not.toHaveBeenCalled();
  });

  it("rejects failed independent reviewer verification before nonce write", async () => {
    const d=providers();
    d.verifyIndependentTechnicalReview=vi.fn(async()=>false);
    const result=await createTrustedOwnerIntentBoundaryDraft(cfg(),d).issue(browser());
    expect(result.code).toBe("NOT_ELIGIBLE");
    expect(d.store.issueReplacingPrevious).not.toHaveBeenCalled();
  });

  it("fails closed when server-side review provider is unavailable", async () => {
    const d=providers();
    d.loadVerifiedTechnicalReview=vi.fn(async()=>{throw Error("synthetic-review-ledger-down")});
    expect((await createTrustedOwnerIntentBoundaryDraft(cfg(),d).issue(browser())).code)
      .toBe("NOT_ELIGIBLE");
    expect(d.store.issueReplacingPrevious).not.toHaveBeenCalled();
  });

  it("fails closed when server-side CSRF verification fails or throws", async () => {
    for (const fail of [
      async()=>false,
      async()=>{throw Error("synthetic-csrf-offline")},
    ]) {
      const d=providers();
      d.verifySessionCsrf=vi.fn(fail);
      const r=await createTrustedOwnerIntentBoundaryDraft(cfg(),d).issue(browser());
      expect(r.code).toBe("NOT_ELIGIBLE");
      expect(d.store.issueReplacingPrevious).not.toHaveBeenCalled();
    }
  });

  it("rejects untrusted origin and GET request before store access", async () => {
    const d=providers(),boundary=createTrustedOwnerIntentBoundaryDraft(cfg(),d);
    const wrongOrigin={...browser(),origin:"https://attacker.example"};
    const method={...browser(),method:"GET"};
    expect((await boundary.issue(wrongOrigin)).code).toBe("NOT_ELIGIBLE");
    expect((await boundary.issue(method)).code).toBe("NOT_ELIGIBLE");
    expect(d.store.issueReplacingPrevious).not.toHaveBeenCalled();
  });

  it("rejects disabled DEV feature, wrong project, and protected job conflict", async () => {
    for (const change of [
      (x: ReturnType<typeof cfg>)=>({...x,devProjectId:"not-CST-DEV"}),
      (x: ReturnType<typeof cfg>)=>({...x,server:{...x.server,featureEnabled:"false"}}),
      (x: ReturnType<typeof cfg>)=>({...x,server:{...x.server,protectedJobConflict:true}}),
    ]) {
      const d=providers(),b=createTrustedOwnerIntentBoundaryDraft(change(cfg()),d);
      const result=await b.issue(browser());
      expect(result.code).toBe("NOT_ELIGIBLE");
      expect(d.store.issueReplacingPrevious).not.toHaveBeenCalled();
    }
  });

  it("rejects mismatched immutable design SHA even with an approved mock review", async () => {
    const d=providers();
    const c=cfg(),bad={...c,server:{...c.server,expectedDesignSha256:"a".repeat(64)}};
    expect((await createTrustedOwnerIntentBoundaryDraft(bad,d).issue(browser())).code)
      .toBe("NOT_ELIGIBLE");
    expect(d.store.issueReplacingPrevious).not.toHaveBeenCalled();
  });

  it("refuses a client-supplied fake APPROVED intent and extra body fields", async () => {
    const d=providers(),b=createTrustedOwnerIntentBoundaryDraft(cfg(),d);
    expect((await b.consume({...confirm(),intent:"APPROVE"})).code).toBe("NOT_ELIGIBLE");
    const injected={...confirm(),ownerId:1001};
    expect((await b.consume(injected)).code).toBe("NOT_ELIGIBLE");
    expect(d.store.consumeAndAppendIntentOnce).not.toHaveBeenCalled();
  });

  it("rechecks the technical review on consume; revised review blocks reuse", async () => {
    const d=providers();
    let current:"APPROVED"|"REVISE"="APPROVED";
    d.loadVerifiedTechnicalReview=vi.fn(async()=>({
      reviewerAgent:"cst-engineering-reviewer",executorAgent:"gpt02-dev",
      recommendation:current,sourceSha:SOURCE,designSha256:DESIGN,evidenceDigest:"b".repeat(64),
    }));
    const b=createTrustedOwnerIntentBoundaryDraft(cfg(),d);
    const issued=await b.issue(browser());
    expect(issued.code).toBe("DRAFT_NONCE_ISSUED");
    current="REVISE";
    const consumed=await b.consume(confirm());
    expect(consumed.code).toBe("NOT_ELIGIBLE");
    expect(d.store.consumeAndAppendIntentOnce).not.toHaveBeenCalled();
    noGo(consumed);
  });

  it("snapshot of server config cannot be changed after construction", async () => {
    const d=providers();
    const original=cfg();
    const b=createTrustedOwnerIntentBoundaryDraft(original,d);
    (original.server as {featureEnabled?:string}).featureEnabled="false";
    expect((await b.issue(browser())).code).toBe("DRAFT_NONCE_ISSUED");
    expect(d.store.issueReplacingPrevious).toHaveBeenCalledOnce();
  });

  it("no authority-creating method is exposed", () => {
    const b=createTrustedOwnerIntentBoundaryDraft(cfg(),providers());
    expect(Object.keys(b).sort()).toEqual(["consume","issue"]);
  });
});
