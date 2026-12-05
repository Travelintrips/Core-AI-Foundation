/**
 * CST-DEV Issue1947: HTTP + real OTP core + real restricted PG17 store QA.
 * This fixture runs in the existing network-none PostgreSQL namespace only.
 * No live Owner identity, SMTP message, Supabase DSN or external database.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import express from "express";
import cookieParser from "cookie-parser";
import jwt from "jsonwebtoken";
import supertest from "supertest";
import { qaRouterPool } from "@workspace/db/pg";
import { createEngineeringOwnerOtpHttpRouter } from "../../../src/routes/engineering-owner-otp-http.js";
import { verifyEngineeringOwnerCookie } from "../../../src/services/engineeringOwnerOtpStrictCookie.js";
import { loadScopedOtpOwner } from "../../../src/services/engineeringOwnerOtpScopedOwnerRead.js";

const PROJECT="xssrfshdrtdfupgqwfdw";
const HOST="dev-ai-task.cstlogistic.co.id";
const ORIGIN="https://"+HOST;
const ROOT="/tmp/cst-otp-pg17-socket";
const ownerId=1;
const dummySource="a".repeat(40);
let stage="BOOT";
let fakeOtp:string|null=null;
let fakeDeliveryCount=0;

function gate(){
  if(process.env.GITHUB_ACTIONS!=="true" ||
     process.env.CST_OWNER_OTP_SYNTHETIC_HTTP_QA!=="true" ||
     process.env.CST_OWNER_OTP_PG17_SOCKET!==ROOT ||
     !existsSync(join(ROOT,".s.PGSQL.5432"))){
    throw new Error("CST_OTP_HTTP_E2E_ISOLATED_SCOPE_REQUIRED");
  }
  const ca=join(process.cwd(),
    "artifacts/api-server/scripts/security/engineering-owner-otp-qa/fixtures/supabase-root-2021-public.pem");
  assert.ok(existsSync(ca));
  const secret="cst-issue1947-synthetic-owner-session-secret-"+("x".repeat(64));
  const pepper=Buffer.alloc(32,0x5a).toString("base64url");
  const caHash="700723581420dd1ac98fd7e9ac529f0ef210eadcaf87fc868a3ad7d114c2f3b7";
  Object.assign(process.env,{
    APP_ENV:"development",NODE_ENV:"development",
    ENGINEERING_OWNER_OTP_ENABLED:"true",ENGINEERING_OWNER_OTP_PROJECT:PROJECT,
    ENGINEERING_OWNER_OTP_INTERNAL_OWNER_ID:String(ownerId),
    ENGINEERING_OWNER_OTP_SOURCE_SHA:dummySource,
    ENGINEERING_OWNER_OTP_MANIFEST_SHA256:"b".repeat(64),
    ENGINEERING_OWNER_OTP_REVIEW_SHA256:"c".repeat(64),
    ENGINEERING_OWNER_OTP_REVIEW_RUN_ID:"offline-pg17-http-synthetic",
    ENGINEERING_OWNER_OTP_REVIEW_VERDICT:"APPROVED",
    ENGINEERING_OWNER_OTP_REVIEW_REPORT_URL:
      "https://github.com/Travelintrips/Core-AI-Foundation/blob/"+
      dummySource+"/docs/synthetic-evidence.md",
    ENGINEERING_OWNER_OTP_PEPPER:pepper,
    ENGINEERING_OWNER_OTP_CA_PATH:ca,
    ENGINEERING_OWNER_OTP_CA_SHA256:caHash,
    // This DSN is used ONLY for the router's config validation; the separate
    // compile-time test adapter ignores it and connects via local UNIX socket.
    ENGINEERING_OWNER_OTP_DB_URL:
      "postgresql://engineering_owner_otp_dev_login."+PROJECT+
      ":not-a-real-password@aws-1-ap-southeast-2.pooler.supabase.com:5432/postgres",
  });
  return {secret};
}

function checkNoGo(body:any){
  assert.equal(body?.releaseDecision,"NO_GO");
  assert.equal(body?.implementationAuthorized,false);
  assert.equal(body?.mergePermitted,false);
  assert.equal(body?.deployPermitted,false);
  assert.equal(body?.dispatchPermitted,false);
}

async function main(){
  const {secret}=gate();
  const cookie=jwt.sign({sub:ownerId},secret,{algorithm:"HS256",expiresIn:"30m"});
  assert.equal(verifyEngineeringOwnerCookie(cookie,ownerId,secret),ownerId);
  const sessionCookie="internal_session="+cookie;

  // The actual factory constructs the shared OTP core and PG store. In this
  // QA ONLY, the compile-time @workspace/db/pg alias hard-routes its one pool
  // to the restricted-role socket. No production source receives an override.
  stage="START_HTTP_ROUTER";
  const router=createEngineeringOwnerOtpHttpRouter({
    verifyInternalCookie:(token,id)=>verifyEngineeringOwnerCookie(token,id,secret),
    lookupOwnerById:(pool,id)=>loadScopedOtpOwner(pool,{id}),
    lookupOwnerByEmail:(pool,email)=>loadScopedOtpOwner(pool,{email}),
    deliverOtp:async message=>{
      assert.equal(message.to,"owner@example.test");
      const match=message.text.match(/:\s*([0-9]{8})\./);
      assert.ok(match,"synthetic memory mail must contain 8 digit OTP");
      fakeOtp=match[1];
      fakeDeliveryCount++;
      return {ok:true};
    },
  });
  const app=express();
  app.disable("x-powered-by");
  app.set("trust proxy","loopback");
  app.use(express.json({limit:"8kb",strict:true}));
  app.use(cookieParser());
  app.use("/api/engineering-owner-review",router);

  const route="/api/engineering-owner-review";
  const get=(path:string)=>supertest(app).get(route+path)
    .set("Host",HOST).set("X-Forwarded-Proto","https");
  const post=(path:string)=>supertest(app).post(route+path)
    .set("Host",HOST).set("X-Forwarded-Proto","https")
    .set("Origin",ORIGIN).set("Content-Type","application/json");

  stage="AUTH_NEGATIVES";
  const unauth=await get("/summary");
  assert.equal(unauth.status,403);
  assert.equal(unauth.body.error,"VERIFIED_OWNER_REQUIRED");
  const wrongHost=await supertest(app).get(route+"/summary")
    .set("Host","wrong.example.invalid")
    .set("X-Forwarded-Proto","https").set("Cookie",sessionCookie);
  assert.equal(wrongHost.status,404);
  const duplicate=await get("/summary")
    .set("Cookie",sessionCookie+"; "+sessionCookie);
  assert.equal(duplicate.status,401);
  assert.equal(duplicate.body.error,"OWNER_SESSION_AMBIGUOUS");
  const both=await get("/summary")
    .set("Cookie",sessionCookie)
    .set("Authorization","Bearer "+("A".repeat(60)));
  assert.equal(both.status,403);
  console.log("CST_DEV_SYNTHETIC_HTTP_HOST_AND_OWNER_AUTH_DENIAL_PASS");

  stage="OWNER_SUMMARY";
  const summary=await get("/summary").set("Cookie",sessionCookie);
  assert.equal(summary.status,200);
  assert.equal(summary.headers["cache-control"],"private, no-store");
  assert.equal(summary.body.sourceSha,dummySource);
  assert.equal(summary.body.implementationAuthorized,false);
  assert.equal(summary.body.mergePermitted,false);
  assert.equal(summary.body.deployPermitted,false);
  assert.match(summary.body.csrf,/^[0-9a-f]{64}$/);
  const csrf=summary.body.csrf;
  console.log("CST_DEV_SYNTHETIC_HTTP_OWNER_SUMMARY_CSRF_PASS");

  stage="ORIGIN_CSRF_NEGATIVES";
  const badOrigin=await supertest(app).post(route+"/issue")
    .set("Host",HOST).set("X-Forwarded-Proto","https")
    .set("Cookie",sessionCookie).set("Content-Type","application/json")
    .set("x-cst-owner-csrf",csrf)
    .send({decision:"REJECTED"});
  assert.equal(badOrigin.status,404);
  const badCsrf=await post("/issue").set("Cookie",sessionCookie)
    .set("x-cst-owner-csrf","0".repeat(64))
    .send({decision:"APPROVED_DESIGN_ONLY"});
  assert.equal(badCsrf.status,403);
  assert.equal(badCsrf.body.code,"CSRF_INVALID");
  const extraBody=await post("/issue").set("Cookie",sessionCookie)
    .set("x-cst-owner-csrf",csrf)
    .send({decision:"REJECTED",ownerId:1});
  assert.equal(extraBody.status,400);
  console.log("CST_DEV_SYNTHETIC_HTTP_ORIGIN_CSRF_INPUT_DENIED_PASS");

  stage="ISSUE_OTP";
  const issued=await post("/issue").set("Cookie",sessionCookie)
    .set("x-cst-owner-csrf",csrf)
    .send({decision:"APPROVED_DESIGN_ONLY"});
  assert.equal(issued.status,202);
  assert.equal(issued.body.code,"OTP_SENT");
  assert.match(issued.body.challengeId,/^[0-9a-f-]{36}$/);
  assert.equal(fakeDeliveryCount,1);
  assert.match(fakeOtp??"",/^[0-9]{8}$/);
  checkNoGo(issued.body);
  console.log("CST_DEV_SYNTHETIC_HTTP_ISSUE_AND_MEMORY_DELIVERY_PASS");

  stage="WRONG_OTP";
  const wrongCode=fakeOtp==="00000000"?"00000001":"00000000";
  const wrong=await post("/confirm").set("Cookie",sessionCookie)
    .set("x-cst-owner-csrf",csrf)
    .send({challengeId:issued.body.challengeId,decision:"APPROVED_DESIGN_ONLY",otp:wrongCode});
  assert.equal(wrong.status,401);
  assert.equal(wrong.body.code,"OTP_INVALID");
  checkNoGo(wrong.body);

  stage="CONFIRM_OTP";
  const confirmed=await post("/confirm").set("Cookie",sessionCookie)
    .set("x-cst-owner-csrf",csrf)
    .send({challengeId:issued.body.challengeId,decision:"APPROVED_DESIGN_ONLY",otp:fakeOtp});
  assert.equal(confirmed.status,200);
  assert.equal(confirmed.body.code,"RECEIPT_RECORDED");
  assert.equal(confirmed.body.ownerApprovalRecorded,true);
  assert.match(confirmed.body.receiptSha256,/^[0-9a-f]{64}$/);
  checkNoGo(confirmed.body);
  console.log("CST_DEV_SYNTHETIC_HTTP_OTP_CONFIRM_PASS");

  stage="HMAC_READBACK";
  const found=await post("/readback").set("Cookie",sessionCookie)
    .set("x-cst-owner-csrf",csrf).send({challengeId:issued.body.challengeId});
  assert.equal(found.status,200);
  assert.equal(found.body.code,"RECEIPT_FOUND");
  assert.equal(found.body.receiptId,confirmed.body.receiptId);
  assert.equal(found.body.receiptSha256,confirmed.body.receiptSha256);
  checkNoGo(found.body);
  console.log("CST_DEV_SYNTHETIC_HTTP_HMAC_RECEIPT_READBACK_PASS");

  stage="REPLAY_DENIAL";
  const replay=await post("/confirm").set("Cookie",sessionCookie)
    .set("x-cst-owner-csrf",csrf)
    .send({challengeId:issued.body.challengeId,decision:"APPROVED_DESIGN_ONLY",otp:fakeOtp});
  assert.equal(replay.status,409);
  assert.equal(replay.body.code,"EXPIRED_OR_REPLAYED");
  checkNoGo(replay.body);
  // The live role has connection_limit=1. A second PG fixture pool would
  // be rejected even though the real HTTP route works. Reuse the actual
  // router's single restricted pool; do NOT elevate or relax role limits.
  const pg=qaRouterPool();
  assert.ok(pg,"the router must expose exactly its synthetic test pool");
  try{
    const rows=await pg.query(
      "SELECT (SELECT count(*)::integer FROM ai_platform.engineering_owner_otp_challenges) AS challenges,"+
      "(SELECT count(*)::integer FROM ai_platform.engineering_owner_otp_decisions) AS receipts");
    assert.deepEqual(rows.rows[0],{challenges:1,receipts:1});
  }finally{await pg.end();}
  console.log("CST_DEV_SYNTHETIC_HTTP_REPLAY_AND_EXACT_ONE_RECEIPT_PASS");
  console.log("CST_DEV_OWNER_OTP_HTTP_PG17_END_TO_END_PASS");
  console.log("SYNTHETIC_ONLY_NO_REAL_OWNER_OR_SMTP_NO_CST_DEV_DB_NO_DEPLOY_NO_PROD");
}

main().catch((e:unknown)=>{
  // Deliberately never print a cookie, OTP, database credential or SQL detail.
  console.error("CST_DEV_OWNER_OTP_HTTP_E2E_FAIL stage="+stage+
    " errorType="+(e instanceof Error?e.name:"unknown"));
  process.exitCode=1;
});
