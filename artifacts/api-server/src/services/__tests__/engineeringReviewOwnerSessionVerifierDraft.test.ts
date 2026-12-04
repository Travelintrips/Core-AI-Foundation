import { describe, expect, it, vi } from "vitest";
import jwt from "jsonwebtoken";
import {
  ENGINEERING_REVIEW_DRAFT_SCOPE,
  evaluateEngineeringOwnerDraftPreflight,
  type PreflightInput,
} from "../engineeringReviewOwnerDraftPreflight.js";
import {
  createEngineeringOwnerSessionVerifierDraft,
  type EngineeringOwnerSessionDraftOptions,
} from "../engineeringReviewOwnerSessionVerifierDraft.js";

const SECRET = "synthetic-only-owner-session-secret-issue1947-20261204";
const PROJECT = "xssrfshdrtdfupgqwfdw";

function options(): EngineeringOwnerSessionDraftOptions {
  return {
    nodeEnv: "development",
    appEnv: "development",
    devProjectId: PROJECT,
    expectedOwnerId: 1001,
    getServerSessionSecret: () => SECRET,
    loadFreshInternalUser: vi.fn(async () => ({
      id: 1001, role: "owner", accountType: "internal",
      status: "active", mustChangePassword: false,
    })),
  };
}
const goodCookie = () => jwt.sign({sub:1001},SECRET,{algorithm:"HS256",expiresIn:"10m"});

