/**
 * Issue #1947. Dedicated Policy B risk-consent HTTP adapter, SOURCE ONLY.
 *
 * NOT imported from app/index, standalone CMD, worker, or deployment.
 * Default OFF; composition must provide pinned server-side evidence, existing
 * CST Hub Google Super Admin verification and narrow purpose-specific PG store.
 * Does not waive signed Stage2 V2, authorize implementation or release.
 */
import { Router, type Request, type Response } from "express";
import rateLimit from "express-rate-limit";
import {
  createStage2PolicyBOwnerConsent,
  POLICY_B_ORIGIN, POLICY_B_PROJECT, POLICY_B_PURPOSE,
  type PolicyBEvidence, type PolicyBOwnerStore, type PolicyBPorts,
  type PolicyBResult, type VerifiedExistingOwner
} from "../services/engineeringStage2PolicyBOwnerConsentCore.js";
import {
  createPolicyBExistingOwnerIdentityPort
} from "../services/engineeringStage2PolicyBOwnerIdentityPort.js";
import {
  resolveEngineeringOwnerSession,
  type VerifiedGoogleOwner
} from "../services/engineeringOwnerSession.js";

const HOST="dev-ai-task.cstlogistic.co.id";
const MAX_BODY_BYTES=2048;
const BEARER=/^Bearer [A-Za-z0-9._-]{48,4096}$/;
const HEX64=/^[a-f0-9]{64}$/;
export interface PolicyBHttpServerPorts {
  enabled:boolean;
  project:typeof POLICY_B_PROJECT;
  environment:"development";
  expectedOwnerId:number;
  evidence:PolicyBEvidence;
  otpKeyBase64url:string;
  store:PolicyBOwnerStore;
  /** Auth source must be the existing verified Google Hub; no JWT decode. */
  verifyHubGoogleSession(token:string):Promise<VerifiedGoogleOwner>;
  verifyHubOwnerLink(actor:VerifiedGoogleOwner,token:string):Promise<boolean>;
  /** Bound to a least-privilege same-role database pool outside this router. */
  findInternalOwnerByEmail(email:string):Promise<VerifiedExistingOwner|null>;
  /** Read-only GitHub API verification, not PR body supplied by browser. */
  verifyCurrentSourceReview:PolicyBPorts["verifyCurrentSourceReview"];
  /** Existing standalone SMTP delivery wrapped by Policy B scope gate. */
  sendOtp:PolicyBPorts["sendOtp"];
  reportFailure?(stage:string):void;
}

