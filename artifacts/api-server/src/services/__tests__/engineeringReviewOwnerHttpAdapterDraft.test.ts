import { describe, expect, it, vi } from "vitest";
import jwt from "jsonwebtoken";
import {
  DRAFT_HTTP_ISSUE_PATH,
  DRAFT_HTTP_CONSUME_PATH,
  createEngineeringReviewOwnerHttpAdapterDraft,
  type DraftHttpBoundary,
  type DraftHttpRequest,
} from "../engineeringReviewOwnerHttpAdapterDraft.js";
import {
  createTrustedOwnerIntentBoundaryDraft,
} from "../engineeringReviewTrustedOwnerBoundaryDraft.js";
import {
  OWNER_ATOMIC_DRAFT_INTENT,
  type AtomicDraftResult,
} from "../engineeringReviewOwnerAtomicIntentDraft.js";

const ORIGIN = "https://dev.cstlogistic.co.id";
const HOST = "dev.cstlogistic.co.id";
const FAKE_COOKIE = ["a".repeat(50),"b".repeat(50),"c".repeat(50)].join(".");
const CSRF = "s".repeat(32);
const NONCE = "a".repeat(48);
const SECRET = "synthetic-owner-http-session-secret-issue1947-not-live";
const SOURCE = "6581745a9149ef5d6998b9f8ece11c697f5dba9c";
const DESIGN = "aa89221bcecf25eef5a40a4fe1f964583cc159df3f0650cfb950d555d5cab741";

function mockBoundary() {
  const issue = vi.fn(async (): Promise<AtomicDraftResult> => ({
    code: "DRAFT_NONCE_ISSUED",
    state: "TEST_ONLY",
    nonce: NONCE,
    expiresAtMs: Date.now() + 90_000,
    ownerIntentCaptured: false,
    ownerApprovalRecorded: false,
    implementationAuthorized: false,
    mergePermitted: false,
    dispatchPermitted: false,
    releaseDecision: "NO_GO",
  }));
  const consume = vi.fn(async (): Promise<AtomicDraftResult> => ({
    code: "DRAFT_INTENT_CAPTURED",
    state: "TEST_ONLY",
    ownerIntentCaptured: true,
    ownerApprovalRecorded: false,
    implementationAuthorized: false,
    mergePermitted: false,
    dispatchPermitted: false,
    releaseDecision: "NO_GO",
  }));
  return { issue, consume };
}

function request(
  body: unknown = {},
  path = DRAFT_HTTP_ISSUE_PATH,
): DraftHttpRequest {
  const length = Buffer.byteLength(JSON.stringify(body), "utf8");
  return {
    method: "POST",
    path, body, rawBodyBytes: length,
    rawHeaders: [
      "Host", HOST,
      "Origin", ORIGIN,
      "Content-Type", "application/json",
      "Content-Length", String(length),
      "Cookie", "theme=dark; internal_session=" + FAKE_COOKIE,
      "X-CST-Owner-CSRF", CSRF,
    ],
  };
}

function setHeader(req: DraftHttpRequest, name: string, value: string): DraftHttpRequest {
  const headers = [...req.rawHeaders];
  const pos = headers.findIndex((x, i) => i % 2 === 0 && x.toLowerCase() === name.toLowerCase());
  if (pos >= 0) headers[pos + 1] = value;
  return { ...req, rawHeaders: headers };
}
function assertNoAuthority(
  response: Awaited<ReturnType<ReturnType<typeof createEngineeringReviewOwnerHttpAdapterDraft>["handle"]>>,
) {
  expect(response.body.ownerApprovalRecorded).toBe(false);
  expect(response.body.implementationAuthorized).toBe(false);
  expect(response.body.mergePermitted).toBe(false);
  expect(response.body.dispatchPermitted).toBe(false);
  expect(response.body.releaseDecision).toBe("NO_GO");
  expect(response.headers["Cache-Control"]).toBe("no-store");
}