describe("CST-DEV Issue #1947 strict session purpose for Owner engineering — unmounted", () => {
  it("accepts a genuine synthetic HS256 internal_session shape, without creating approval", async () => {
    const o=options(),v=createEngineeringOwnerSessionVerifierDraft(o);
    const r=await v.verifySignedSession(goodCookie());
    expect(r?.subject).toBe(1001);
    expect(r?.expiresAtMs).toBeGreaterThan(Date.now());
    expect(r?.issuedAtMs).toBeLessThanOrEqual(Date.now());
    expect(Object.keys(r??{}).sort()).toEqual(["expiresAtMs","issuedAtMs","subject"]);
    expect(o.loadFreshInternalUser).toHaveBeenCalledWith(1001);
  });

  it("denies purpose-tagged magic_login token using the SAME signing secret", async () => {
    const token=jwt.sign({sub:1001,purpose:"magic_login"},SECRET,{
      algorithm:"HS256",expiresIn:"10m",
    });
    const o=options();
    expect(await createEngineeringOwnerSessionVerifierDraft(o).verifySignedSession(token))
      .toBeNull();
    expect(o.loadFreshInternalUser).not.toHaveBeenCalled();
  });

  it("denies password_reset token using the SAME signing secret", async () => {
    const token=jwt.sign({
      sub:1001,purpose:"password_reset",passwordChangedAt:null,
    },SECRET,{algorithm:"HS256",expiresIn:"15m"});
    const o=options();
    expect(await createEngineeringOwnerSessionVerifierDraft(o).verifySignedSession(token))
      .toBeNull();
    expect(o.loadFreshInternalUser).not.toHaveBeenCalled();
  });

  it("denies token with purpose='session' because existing session has NO purpose", async () => {
    const token=jwt.sign({sub:1001,purpose:"session"},SECRET,{
      algorithm:"HS256",expiresIn:"10m",
    });
    expect(await createEngineeringOwnerSessionVerifierDraft(options()).verifySignedSession(token))
      .toBeNull();
  });

  it("denies extra permission or role claims even if signed", async () => {
    const token=jwt.sign({sub:1001,role:"owner",approved:true},SECRET,{
      algorithm:"HS256",expiresIn:"10m",
    });
    expect(await createEngineeringOwnerSessionVerifierDraft(options()).verifySignedSession(token))
      .toBeNull();
  });

  it("denies the wrong numeric subject", async () => {
    const token=jwt.sign({sub:1002},SECRET,{algorithm:"HS256",expiresIn:"10m"});
    const o=options();
    expect(await createEngineeringOwnerSessionVerifierDraft(o).verifySignedSession(token))
      .toBeNull();
    expect(o.loadFreshInternalUser).not.toHaveBeenCalled();
  });

  it("denies text subject and unsafe numeric subjects", async () => {
    for(const sub of ["1001",Number.MAX_SAFE_INTEGER+2]){
      const token=jwt.sign({sub},SECRET,{algorithm:"HS256",expiresIn:"10m"});
      expect(await createEngineeringOwnerSessionVerifierDraft(options()).verifySignedSession(token))
        .toBeNull();
    }
  });

  it("denies incorrect key and unsupported JWT algorithm", async () => {
    const wrongKey=jwt.sign({sub:1001},"different-signing-secret-test-only",{
      algorithm:"HS256",expiresIn:"10m",
    });
    const hs512=jwt.sign({sub:1001},SECRET,{
      algorithm:"HS512",expiresIn:"10m",
    });
    const verifier=createEngineeringOwnerSessionVerifierDraft(options());
    expect(await verifier.verifySignedSession(wrongKey)).toBeNull();
    expect(await verifier.verifySignedSession(hs512)).toBeNull();
  });

  it("denies JWT without explicit exp and any expired cookie", async () => {
    const noExpiry=jwt.sign({sub:1001},SECRET,{algorithm:"HS256"});
    const expired=jwt.sign({sub:1001,iat:Math.floor(Date.now()/1000)-600},SECRET,{
      algorithm:"HS256",expiresIn:"1s",
    });
    const verifier=createEngineeringOwnerSessionVerifierDraft(options());
    expect(await verifier.verifySignedSession(noExpiry)).toBeNull();
    expect(await verifier.verifySignedSession(expired)).toBeNull();
  });

  it("denies any session older than 20 minutes, despite later exp", async () => {
    const token=jwt.sign({sub:1001,iat:Math.floor(Date.now()/1000)-21*60},SECRET,{
      algorithm:"HS256",expiresIn:"12h",
    });
    expect(await createEngineeringOwnerSessionVerifierDraft(options()).verifySignedSession(token))
      .toBeNull();
  });

  it("denies unusually long-life JWT even when newly issued", async () => {
    const token=jwt.sign({sub:1001},SECRET,{
      algorithm:"HS256",expiresIn:"14h",
    });
    expect(await createEngineeringOwnerSessionVerifierDraft(options()).verifySignedSession(token))
      .toBeNull();
  });

  it("denies a freshly signed cookie for a deactivated Owner", async () => {
    const o=options();
    o.loadFreshInternalUser=vi.fn(async()=>({
      id:1001,role:"owner",status:"inactive",accountType:"internal",
    }));
    expect(await createEngineeringOwnerSessionVerifierDraft(o).verifySignedSession(goodCookie()))
      .toBeNull();
  });

  it("denies manager, admin or external account even when JWT is valid", async () => {
    for(const user of [
      {id:1001,role:"admin",status:"active",accountType:"internal"},
      {id:1001,role:"manager",status:"active",accountType:"internal"},
      {id:1001,role:"owner",status:"active",accountType:"external"},
    ]){
      const o=options();o.loadFreshInternalUser=vi.fn(async()=>user);
      expect(await createEngineeringOwnerSessionVerifierDraft(o).verifySignedSession(goodCookie()))
        .toBeNull();
    }
  });

  it("denies an Owner requiring password change, without resetting passwords", async () => {
    const o=options();
    o.loadFreshInternalUser=vi.fn(async()=>({
      id:1001,role:"owner",status:"active",
      accountType:"internal",mustChangePassword:true,
    }));
    expect(await createEngineeringOwnerSessionVerifierDraft(o).verifySignedSession(goodCookie()))
      .toBeNull();
  });

  it("denies unrecognized environment, project, or missing server-side Owner mapping", async () => {
    const o=options(),token=goodCookie();
    o.nodeEnv="production";
    expect(await createEngineeringOwnerSessionVerifierDraft(o).verifySignedSession(token)).toBeNull();
    o.nodeEnv="development";o.devProjectId="wrong-project";
    expect(await createEngineeringOwnerSessionVerifierDraft(o).verifySignedSession(token)).toBeNull();
    o.devProjectId=PROJECT;o.expectedOwnerId=0;
    expect(await createEngineeringOwnerSessionVerifierDraft(o).verifySignedSession(token)).toBeNull();
  });

  it("rejects missing/short server secret and malformed JWT before DB read", async () => {
    const token=goodCookie(),o=options();
    o.getServerSessionSecret=()=>undefined;
    expect(await createEngineeringOwnerSessionVerifierDraft(o).verifySignedSession(token)).toBeNull();
    o.getServerSessionSecret=()=> "short";
    expect(await createEngineeringOwnerSessionVerifierDraft(o).verifySignedSession(token)).toBeNull();
    o.getServerSessionSecret=()=>SECRET;
    expect(await createEngineeringOwnerSessionVerifierDraft(o).verifySignedSession("abc.def")).toBeNull();
    expect(o.loadFreshInternalUser).not.toHaveBeenCalled();
  });

  it("fails closed when fresh internal user lookup is unavailable", async () => {
    const o=options();
    o.loadFreshInternalUser=vi.fn(async()=>{throw new Error("synthetic_db_down")});
    expect(await createEngineeringOwnerSessionVerifierDraft(o).verifySignedSession(goodCookie()))
      .toBeNull();
  });

  it("contains no method for approval, recording, signing, deployment or dispatch", () => {
    expect(Object.keys(createEngineeringOwnerSessionVerifierDraft(options())).sort())
      .toEqual(["loadCurrentInternalUser","verifySignedSession"]);
  });

  it("fails closed if server-side secret provider throws", async () => {
    const o=options();
    o.getServerSessionSecret=()=>{throw Error("synthetic_secret_store_offline")};
    expect(await createEngineeringOwnerSessionVerifierDraft(o).verifySignedSession(goodCookie()))
      .toBeNull();
  });

  it("integrates with existing draft preflight; purpose tokens cannot open a challenge", async () => {
    const cfg=options();
    const ownerVerifier=createEngineeringOwnerSessionVerifierDraft(cfg);
    function input(cookie: string): PreflightInput {
      return {
        server: {
          nodeEnv:"development",appEnv:"development",
          featureEnabled:"true",
          allowedOrigin:"https://dev.cstlogistic.co.id",
          expectedOwnerId:1001,
          expectedSourceSha:"6581745a9149ef5d6998b9f8ece11c697f5dba9c",
          expectedDesignSha256:"aa89221bcecf25eef5a40a4fe1f964583cc159df3f0650cfb950d555d5cab741",
          protectedJobConflict:false,
        },
        request:{
          method:"POST",origin:"https://dev.cstlogistic.co.id",
          sessionCookie:cookie,scope:ENGINEERING_REVIEW_DRAFT_SCOPE,
        },
        review:{
          reviewerAgent:"cst-engineering-reviewer",
          executorAgent:"gpt02-dev",
          sourceSha:"6581745a9149ef5d6998b9f8ece11c697f5dba9c",
          designSha256:"aa89221bcecf25eef5a40a4fe1f964583cc159df3f0650cfb950d555d5cab741",
          evidenceDigest:"b".repeat(64),
          recommendation:"APPROVED",
        },
      };
    }
    const ports={
      ...ownerVerifier,
      verifyIndependentTechnicalReview:vi.fn(async()=>true),
    };
    const normal=await evaluateEngineeringOwnerDraftPreflight(
      input(goodCookie()),ports,Date.now()
    );
    expect(normal.code).toBe("DRAFT_PREFLIGHT_ELIGIBLE");
    expect(normal.ownerApprovalRecorded).toBe(false);
    expect(normal.implementationAuthorized).toBe(false);
    expect(normal.releaseDecision).toBe("NO_GO");

    for(const special of [
      jwt.sign({sub:1001,purpose:"magic_login"},SECRET,{algorithm:"HS256",expiresIn:"10m"}),
      jwt.sign({sub:1001,purpose:"password_reset",passwordChangedAt:null},SECRET,{
        algorithm:"HS256",expiresIn:"15m",
      }),
    ]){
      const denied=await evaluateEngineeringOwnerDraftPreflight(
        input(special),ports,Date.now()
      );
      expect(denied.code).toBe("OWNER_IDENTITY_NOT_VERIFIED");
      expect(denied.ownerApprovalRecorded).toBe(false);
      expect(denied.implementationAuthorized).toBe(false);
      expect(denied.releaseDecision).toBe("NO_GO");
    }
  });

});