function denyStart(config:PolicyBHttpServerPorts):void {
  if(config?.enabled!==true || config?.project!==POLICY_B_PROJECT ||
      config?.environment!=="development" ||
      !Number.isSafeInteger(config.expectedOwnerId) ||
      config.expectedOwnerId<=0 ||
      typeof config.otpKeyBase64url!=="string"||
      typeof config.verifyHubGoogleSession!=="function"||
      typeof config.verifyHubOwnerLink!=="function"||
      typeof config.findInternalOwnerByEmail!=="function"||
      typeof config.verifyCurrentSourceReview!=="function"||
      typeof config.sendOtp!=="function"||
      !config.store || typeof config.store.issue!=="function"||
      typeof config.store.markSent!=="function"||
      typeof config.store.invalidate!=="function"||
      typeof config.store.consumeOnce!=="function"||
      typeof config.store.receiptReadback!=="function"||
      config.evidence?.purpose!==POLICY_B_PURPOSE){
    throw Error("CST_DEV_POLICY_B_HTTP_DEFAULT_OFF_OR_PORTS_MISSING");
  }
}
const count=(r:Request,name:string):number=>{
  let n=0;
  for(let i=0;i<r.rawHeaders.length;i+=2)
    if(r.rawHeaders[i]?.toLowerCase()===name)n++;
  return n;
};
const only=(data:unknown,keys:string[]):data is Record<string,unknown>=>{
  if(!data || typeof data!=="object" || Array.isArray(data))return false;
  const actual=Object.keys(data).sort();
  return actual.length===keys.length &&
    actual.every((x,i)=>x===keys.slice().sort()[i]);
};
const reply=(res:Response,status:number,data:object):void=>{
  res.status(status).set("Cache-Control","private, no-store")
    .set("Pragma","no-cache").set("X-Content-Type-Options","nosniff")
    .json(data);
};
function status(result:PolicyBResult):number {
  switch(result.code){
    case "OTP_SENT":return 202;
    case "RECEIPT_RECORDED":
    case "RECEIPT_FOUND":return 200;
    case "NOT_AUTHORIZED":case "CSRF_INVALID":return 403;
    case "INPUT_INVALID":return 400;
    case "OTP_INVALID":return 401;
    case "EXPIRED_OR_REPLAYED":
    case "CONTEXT_MISMATCH":case "CONTEXT_INVALID":return 409;
    default:return 503;
  }
}
function secureHost(req:Request):boolean {
  // Requires a trusted loopback reverse proxy with HTTPS session context.
  // Nginx must not leave client-supplied X-Forwarded-* unfiltered.
  return req.secure===true && req.protocol==="https" &&
    count(req,"host")===1 && req.get("host")===HOST &&
    count(req,"authorization")===1 &&
    count(req,"cookie")===0 &&
    count(req,"x-forwarded-host")===0 &&
    count(req,"forwarded")===0 &&
    count(req,"transfer-encoding")===0;
}
function securePost(req:Request):boolean {
  return secureHost(req) &&
    count(req,"content-length")===1 &&
    /^([1-9][0-9]{0,3})$/.test(req.get("content-length")??"") &&
    Number(req.get("content-length"))<=MAX_BODY_BYTES &&
    count(req,"origin")===1 && req.get("origin")===POLICY_B_ORIGIN &&
    count(req,"x-cst-owner-csrf")===1 &&
    HEX64.test(req.get("x-cst-owner-csrf")??"") &&
    count(req,"content-type")===1 &&
    req.is("application/json")==="application/json";
}