describe("Issue #1947 UNMOUNTED Owner HTTP adapter — synthetic input boundary", () => {
  it("passes only signed-cookie-shaped token, origin and CSRF to trusted boundary", async () => {
    const b = mockBoundary();
    const r = await createEngineeringReviewOwnerHttpAdapterDraft(ORIGIN,b).handle(request());
    expect(r.statusCode).toBe(202);
    expect(r.body.code).toBe("DRAFT_NONCE_ISSUED");
    expect(r.body.nonce).toBe(NONCE);
    expect(b.issue).toHaveBeenCalledWith({
      method: "POST", origin: ORIGIN, sessionCookie: FAKE_COOKIE, csrfToken: CSRF,
    });
    assertNoAuthority(r);
  });

  it("accepts only draft intent nonce during consume, never Owner approval", async () => {
    const b = mockBoundary();
    const input = request({nonce:NONCE,intent:OWNER_ATOMIC_DRAFT_INTENT},DRAFT_HTTP_CONSUME_PATH);
    const r = await createEngineeringReviewOwnerHttpAdapterDraft(ORIGIN,b).handle(input);
    expect(r.statusCode).toBe(202);
    expect(r.body.code).toBe("DRAFT_INTENT_CAPTURED");
    expect(r.body.ownerIntentCaptured).toBe(true);
    expect(b.issue).not.toHaveBeenCalled();
    expect(b.consume).toHaveBeenCalledWith({
      method: "POST", origin: ORIGIN, sessionCookie: FAKE_COOKIE,
      csrfToken: CSRF, nonce: NONCE, intent: OWNER_ATOMIC_DRAFT_INTENT,
    });
    assertNoAuthority(r);
  });

  it("denies unknown method and URL paths without invoking boundary", async () => {
    const b = mockBoundary(),adapter=createEngineeringReviewOwnerHttpAdapterDraft(ORIGIN,b);
    expect((await adapter.handle({...request(),method:"GET"})).statusCode).toBe(404);
    expect((await adapter.handle({...request(),path:"/api/gpt02/relock/approve"})).statusCode).toBe(404);
    expect((await adapter.handle({...request(),path:DRAFT_HTTP_ISSUE_PATH+"?override=true"})).statusCode).toBe(404);
    expect(b.issue).not.toHaveBeenCalled();
  });

  it("rejects mismatched Host and Origin even with a trusted cookie", async () => {
    const b=mockBoundary(),a=createEngineeringReviewOwnerHttpAdapterDraft(ORIGIN,b);
    expect((await a.handle(setHeader(request(),"Host","evil.example"))).statusCode).toBe(403);
    expect((await a.handle(setHeader(request(),"Origin","https://evil.example"))).statusCode).toBe(403);
    expect((await a.handle(setHeader(request(),"Origin","https://dev.cstlogistic.co.id/evil"))).statusCode).toBe(403);
    expect(b.issue).not.toHaveBeenCalled();
  });

  it("rejects a non-HTTPS or invalid configured server Origin", async () => {
    const b=mockBoundary();
    expect((await createEngineeringReviewOwnerHttpAdapterDraft("http://"+HOST,b).handle(request())).statusCode).toBe(404);
    expect((await createEngineeringReviewOwnerHttpAdapterDraft(ORIGIN+"/other",b).handle(request())).statusCode).toBe(404);
    expect(b.issue).not.toHaveBeenCalled();
  });

  it("blocks duplicate Host, Origin and Cookie headers regardless of case", async () => {
    const b=mockBoundary(),a=createEngineeringReviewOwnerHttpAdapterDraft(ORIGIN,b);
    for(const [name,val] of [["host",HOST],["origin",ORIGIN],["COOKIE","internal_session="+FAKE_COOKIE]]){
      const x=request();
      expect((await a.handle({...x,rawHeaders:[...x.rawHeaders,name,val]})).statusCode).toBe(400);
    }
    expect(b.issue).not.toHaveBeenCalled();
  });

  it("blocks duplicate session cookies in a single Cookie header", async () => {
    const b=mockBoundary(),a=createEngineeringReviewOwnerHttpAdapterDraft(ORIGIN,b);
    const x=setHeader(request(),"Cookie","internal_session="+FAKE_COOKIE+"; internal_session="+FAKE_COOKIE);
    expect((await a.handle(x)).statusCode).toBe(401);
    expect(b.issue).not.toHaveBeenCalled();
  });

  it("never reads a session token from JSON body when Cookie header is absent", async () => {
    const b=mockBoundary(),a=createEngineeringReviewOwnerHttpAdapterDraft(ORIGIN,b);
    const x=request({internal_session:FAKE_COOKIE});
    const headers=x.rawHeaders.filter((_,i,arr)=>i%2===0 ? arr[i]?.toLowerCase()!=="cookie" : arr[i-1]?.toLowerCase()!=="cookie");
    const r=await a.handle({...x,rawHeaders:headers});
    expect(r.statusCode).toBe(401);
    expect(b.issue).not.toHaveBeenCalled();
  });

  it("blocks Authorization, X-Admin-Key, proxy-authorization and forwarding overrides", async () => {
    const b=mockBoundary(),a=createEngineeringReviewOwnerHttpAdapterDraft(ORIGIN,b);
    for(const name of ["Authorization","x-admin-key","Proxy-Authorization","x-forwarded-host","transfer-encoding","x-original-url"]){
      const x=request();
      expect((await a.handle({...x,rawHeaders:[...x.rawHeaders,name,"evil"]})).statusCode).toBe(400);
    }
    expect(b.issue).not.toHaveBeenCalled();
  });

  it("rejects missing CSRF header and malformed CSRF value", async () => {
    const b=mockBoundary(),a=createEngineeringReviewOwnerHttpAdapterDraft(ORIGIN,b);
    const x=request();
    const rawHeaders=x.rawHeaders.filter((_,i,arr)=>i%2===0 ? arr[i]?.toLowerCase()!=="x-cst-owner-csrf" : arr[i-1]?.toLowerCase()!=="x-cst-owner-csrf");
    expect((await a.handle({...x,rawHeaders})).statusCode).toBe(403);
    expect((await a.handle(setHeader(request(),"X-CST-Owner-CSRF","short"))).statusCode).toBe(403);
    expect(b.issue).not.toHaveBeenCalled();
  });

  it("rejects missing JSON content type and non-standard media type", async () => {
    const b=mockBoundary(),a=createEngineeringReviewOwnerHttpAdapterDraft(ORIGIN,b);
    expect((await a.handle(setHeader(request(),"Content-Type","text/plain"))).statusCode).toBe(400);
    expect((await a.handle(setHeader(request(),"Content-Type","application/x-www-form-urlencoded"))).statusCode).toBe(400);
    expect(b.issue).not.toHaveBeenCalled();
  });

  it("rejects incorrect raw body length, oversized payload and transfer-encoding", async () => {
    const b=mockBoundary(),a=createEngineeringReviewOwnerHttpAdapterDraft(ORIGIN,b);
    expect((await a.handle(setHeader(request(),"Content-Length","2048"))).statusCode).toBe(400);
    expect((await a.handle({...request(),rawBodyBytes:2050})).statusCode).toBe(400);
    expect((await a.handle(setHeader(request(),"Content-Length","5000"))).statusCode).toBe(400);
    expect(b.issue).not.toHaveBeenCalled();
  });

  it("rejects malformed raw-header pairs and line-break injection", async () => {
    const b=mockBoundary(),a=createEngineeringReviewOwnerHttpAdapterDraft(ORIGIN,b);
    expect((await a.handle({...request(),rawHeaders:["Host"]})).statusCode).toBe(400);
    expect((await a.handle({...request(),rawHeaders:[...request().rawHeaders,"Bad:Header","x"]})).statusCode).toBe(400);
    expect((await a.handle(setHeader(request(),"Host",HOST+"\r\nx-admin-key:evil"))).statusCode).toBe(400);
  });

  it("rejects every ASCII HTTP control character, not only CR/LF/NUL", async () => {
    const b = mockBoundary(), adapter = createEngineeringReviewOwnerHttpAdapterDraft(ORIGIN,b);
    for (const injected of ["\u0001", "\u000b", "\t", "\u001f", "\u007f"]) {
      const r = await adapter.handle(setHeader(request(),"Host",HOST+injected));
      expect(r.statusCode).toBe(400);
      expect(r.body.ownerApprovalRecorded).toBe(false);
    }
    expect(b.issue).not.toHaveBeenCalled();
  });

  it("rejects prototype-bearing and array bodies in issue requests", async () => {
    const b=mockBoundary(),a=createEngineeringReviewOwnerHttpAdapterDraft(ORIGIN,b);
    for(const body of [[1,2],null,42,new Date()]){
      expect((await a.handle(request(body))).statusCode).toBe(400);
    }
    expect(b.issue).not.toHaveBeenCalled();
  });

  it("rejects a client-supplied ownerId, server policy, review verdict, hash or JWT in body", async () => {
    const b=mockBoundary(),a=createEngineeringReviewOwnerHttpAdapterDraft(ORIGIN,b);
    for(const key of ["ownerId","server","review","sourceSha","designSha256","internal_session"]){
      expect((await a.handle(request({[key]:"user-supplied"}))).statusCode).toBe(400);
    }
    expect(b.issue).not.toHaveBeenCalled();
  });

  it("rejects consume request with extra fields or wrong intent", async () => {
    const b=mockBoundary(),a=createEngineeringReviewOwnerHttpAdapterDraft(ORIGIN,b);
    for(const body of [
      {nonce:NONCE,intent:"APPROVE"},
      {nonce:NONCE,intent:OWNER_ATOMIC_DRAFT_INTENT,ownerId:1001},
      {nonce:"invalid",intent:OWNER_ATOMIC_DRAFT_INTENT},
      {nonce:NONCE,intent:OWNER_ATOMIC_DRAFT_INTENT,review:{recommendation:"APPROVED"}},
    ]){
      expect((await a.handle(request(body,DRAFT_HTTP_CONSUME_PATH))).statusCode).toBe(400);
    }
    expect(b.consume).not.toHaveBeenCalled();
  });

  it("denies a non-Owner or reviewer REVISE response from downstream boundary", async () => {
    const b=mockBoundary();
    b.issue.mockResolvedValueOnce({
      code:"TECHNICAL_REVIEW_NOT_APPROVED",state:"BLOCKED",
      ownerIntentCaptured:false,ownerApprovalRecorded:false,implementationAuthorized:false,
      mergePermitted:false,dispatchPermitted:false,releaseDecision:"NO_GO",
    });
    const r=await createEngineeringReviewOwnerHttpAdapterDraft(ORIGIN,b).handle(request());
    expect(r.statusCode).toBe(403);
    expect(r.body.code).toBe("DRAFT_NOT_ELIGIBLE");
    assertNoAuthority(r);
  });

  it("refuses backend assertions of approval, merge or dispatch authority", async () => {
    const b=mockBoundary();
    b.issue.mockResolvedValueOnce({
      code:"DRAFT_NONCE_ISSUED",state:"TEST_ONLY",nonce:NONCE,
      expiresAtMs:Date.now()+90000,
      ownerIntentCaptured:false,ownerApprovalRecorded:true as false,
      implementationAuthorized:false,mergePermitted:false,dispatchPermitted:false,
      releaseDecision:"NO_GO",
    });
    const r=await createEngineeringReviewOwnerHttpAdapterDraft(ORIGIN,b).handle(request());
    expect(r.statusCode).toBe(503);
    assertNoAuthority(r);
  });

  it("never returns a success nonce if backend provided malformed or expired nonce", async () => {
    const b=mockBoundary();
    b.issue.mockResolvedValueOnce({
      code:"DRAFT_NONCE_ISSUED",state:"TEST_ONLY",nonce:"not-hex",
      expiresAtMs:Date.now()+90000,
      ownerIntentCaptured:false,ownerApprovalRecorded:false,
      implementationAuthorized:false,mergePermitted:false,dispatchPermitted:false,
      releaseDecision:"NO_GO",
    });
    const r=await createEngineeringReviewOwnerHttpAdapterDraft(ORIGIN,b).handle(request());
    expect(r.statusCode).toBe(503);
    expect(r.body.nonce).toBeUndefined();
    assertNoAuthority(r);
  });

  it("fails closed when trusted boundary throws or is unavailable", async () => {
    const b=mockBoundary();
    b.issue.mockRejectedValueOnce(Error("test-only DB offline"));
    const r=await createEngineeringReviewOwnerHttpAdapterDraft(ORIGIN,b).handle(request());
    expect(r.statusCode).toBe(503);
    expect(JSON.stringify(r)).not.toContain("DB offline");
    assertNoAuthority(r);
  });

  it("rejects an invalid cookie and never authenticates from a machine key", async () => {
    const b=mockBoundary(),a=createEngineeringReviewOwnerHttpAdapterDraft(ORIGIN,b);
    const x=setHeader(request(),"Cookie","internal_session=not-a-jwt");
    expect((await a.handle(x)).statusCode).toBe(401);
    expect(b.issue).not.toHaveBeenCalled();
  });

  it("integrates with actual draft Owner JWT verifier and rejects magic-login tokens", async () => {
    const jwtSecret="synthetic-owner-session-http-issue1947-test";
    const d={
      getServerSessionSecret:()=>jwtSecret,
      loadFreshInternalUser:vi.fn(async()=>({
        id:1001,status:"active",accountType:"internal",role:"owner",mustChangePassword:false,
      })),
      loadVerifiedTechnicalReview:vi.fn(async()=>({
        reviewerAgent:"cst-engineering-reviewer",executorAgent:"gpt02-dev",
        recommendation:"APPROVED" as const,
        sourceSha:SOURCE,designSha256:DESIGN,evidenceDigest:"b".repeat(64),
      })),
      verifyIndependentTechnicalReview:vi.fn(async()=>true),
      verifySessionCsrf:vi.fn(async()=>true),
      store:{
        issueReplacingPrevious:vi.fn(async()=>"ISSUE_STORED" as const),
        consumeAndAppendIntentOnce:vi.fn(async()=>"INTENT_CAPTURED" as const),
      },
    };
    const trust=createTrustedOwnerIntentBoundaryDraft({
      reviewId:"issue1947-http-draft-only",devProjectId:"xssrfshdrtdfupgqwfdw",
      server:{
        nodeEnv:"development",appEnv:"development",featureEnabled:"true",
        allowedOrigin:ORIGIN,expectedOwnerId:1001,
        expectedSourceSha:SOURCE,expectedDesignSha256:DESIGN,protectedJobConflict:false,
      },
    },d);
    const adapter=createEngineeringReviewOwnerHttpAdapterDraft(ORIGIN,trust);
    const token=(claims:Record<string,unknown>)=>jwt.sign(claims,jwtSecret,{algorithm:"HS256",expiresIn:"10m"});
    const realShape=token({sub:1001});
    const accepted=await adapter.handle(setHeader(request(),"Cookie","internal_session="+realShape));
    expect(accepted.statusCode).toBe(202);
    expect(accepted.body.code).toBe("DRAFT_NONCE_ISSUED");
    assertNoAuthority(accepted);
    for(const purpose of ["magic_login","password_reset"]){
      const bad=token({sub:1001,purpose});
      const r=await adapter.handle(setHeader(request(),"Cookie","internal_session="+bad));
      expect(r.statusCode).toBe(403);
      assertNoAuthority(r);
    }
    expect(d.store.issueReplacingPrevious).toHaveBeenCalledOnce();
  });
});
