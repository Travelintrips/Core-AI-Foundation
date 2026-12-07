/** CST-DEV Issue1947 P1: synthetic loopback HTTP + dedicated PG17 scoped Owner reader.
 * Requires disposable localhost PG17 and synthetic reviewer key. NEVER a real Owner approval.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { readFileSync } from "node:fs";
import express from "express";
import cookieParser from "cookie-parser";
import { request as httpRequest, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { stage2ReviewerSigningBytes } from "../engineeringStage2ReviewAttestation.js";
import type { ReviewEvidence } from "../engineeringStage2DesignOtpCore.js";
import { loadScopedStage2DesignOwner } from "../engineeringStage2DesignScopedOwnerRead.js";

const enabled=process.env["CST_STAGE2_PG17_DISPOSABLE"]==="true";
const port=Number(process.env["CST_STAGE2_PG17_PORT"]??"");
const suite=enabled && Number.isInteger(port) && port>=1024 && port<=65535
  ? describe : describe.skip;
// Disposable synthetic trust anchor. The production code's source-pinned trust
// anchor remains unprovisioned and cannot be changed by environment variables.
const reviewerTestTrust=vi.hoisted(()=>({
  spkiPin:"",principal:"synthetic-reviewer-qa",revoked:false,nowMs:0,
}));
vi.mock("../engineeringStage2ReviewAttestation.js",async importOriginal=>{
  const original=await importOriginal<
    typeof import("../engineeringStage2ReviewAttestation.js")>();
  return {...original,
    verifyStage2ReviewerAttestation:(
      evidence:Parameters<typeof original.verifyStage2ReviewerAttestation>[0],
      attestation:Parameters<typeof original.verifyStage2ReviewerAttestation>[1],
    )=>original.verifyStage2ReviewerAttestationAgainstTrustedPin(
      evidence,attestation,{
        spkiSha256:reviewerTestTrust.spkiPin,
        principal:reviewerTestTrust.principal,
        revoked:reviewerTestTrust.revoked,
      },reviewerTestTrust.nowMs || Date.now()),
  };
});
const ORIGIN="https://dev-ai-task.cstlogistic.co.id";
const HOST="dev-ai-task.cstlogistic.co.id";
const ROUTE="/api/engineering-stage2-p1-review";
const COOKIE="a".repeat(24)+"."+"b".repeat(36)+"."+"c".repeat(48);
const evidence:ReviewEvidence={
  reviewId:"issue1947-p1-terminal-e2e-design-20261206",
  project:"xssrfshdrtdfupgqwfdw",environment:"development",
  sourceSha:"2e3ce873c919f01cd13db8ea1a1b813733926383",
  manifestSha256:"f8a50236abd8db83a69e45c8c8f264259ea37f27b835bd8b07c0464394ea8172",
  reviewerReportSha256:"b".repeat(64),
  reviewerRunId:"synthetic-reviewer-20261206",
  reviewerVerdict:"APPROVED",
};

// Prevent all connections to the configured real pooler. Replace the production
// driver constructor ONLY in this synthetic test with a fixed loopback role.
vi.mock("@workspace/db/pg",async importOriginal=>{
  const original=await importOriginal<typeof import("@workspace/db/pg")>();
  const PgPool=original.Pool;
  class IsolatedPgPool extends PgPool {
    constructor(_productionConfig:unknown){
      if(process.env["CST_STAGE2_PG17_DISPOSABLE"]!=="true")
        throw new Error("TEST_PG17_FLAG_REQUIRED");
      super({
        host:"127.0.0.1",
        port:Number(process.env["CST_STAGE2_PG17_PORT"]),
        user:"engineering_stage2_design_dev_login",
        database:"postgres",
        max:1,connectionTimeoutMillis:2000,idleTimeoutMillis:1500,
        ssl:false,
      });
    }
  }
  return {...original,Pool:IsolatedPgPool};
});
const envKeys=[
  "APP_ENV","NODE_ENV","ENGINEERING_STAGE2_DESIGN_ENABLED",
  "ENGINEERING_STAGE2_DESIGN_PROJECT","ENGINEERING_STAGE2_DESIGN_INTERNAL_OWNER_ID",
  "ENGINEERING_STAGE2_DESIGN_SOURCE_SHA","ENGINEERING_STAGE2_DESIGN_MANIFEST_SHA256",
  "ENGINEERING_STAGE2_DESIGN_REVIEW_SHA256","ENGINEERING_STAGE2_DESIGN_REVIEW_RUN_ID",
  "ENGINEERING_STAGE2_DESIGN_REVIEW_VERDICT","ENGINEERING_STAGE2_DESIGN_REVIEW_REPORT_URL",
  "ENGINEERING_STAGE2_DESIGN_PEPPER","ENGINEERING_STAGE2_DESIGN_CA_PATH",
  "ENGINEERING_STAGE2_DESIGN_CA_SHA256","ENGINEERING_STAGE2_DESIGN_DB_URL",
  "ENGINEERING_STAGE2_DESIGN_REVIEWER_PUBLIC_KEY_PEM",
  "ENGINEERING_STAGE2_DESIGN_REVIEWER_PUBLIC_KEY_SHA256",
  "ENGINEERING_STAGE2_DESIGN_REVIEWER_SIGNATURE_B64URL",
  "ENGINEERING_STAGE2_DESIGN_REVIEWER_PRINCIPAL",
  "ENGINEERING_STAGE2_DESIGN_REVIEWED_AT_UTC",
  "ENGINEERING_STAGE2_DESIGN_REVIEW_EXPIRES_AT_UTC",
];
suite("Stage2 P1 signed reviewer + Owner authenticated synthetic HTTP on real disposable PG17",()=>{
  let server:Server;
  let url="";
  let otp="";
  let csrf="";
  let challengeId="";
  let pauseOneOwnerLookup=false;
  let ownerLookupEntered:(()=>void)|null=null;
  let resumeOwnerLookup:(()=>void)|null=null;
  const original=Object.fromEntries(envKeys.map(k=>[k,process.env[k]]));
  beforeAll(async()=>{
    if(process.env["CST_STAGE2_PG17_DISPOSABLE"]!=="true")
      throw Error("REAL_DB_DENIED");
    const ca=process.env["CST_STAGE2_PG17_SYNTHETIC_CA_PATH"];
    if(!ca || !ca.includes("cst-stage2-coexist-pg17-"))
      throw Error("SYNTHETIC_CA_REQUIRED");
    const {publicKey,privateKey}=generateKeyPairSync("ed25519");
    const spki=publicKey.export({type:"spki",format:"der"});
    const pem=publicKey.export({type:"spki",format:"pem"}).toString();
    const claim={
      reviewerPrincipal:reviewerTestTrust.principal,
      reviewedAtUtc:new Date(Date.now()-60_000).toISOString(),
      expiresAtUtc:new Date(Date.now()+3_600_000).toISOString(),
    };
    const signature=sign(null,stage2ReviewerSigningBytes(evidence,claim),privateKey).toString("base64url");
    reviewerTestTrust.spkiPin=createHash("sha256").update(spki).digest("hex");
    Object.assign(process.env,{
      APP_ENV:"development",NODE_ENV:"development",
      ENGINEERING_STAGE2_DESIGN_ENABLED:"true",
      ENGINEERING_STAGE2_DESIGN_PROJECT:"xssrfshdrtdfupgqwfdw",
      ENGINEERING_STAGE2_DESIGN_INTERNAL_OWNER_ID:"27",
      ENGINEERING_STAGE2_DESIGN_SOURCE_SHA:evidence.sourceSha,
      ENGINEERING_STAGE2_DESIGN_MANIFEST_SHA256:evidence.manifestSha256,
      ENGINEERING_STAGE2_DESIGN_REVIEW_SHA256:evidence.reviewerReportSha256,
      ENGINEERING_STAGE2_DESIGN_REVIEW_RUN_ID:evidence.reviewerRunId,
      ENGINEERING_STAGE2_DESIGN_REVIEW_VERDICT:evidence.reviewerVerdict,
      ENGINEERING_STAGE2_DESIGN_REVIEW_REPORT_URL:
        "https://github.com/Travelintrips/Core-AI-Foundation/issues/1947#issuecomment-7444025115",
      ENGINEERING_STAGE2_DESIGN_PEPPER:Buffer.alloc(32,66).toString("base64url"),
      ENGINEERING_STAGE2_DESIGN_CA_PATH:ca,
      ENGINEERING_STAGE2_DESIGN_CA_SHA256:
        createHash("sha256").update(readFileSync(ca)).digest("hex"),
      ENGINEERING_STAGE2_DESIGN_DB_URL:
        "postgresql://engineering_stage2_design_dev_login.xssrfshdrtdfupgqwfdw:fake-test-only@aws-1-ap-southeast-2.pooler.supabase.com:5432/postgres",
      ENGINEERING_STAGE2_DESIGN_REVIEWER_PUBLIC_KEY_PEM:pem,
      ENGINEERING_STAGE2_DESIGN_REVIEWER_PUBLIC_KEY_SHA256:
        createHash("sha256").update(spki).digest("hex"),
      ENGINEERING_STAGE2_DESIGN_REVIEWER_SIGNATURE_B64URL:signature,
      ENGINEERING_STAGE2_DESIGN_REVIEWER_PRINCIPAL:claim.reviewerPrincipal,
      ENGINEERING_STAGE2_DESIGN_REVIEWED_AT_UTC:claim.reviewedAtUtc,
      ENGINEERING_STAGE2_DESIGN_REVIEW_EXPIRES_AT_UTC:claim.expiresAtUtc,
    });
    const {createEngineeringStage2DesignHttpRouter} =
      await import("../../routes/engineering-stage2-design-http.js");
    const app=express();
    app.set("trust proxy","loopback");
    app.use(express.json({limit:"8kb",strict:true}));
    app.use(cookieParser());
    app.use(ROUTE,createEngineeringStage2DesignHttpRouter({
      verifyInternalCookie:(token,id)=>token===COOKIE&&id===27?27:null,
      lookupOwnerById:async(p,id)=>{
        if(pauseOneOwnerLookup){
          pauseOneOwnerLookup=false;
          await new Promise<void>(resume=>{
            resumeOwnerLookup=resume;
            ownerLookupEntered?.();
          });
        }
        return loadScopedStage2DesignOwner(p,{id});
      },
      lookupOwnerByEmail:(p,email)=>loadScopedStage2DesignOwner(p,{email}),
      deliverOtp:async message=>{
        expect(message.to).toBe("owner@example.test");
        const match=message.text.match(/(\d{8})/);
        expect(match).not.toBeNull();
        otp=match![1];
        return {ok:true};
      },
    }));
    app.use((_req,res)=>res.status(404).json({error:"NOT_FOUND"}));
    server=await new Promise<Server>((resolve,reject)=>{
      const s=app.listen(0,"127.0.0.1",()=>resolve(s));
      s.once("error",reject);
    });
    const bound=server.address() as AddressInfo;
    url="http://127.0.0.1:"+bound.port+ROUTE;
  },15000);
  afterAll(async()=>{
    reviewerTestTrust.spkiPin="";
    reviewerTestTrust.revoked=false;
    reviewerTestTrust.nowMs=0;
    if(server)await new Promise<void>((resolve,reject)=>
      server.close(err=>err?reject(err):resolve()));
    for(const k of envKeys){
      if(original[k]===undefined)delete process.env[k];
      else process.env[k]=original[k];
    }
  });
  async function request(path:string,body?:unknown,options:{
    cookie?:string;origin?:string;csrf?:string,
  }={}) {
    const headers:Record<string,string>={
      "Host":HOST,
      "X-Forwarded-Proto":"https",
      "Cookie":"internal_session="+(options.cookie??COOKIE),
    };
    if(body!==undefined){
      headers["Origin"]=options.origin??ORIGIN;
      headers["Content-Type"]="application/json";
      if(options.csrf!==undefined)headers["x-cst-owner-csrf"]=options.csrf;
    }
    const payload=body===undefined?undefined:JSON.stringify(body);
    if(payload!==undefined)headers["Content-Length"]=String(Buffer.byteLength(payload));
    // Unlike Node fetch, node:http preserves the proxy Host header.
    // This is a synthetic localhost-only request, not remote network access.
    const address=new URL(url+path);
    return await new Promise<{status:number;body:Record<string,unknown>}>((resolve,reject)=>{
      const req=httpRequest({
        hostname:"127.0.0.1",port:Number(address.port),
        path:address.pathname,method:payload===undefined?"GET":"POST",headers,
      },res=>{
        const parts:Buffer[]=[];
        res.on("data",(chunk:Buffer)=>parts.push(chunk));
        res.on("end",()=>{
          try {
            const parsed=JSON.parse(Buffer.concat(parts).toString("utf8")) as Record<string,unknown>;
            resolve({status:res.statusCode??0,body:parsed});
          } catch(error){reject(error)}
        });
        res.on("error",reject);
      });
      req.on("error",reject);
      if(payload!==undefined)req.write(payload);
      req.end();
    });
  }
  it("rejects the HTTP reviewer identity if the trusted anchor is missing",async()=>{
    const saved=reviewerTestTrust.spkiPin;
    reviewerTestTrust.spkiPin="";
    try {
      const {createEngineeringStage2DesignHttpRouter} =
        await import("../../routes/engineering-stage2-design-http.js");
      expect(()=>createEngineeringStage2DesignHttpRouter({
        verifyInternalCookie:()=>null,
        lookupOwnerById:async()=>null,
        lookupOwnerByEmail:async()=>null,
        deliverOtp:async()=>({ok:false}),
      })).toThrow("CST_DEV_STAGE2_REVIEWER_SIGNATURE_NOT_VERIFIED");
    } finally {
      reviewerTestTrust.spkiPin=saved;
    }
  });
  it("denies requests after independent reviewer revocation, without restarting server",async()=>{
    reviewerTestTrust.revoked=true;
    try {
      const result=await request("/summary");
      expect(result.status).toBe(503);
      expect(result.body.error).toBe("STAGE2_REVIEWER_EVIDENCE_NOT_CURRENT");
    } finally { reviewerTestTrust.revoked=false; }
  });
  it("denies review expiry during an existing server session",async()=>{
    reviewerTestTrust.nowMs=Date.now()+31*24*60*60_000;
    try {
      const result=await request("/summary");
      expect(result.status).toBe(503);
      expect(result.body.error).toBe("STAGE2_REVIEWER_EVIDENCE_NOT_CURRENT");
    } finally { reviewerTestTrust.nowMs=0; }
  });
  it("refuses anonymous/mismatched Owner cookie, never treats it as approval",async()=>{
    const denied=await request("/summary",undefined,{cookie:"q".repeat(30)+"."+"a".repeat(30)+"."+"b".repeat(30)});
    expect(denied.status).toBe(403);
  });
  it("retrieves the real Stage2 scoped Owner through localhost HTTP & a synthetic cookie verifier",async()=>{
    const ok=await request("/summary");
    expect(ok.status).toBe(200);
    expect(ok.body.sourceSha).toBe(evidence.sourceSha);
    expect(ok.body.reviewId).toBe(evidence.reviewId);
    expect(ok.body.ownerApprovalRecorded).toBe(false);
    expect(ok.body.implementationAuthorized).toBe(false);
    expect(ok.body.csrf).toMatch(/^[a-f0-9]{64}$/);
    csrf=ok.body.csrf as string;
  });
  it("fails closed when reviewer expires during asynchronous Owner lookup",async()=>{
    let markEntered!:()=>void;
    const entered=new Promise<void>(resolve=>{markEntered=resolve});
    ownerLookupEntered=markEntered;
    pauseOneOwnerLookup=true;
    const pending=request("/issue",{decision:"APPROVED_DESIGN_ONLY"},{csrf});
    await entered;
    reviewerTestTrust.nowMs=Date.now()+31*24*60*60_000;
    try {
      resumeOwnerLookup?.();
      const result=await pending;
      expect(result.status).toBe(503);
      expect(result.body.error).toBe("STAGE2_REVIEWER_EVIDENCE_NOT_CURRENT");
    } finally {
      reviewerTestTrust.nowMs=0;
      ownerLookupEntered=null;
      resumeOwnerLookup=null;
      pauseOneOwnerLookup=false;
    }
  });
  it("refuses forged Origin and invalid CSRF before sending synthetic OTP",async()=>{
    const badOrigin=await request("/issue",{decision:"APPROVED_DESIGN_ONLY"},{origin:"https://evil.invalid",csrf});
    expect([403,404]).toContain(badOrigin.status);
    const badCsrf=await request("/issue",{decision:"APPROVED_DESIGN_ONLY"},{csrf:"a".repeat(64)});
    expect(badCsrf.status).toBe(403);
  });
  it("issues, confirms once, reads back HMAC receipt, rejects replay with real Stage2 PG17",async()=>{
    const issued=await request("/issue",{decision:"APPROVED_DESIGN_ONLY"},{csrf});
    expect(issued.status).toBe(202);
    expect(issued.body.code).toBe("OTP_SENT");
    challengeId=issued.body.challengeId as string;
    expect(challengeId).toMatch(/^[0-9a-f-]{36}$/);
    expect(otp).toMatch(/^[0-9]{8}$/);
    const confirmed=await request("/confirm",{challengeId,decision:"APPROVED_DESIGN_ONLY",otp},{csrf});
    expect(confirmed.status).toBe(200);
    expect(confirmed.body.code).toBe("RECEIPT_RECORDED");
    expect(confirmed.body.implementationAuthorized).toBe(false);
    expect(confirmed.body.mergePermitted).toBe(false);
    const readback=await request("/readback",{challengeId},{csrf});
    expect(readback.status).toBe(200);
    expect(readback.body.code).toBe("RECEIPT_FOUND");
    expect(readback.body.receiptId).toBe(confirmed.body.receiptId);
    expect(readback.body.receiptSha256).toBe(confirmed.body.receiptSha256);
    const replay=await request("/confirm",{challengeId,decision:"APPROVED_DESIGN_ONLY",otp},{csrf});
    expect(replay.status).toBe(409);
    expect(replay.body.code).toBe("EXPIRED_OR_REPLAYED");
  });
});