export function createStage2PolicyBHttpRouter(config:PolicyBHttpServerPorts):Router {
  denyStart(config);
  const r=Router();
  // Separate low-cardinality limiter; no dependency on other auth routes.
  const otpLimiter=rateLimit({
    windowMs:15*60*1000,limit:8,standardHeaders:"draft-8",
    legacyHeaders:false,handler:(_req,res)=>{
      reply(res,429,{error:"POLICY_B_REQUEST_RATE_LIMITED"});
    },
  });
  r.use((_req,res,next)=>{res.set("Cache-Control","private, no-store");next()});
  // Reject untrusted POST headers before invoking the expensive Google Hub.
  r.use((req,res,next)=>{
    if(req.method==="POST"){
      if(!secureHost(req)){
        reply(res,404,{error:"POLICY_B_TRANSPORT_NOT_TRUSTED"});return;
      }
      if(!securePost(req)){
        reply(res,403,{error:"POLICY_B_POST_CONTEXT_INVALID"});return;
      }
    }
    next();
  });
  // Explicit bearer-only mode removes ambiguous cookie-vs-Google identity.
  // No browser body property can choose the Super Admin or set Owner ID.
  r.use(async(req,res,next)=>{
    if(!secureHost(req)){reply(res,404,{error:"POLICY_B_TRANSPORT_NOT_TRUSTED"});return}
    const authorization=req.get("authorization")??"";
    if(!BEARER.test(authorization)){
      reply(res,403,{error:"VERIFIED_OWNER_REQUIRED"});return;
    }
    const token=authorization.slice("Bearer ".length);
    let owned;
    try{
      const identity=createPolicyBExistingOwnerIdentityPort({
        enabled:true,mode:"VERIFIED_HUB_GOOGLE_BEARER",capturedToken:token,
        resolveExistingOwner:resolveEngineeringOwnerSession,
        existingSession:{
          expectedOwnerId:config.expectedOwnerId,
          verifyInternalCookie:async()=>null,
          verifyHubGoogleSession:config.verifyHubGoogleSession,
          verifyHubOwnerLink:config.verifyHubOwnerLink,
          findInternalUserByEmail:config.findInternalOwnerByEmail,
        },
      });
      owned=await identity.authenticate(token);
      if(!owned){reply(res,403,{error:"VERIFIED_OWNER_REQUIRED"});return;}
      // The core must re-check authentication on every issue/confirm/readback,
      // rather than trusting middleware's earlier result.
      const core=createStage2PolicyBOwnerConsent(
        config.evidence,config.otpKeyBase64url,{
          enabled:true,expectedOwnerId:config.expectedOwnerId,
          authenticate:identity.authenticate,
          verifyCurrentSourceReview:config.verifyCurrentSourceReview,
          store:config.store,sendOtp:config.sendOtp,
          onFailure:config.reportFailure,
        }
      );
      res.locals.policyBCore=core;
      res.locals.policyBToken=token;
      next();
    }catch{
      reply(res,503,{error:"POLICY_B_TRUSTED_VERIFIER_UNAVAILABLE"});
    }
  });
  // Authenticated summary returns session-specific CSRF but never OTP/receipt.
  r.get("/summary",async(_req,res)=>{
    const core=res.locals.policyBCore as ReturnType<typeof createStage2PolicyBOwnerConsent>;
    const token=res.locals.policyBToken as string;
    reply(res,200,{...core.summary(),csrf:core.csrfForSession(token),
      purpose:POLICY_B_PURPOSE,readOnly:true});
  });
  r.use((req,res,next)=>{
    if(!securePost(req)){
      reply(res,403,{error:"POLICY_B_POST_CONTEXT_INVALID"});return;
    }
    if(req.method!=="POST"){
      reply(res,404,{error:"NOT_FOUND"});return;
    }
    const raw=JSON.stringify(req.body??null);
    if(Buffer.byteLength(raw)>MAX_BODY_BYTES){
      reply(res,413,{error:"POLICY_B_BODY_TOO_LARGE"});return;
    }
    next();
  });
  const input=(res:Response,csrf:string)=>({
    sessionToken:res.locals.policyBToken as string,
    origin:POLICY_B_ORIGIN,csrf,
  });
  r.post("/issue",otpLimiter,async(req,res)=>{
    if(!only(req.body,["decision","riskNoticeAcknowledged"]) ||
       typeof req.body["decision"]!=="string" ||
       typeof req.body["riskNoticeAcknowledged"]!=="boolean") {
      reply(res,400,{error:"POLICY_B_INPUT_INVALID"});return;
    }
    const core=res.locals.policyBCore as ReturnType<typeof createStage2PolicyBOwnerConsent>;
    const decision=req.body["decision"];
    const result=await core.issue(input(res,req.get("x-cst-owner-csrf")??""),
      decision,req.body["riskNoticeAcknowledged"]);
    reply(res,status(result),result);
  });
  r.post("/confirm",otpLimiter,async(req,res)=>{
    if(!only(req.body,["challengeId","decision","otp"]) ||
       typeof req.body["challengeId"]!=="string" ||
       typeof req.body["decision"]!=="string" ||
       typeof req.body["otp"]!=="string"){
      reply(res,400,{error:"POLICY_B_INPUT_INVALID"});return;
    }
    const core=res.locals.policyBCore as ReturnType<typeof createStage2PolicyBOwnerConsent>;
    const result=await core.confirm(input(res,req.get("x-cst-owner-csrf")??""),
      req.body["challengeId"],req.body["decision"],req.body["otp"]);
    reply(res,status(result),result);
  });
  r.post("/readback",async(req,res)=>{
    if(!only(req.body,["challengeId"]) ||typeof req.body["challengeId"]!=="string"){
      reply(res,400,{error:"POLICY_B_INPUT_INVALID"});return;
    }
    const core=res.locals.policyBCore as ReturnType<typeof createStage2PolicyBOwnerConsent>;
    const result=await core.readback(input(res,req.get("x-cst-owner-csrf")??""),
      req.body["challengeId"]);
    reply(res,status(result),result);
  });
  r.use((_req,res)=>reply(res,404,{error:"NOT_FOUND"}));
  return r;
}
