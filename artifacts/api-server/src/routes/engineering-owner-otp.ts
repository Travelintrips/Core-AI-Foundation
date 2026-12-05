/**
 * Issue #1947 CST-DEV only. Default-off Owner email OTP approval route.
 * No new Owner account, signer, reviewer signature, worker or PROD authority.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { Router, type Request, type Response } from "express";
import { PostgresPool } from "@workspace/db";
import { requireAuth, requireInternalRole } from "../middleware/internalAuth.js";
import { SESSION_COOKIE_NAME } from "../services/internalAuthService.js";
import { sendEmail } from "../services/emailService.js";
import { loginLimiter } from "../middleware/rateLimiter.js";
import {
  createEngineeringOwnerOtp, CST_DEV_PROJECT,
  type OwnerIdentity, type SessionContext, type ReviewEvidence, type OtpResult,
} from "../services/engineeringOwnerOtpCore.js";
import { createEngineeringOwnerOtpPgStore } from "../services/engineeringOwnerOtpPg.js";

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
  return {url,ca,secret,evidence,reportUrl};
}
function session(req:Request,csrf:string):SessionContext {
  const user=req.internalUser as OwnerIdentity;
  const token=(req.cookies as Record<string,string>|undefined)?.[SESSION_COOKIE_NAME]??"";
  return {owner:user,sessionToken:token,origin:ORIGIN,csrf};
}
export function createEngineeringOwnerOtpRouter():Router {
  const cfg=config();
  const pool=new PostgresPool({
    host:cfg.url.hostname,port:5432,database:"postgres",
    user:cfg.url.username,password:decodeURIComponent(cfg.url.password),
    ssl:{ca:cfg.ca,rejectUnauthorized:true},
    max:1,idleTimeoutMillis:5000,connectionTimeoutMillis:3000,
    application_name:"cst-dev-engineering-owner-otp",
  });
  const core=createEngineeringOwnerOtp(cfg.evidence,ORIGIN,cfg.secret,{
    store:createEngineeringOwnerOtpPgStore(pool),
    sendOtp:async(email,otp)=>{
      const result=await sendEmail({
        to:email,
        subject:"Kode persetujuan desain CST-DEV",
        text:"Kode sekali pakai untuk persetujuan desain CST-DEV: "+otp+
          ". Berlaku 5 menit. Jangan bagikan kode ini.",
        html:"<p>Kode sekali pakai untuk persetujuan desain CST-DEV:</p><p><strong>"+otp+
          "</strong></p><p>Berlaku 5 menit. Jangan bagikan kode ini.</p>",
        module:"engineering_owner_review",action:"otp_email_send",
        resourceId:"issue1947-stage2-owner-review",
      });
      return {ok:result.ok};
    },
  });
  const r=Router();
  r.use((_req,res,next)=>{res.set("Cache-Control","private, no-store");next();});
  r.use(requireAuth);
  r.use(requireInternalRole("owner"));
  r.get("/summary",(req,res)=>{
    if(!validHost(req)){reply(res,404,{error:"NOT_FOUND"});return;}
    const token=(req.cookies as Record<string,string>|undefined)?.[SESSION_COOKIE_NAME]??"";
    if(!token){reply(res,401,{error:"OWNER_SESSION_REQUIRED"});return;}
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
    const result=await core.issue(session(req,String(res.locals.ownerCsrf)),req.body.decision);
    reply(res,resultStatus(result),result);
  });
  r.post("/confirm", loginLimiter, async(req,res)=>{
    if(!onlyKeys(req.body,["challengeId","decision","otp"])||
      typeof req.body.challengeId!=="string"||typeof req.body.decision!=="string"||
      typeof req.body.otp!=="string"){
      reply(res,400,{error:"INPUT_INVALID"});return;
    }
    const result=await core.confirm(session(req,String(res.locals.ownerCsrf)),
      req.body.challengeId,req.body.decision,req.body.otp);
    reply(res,resultStatus(result),result);
  });
  r.post("/readback",async(req,res)=>{
    if(!onlyKeys(req.body,["challengeId"])||typeof req.body.challengeId!=="string"){
      reply(res,400,{error:"INPUT_INVALID"});return;
    }
    const result=await core.readback(session(req,String(res.locals.ownerCsrf)),req.body.challengeId);
    reply(res,resultStatus(result),result);
  });
  return r;
}
