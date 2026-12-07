/**
 * Issue #1947 CST-DEV only. Default-off Owner email OTP approval route.
 * No new Owner account, signer, reviewer signature, worker or PROD authority.
 */
import { createHash } from "node:crypto";
import type { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { Router, type Request, type Response } from "express";
import { Pool as PostgresPool } from "@workspace/db/pg";

import { verifyCstHubGpt02OwnerSession, verifyCstHubGpt02OwnerLink } from "../services/cstHubGpt02OwnerIdentityVerifier.js";
import { resolveEngineeringOwnerSession } from "../services/engineeringOwnerSession.js";

import { loginLimiter } from "../middleware/rateLimiter.js";
import {
  createEngineeringOwnerOtp, CST_DEV_PROJECT,
  type OwnerIdentity, type SessionContext, type ReviewEvidence, type OtpResult,
} from "../services/engineeringOwnerOtpCore.js";
import { createEngineeringOwnerOtpPgStore } from "../services/engineeringOwnerOtpPg.js";
import type { Pool } from "@workspace/db/pg";
const SESSION_COOKIE_NAME="internal_session" as const;

export interface OtpDeliveryMessage {
  to:string;subject:string;text:string;html:string;
}
export interface EngineeringOwnerOtpHttpPorts {
  verifyInternalCookie(token:string,expectedOwnerId:number):number|null;
  lookupOwnerById(pool:Pool,id:number):Promise<OwnerIdentity|null>;
  lookupOwnerByEmail(pool:Pool,email:string):Promise<OwnerIdentity|null>;
  deliverOtp(message:OtpDeliveryMessage):Promise<{ok:boolean}>;
}

const ORIGIN = "https://dev-ai-task.cstlogistic.co.id";
const HOST = "dev-ai-task.cstlogistic.co.id";
const POOLER = "aws-1-ap-southeast-2.pooler.supabase.com";

function countHeader(r: Request,name:string):number {
  let count=0;
  for(let i=0;i<r.rawHeaders.length;i+=2)
    if(r.rawHeaders[i]?.toLowerCase()===name)count++;
  return count;
}
function validHost(r:Request):boolean {
  return countHeader(r,"host")===1 && r.get("host")===HOST &&
    r.secure === true && r.protocol==="https";
}
function validPost(r:Request):boolean {
  return validHost(r) && countHeader(r,"origin")===1 && r.get("origin")===ORIGIN &&
    countHeader(r,"content-type")===1 && r.is("application/json")==="application/json" &&
    countHeader(r,"transfer-encoding")===0;
}
function onlyKeys(body:unknown,expected:string[]):body is Record<string,unknown> {
  if(!body||typeof body!=="object"||Array.isArray(body))return false;
  const keys=Object.keys(body as object).sort();
  return keys.join(",")===expected.slice().sort().join(",");
}
function reply(res:Response,status:number,body:object):void {
  res.status(status).set("Cache-Control","private, no-store")
    .set("Pragma","no-cache").json(body);
}
function resultStatus(v:OtpResult):number {
  switch(v.code){
    case "OTP_SENT": return 202;
    case "RECEIPT_RECORDED":case "RECEIPT_FOUND":return 200;
    case "NOT_AUTHORIZED":return 403;
    case "CSRF_INVALID":return 403;
    case "INPUT_INVALID":return 400;
    case "OTP_INVALID":return 401;
    case "EXPIRED_OR_REPLAYED":case "CONTEXT_MISMATCH":return 409;
    case "REVIEW_CONTEXT_INVALID":return 409;
    default:return 503;
  }
}
function config(){
  if(process.env["APP_ENV"]!=="development" ||
      process.env["NODE_ENV"]==="production" ||
      process.env["ENGINEERING_OWNER_OTP_ENABLED"]!=="true" ||
      process.env["ENGINEERING_OWNER_OTP_PROJECT"]!==CST_DEV_PROJECT)
    throw new Error("ENGINEERING_OWNER_OTP_DEV_ONLY_DISABLED");
  const sourceSha=process.env["ENGINEERING_OWNER_OTP_SOURCE_SHA"]??"";
  const manifestSha256=process.env["ENGINEERING_OWNER_OTP_MANIFEST_SHA256"]??"";
  const reviewerReportSha256=process.env["ENGINEERING_OWNER_OTP_REVIEW_SHA256"]??"";
  const reviewerRunId=process.env["ENGINEERING_OWNER_OTP_REVIEW_RUN_ID"]??"";
  const reviewerVerdict=process.env["ENGINEERING_OWNER_OTP_REVIEW_VERDICT"]??"";
  const reportUrl=process.env["ENGINEERING_OWNER_OTP_REVIEW_REPORT_URL"]??"";
  const secret=process.env["ENGINEERING_OWNER_OTP_PEPPER"]??"";
  const caPath=process.env["ENGINEERING_OWNER_OTP_CA_PATH"]??"";
  const dbUrl=process.env["ENGINEERING_OWNER_OTP_DB_URL"]??"";
  // This is server-controlled configuration, never read from request payloads.
  const ownerIdText=process.env["ENGINEERING_OWNER_OTP_INTERNAL_OWNER_ID"]??"";
  if(!/^[1-9][0-9]{0,8}$/.test(ownerIdText))
    throw new Error("ENGINEERING_OWNER_OTP_OWNER_ID_NOT_PINNED");
  const pinnedOwnerId=Number(ownerIdText);
  if(!/^https:\/\/github\.com\/Travelintrips\/Core-AI-Foundation\/blob\/[a-f0-9]{40}\/[a-zA-Z0-9_/.-]+\.md$/.test(reportUrl))
    throw new Error("ENGINEERING_OWNER_OTP_REVIEW_REPORT_NOT_PINNED");
  const url=new URL(dbUrl);
  if(url.protocol!=="postgresql:"||url.hostname!==POOLER||url.port!=="5432"||
     url.pathname!=="/postgres"||url.search!==""||
     url.username!=="engineering_owner_otp_dev_login."+CST_DEV_PROJECT ||
     !url.password||!caPath)
    throw new Error("ENGINEERING_OWNER_OTP_DATABASE_CONFIGURATION_DENIED");
  const ca=readFileSync(caPath);
  if(!ca.toString("utf8").includes("BEGIN CERTIFICATE"))
    throw new Error("ENGINEERING_OWNER_OTP_TLS_CA_MISSING");
  const expectedCaSha=process.env["ENGINEERING_OWNER_OTP_CA_SHA256"]??"";
  if(!/^[a-f0-9]{64}$/.test(expectedCaSha)||
      createHash("sha256").update(ca).digest("hex")!==expectedCaSha)
    throw new Error("ENGINEERING_OWNER_OTP_CA_FINGERPRINT_MISMATCH");
  const evidence:ReviewEvidence={
    reviewId:"issue1947-stage2-owner-review",project:CST_DEV_PROJECT,
    environment:"development",sourceSha,manifestSha256,reviewerReportSha256,
    reviewerRunId,reviewerVerdict:reviewerVerdict as ReviewEvidence["reviewerVerdict"],
  };
  return {url,ca,secret,evidence,reportUrl,pinnedOwnerId};
}
function session(res:Response,csrf:string):SessionContext {
  const owner = res.locals.engineeringOwner as OwnerIdentity;
  const sessionToken = res.locals.engineeringOwnerToken as string;
  return {owner,sessionToken,origin:ORIGIN,csrf};
}
/** pg.Pool emits idle-client errors outside query promises. Never log error details. */
export function attachOwnerOtpPgIdleErrorHandler(
  pool:Pick<EventEmitter,"on">,
  report:(...labels:string[])=>void=(...labels)=>console.warn(...labels),
):void {
  pool.on("error",()=>{
    try{report("[owner-otp-failclosed]","DB_IDLE_POOL_ERROR")}catch{}
  });
}

export function createEngineeringOwnerOtpHttpRouter(ports:EngineeringOwnerOtpHttpPorts):Router {
  const cfg=config();
  const pool=new PostgresPool({
    host:cfg.url.hostname,port:5432,database:"postgres",
    user:cfg.url.username,password:decodeURIComponent(cfg.url.password),
    ssl:{ca:cfg.ca,rejectUnauthorized:true},
    max:1,idleTimeoutMillis:5000,connectionTimeoutMillis:3000,
    application_name:"cst-dev-engineering-owner-otp",
  });
  attachOwnerOtpPgIdleErrorHandler(pool);
  const core=createEngineeringOwnerOtp(cfg.evidence,ORIGIN,cfg.secret,{
    store:createEngineeringOwnerOtpPgStore(pool,cfg.secret),
    // Fixed stage labels only; never log exception messages, email, OTP or credentials.
    reportOperationalFailure:(stage)=>console.warn("[owner-otp-failclosed]",stage),
    sendOtp:async(email,otp)=>{
      const result=await ports.deliverOtp({
        to:email,
        subject:"Kode persetujuan desain CST-DEV",
        text:"Kode sekali pakai untuk persetujuan desain CST-DEV: "+otp+
          ". Berlaku 5 menit. Jangan bagikan kode ini.",
        html:"<p>Kode sekali pakai untuk persetujuan desain CST-DEV:</p><p><strong>"+otp+
          "</strong></p><p>Berlaku 5 menit. Jangan bagikan kode ini.</p>",
      });
      return {ok:result.ok};
    },
  });
  const r=Router();
  r.use((_req,res,next)=>{res.set("Cache-Control","private, no-store");next();});
  // Reuse the existing internal cookie OR the existing verified CST Hub
  // Google Super Admin bearer session; never accept both simultaneously.
  // An API key, client-supplied user ID, or raw unverified JWT is not authority.
  r.use(async(req,res,next)=>{
    if(!validHost(req)){reply(res,404,{error:"NOT_FOUND"});return;}
    const authCount=countHeader(req,"authorization");
    if(authCount>1){reply(res,401,{error:"OWNER_SESSION_AMBIGUOUS"});return;}
    const value=authCount===1?req.get("authorization"):undefined;
    if(authCount===1 && (!value || !/^Bearer [A-Za-z0-9._-]{48,4096}$/.test(value))){
      reply(res,401,{error:"OWNER_SESSION_INVALID"});return;
    }
    // Prevent cookie-parser from silently choosing the first of duplicate
    // session cookies, or accepting multiple Cookie header lines.
    const cookieHeaderCount=countHeader(req,"cookie");
    if(cookieHeaderCount>1){reply(res,401,{error:"OWNER_SESSION_AMBIGUOUS"});return;}
    const rawCookie=req.get("cookie")??"";
    const namedCount=rawCookie.split(";").filter(part=>
      part.split("=",1)[0]?.trim()===SESSION_COOKIE_NAME).length;
    const cookie=(req.cookies as Record<string,string>|undefined)?.[SESSION_COOKIE_NAME];
    if(namedCount>1 || (namedCount===1 && !cookie) || (namedCount===0 && !!cookie)){
      reply(res,401,{error:"OWNER_SESSION_AMBIGUOUS"});return;
    }
    const bearer=value?.slice(7);
    const owner=await resolveEngineeringOwnerSession(cookie,bearer,{
      expectedOwnerId:cfg.pinnedOwnerId,
      verifyInternalCookie:async(token)=>{
        const ownerId=ports.verifyInternalCookie(token,cfg.pinnedOwnerId);
        if(ownerId===null)return null;
        return ports.lookupOwnerById(pool,ownerId);
      },
      verifyHubGoogleSession:(token)=>verifyCstHubGpt02OwnerSession({bearerToken:token}),
      verifyHubOwnerLink:(actor,token)=>verifyCstHubGpt02OwnerLink(actor,token),
      findInternalUserByEmail:(email)=>ports.lookupOwnerByEmail(pool,email),
    });
    if(!owner){reply(res,403,{error:"VERIFIED_OWNER_REQUIRED"});return;}
    res.locals.engineeringOwner=owner.owner;
    res.locals.engineeringOwnerToken=owner.sessionToken;
    next();
  });
  r.get("/summary",(_req,res)=>{
    const token=res.locals.engineeringOwnerToken as string;
    reply(res,200,{...core.summary(),reviewerReportUrl:cfg.reportUrl,
      csrf:core.csrfForSession(token)});
  });
  r.use((req,res,next)=>{
    if(!validPost(req)){reply(res,404,{error:"NOT_FOUND"});return;}
    const csrf=req.get("x-cst-owner-csrf")??"";
    if(!/^[a-f0-9]{64}$/.test(csrf)){reply(res,403,{error:"CSRF_INVALID"});return;}
    (res.locals as Record<string,unknown>).ownerCsrf=csrf;
    next();
  });
  r.post("/issue", loginLimiter, async(req,res)=>{
    if(!onlyKeys(req.body,["decision"])||typeof req.body.decision!=="string"){
      reply(res,400,{error:"INPUT_INVALID"});return;
    }
    const result=await core.issue(session(res,String(res.locals.ownerCsrf)),req.body.decision);
    reply(res,resultStatus(result),result);
  });
  r.post("/confirm", loginLimiter, async(req,res)=>{
    if(!onlyKeys(req.body,["challengeId","decision","otp"])||
      typeof req.body.challengeId!=="string"||typeof req.body.decision!=="string"||
      typeof req.body.otp!=="string"){
      reply(res,400,{error:"INPUT_INVALID"});return;
    }
    const result=await core.confirm(session(res,String(res.locals.ownerCsrf)),
      req.body.challengeId,req.body.decision,req.body.otp);
    reply(res,resultStatus(result),result);
  });
  r.post("/readback",async(req,res)=>{
    if(!onlyKeys(req.body,["challengeId"])||typeof req.body.challengeId!=="string"){
      reply(res,400,{error:"INPUT_INVALID"});return;
    }
    const result=await core.readback(session(res,String(res.locals.ownerCsrf)),req.body.challengeId);
    reply(res,resultStatus(result),result);
  });
  return r;
}
