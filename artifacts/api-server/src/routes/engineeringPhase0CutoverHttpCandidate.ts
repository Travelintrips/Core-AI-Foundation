/**
 * CST-DEV Issue1947 — UNMOUNTED Phase-0 runtime cutover intent HTTP router.
 * Distinct from bootstrap/Policy B design OTP, always default-OFF.
 * Never uses app-wide login cookie, DB writer, policy/DDL, or worker routes.
 */
import {Router,type Request,type Response} from "express";
import rateLimit from "express-rate-limit";

const HOST="dev-ai-task.cstlogistic.co.id";
const ORIGIN="https://dev-ai-task.cstlogistic.co.id";
const PROJECT="xssrfshdrtdfupgqwfdw";
const ACTION="APPROVE_DEV_PHASE0_RUNTIME_CUTOVER_ONLY";
const BEARER=/^Bearer [A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const HEX64=/^[a-f0-9]{64}$/;
const OTP=/^[0-9]{8}$/;
const UUID=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;

interface CutoverCore {
  issue(input:{
    token:string;csrf:string;origin:string;explicitAction:string;
  }):Promise<{code:string;[key:string]:unknown}>;
  confirm(input:{
    token:string;csrf:string;origin:string;explicitAction:string;
    challengeId:string;otp:string;
  }):Promise<{code:string;[key:string]:unknown}>;
}
export interface Phase0CutoverHttpBoundary {
  enabled:true;
  project:typeof PROJECT;
  core:CutoverCore;
}
const occurrence=(req:Request,key:string)=>{
  let count=0;
  for(let i=0;i<req.rawHeaders.length;i+=2)
    if(req.rawHeaders[i]?.toLowerCase()===key)count++;
  return count;
};
const deny=(res:Response,status:number,code:string)=>
  res.status(status).set("Cache-Control","private, no-store")
    .set("X-Content-Type-Options","nosniff")
    .json({code,cutoverIntentRecorded:false,releaseAuthorized:false,
      devRuntimeActivated:false,prodAuthorized:false,
      workerDispatchAuthorized:false});
const keysExact=(value:unknown,keys:string[]):value is Record<string,unknown>=>{
  if(!value||typeof value!=="object"||Array.isArray(value))return false;
  const names=Object.keys(value).sort(),expected=keys.slice().sort();
  return names.length===expected.length&&names.every((x,i)=>x===expected[i]);
};
function transportOK(req:Request):boolean {
  const remote=req.socket.remoteAddress??"";
  const length=req.get("content-length")??"";
  return ["127.0.0.1","::1","::ffff:127.0.0.1"].includes(remote)&&
    req.secure===true&&req.protocol==="https"&&
    occurrence(req,"x-forwarded-proto")===1&&
    req.get("x-forwarded-proto")==="https"&&
    occurrence(req,"host")===1&&req.get("host")===HOST&&
    occurrence(req,"origin")===1&&req.get("origin")===ORIGIN&&
    occurrence(req,"authorization")===1&&
    BEARER.test(req.get("authorization")??"")&&
    occurrence(req,"x-cst-owner-csrf")===1&&
    HEX64.test(req.get("x-cst-owner-csrf")??"")&&
    occurrence(req,"content-type")===1&&
    req.is("application/json")==="application/json"&&
    occurrence(req,"content-length")===1&&
    /^([1-9][0-9]{0,3})$/.test(length)&&
    Number(length)<=512&&
    occurrence(req,"cookie")===0&&
    occurrence(req,"forwarded")===0&&
    occurrence(req,"x-forwarded-host")===0&&
    occurrence(req,"transfer-encoding")===0;
}

export function createPhase0CutoverHttpCandidate(
  input:Phase0CutoverHttpBoundary
):Router {
  if(input?.enabled!==true||input.project!==PROJECT||
     typeof input.core?.issue!=="function"||
     typeof input.core?.confirm!=="function")
    throw Error("CUTOVER_HTTP_DEFAULT_OFF_OR_UNTRUSTED_CORE");
  const router=Router();
  const limiter=rateLimit({
    windowMs:15*60_000,limit:6,standardHeaders:"draft-8",
    legacyHeaders:false,handler:(_req,res)=>deny(res,429,"CUTOVER_RATE_LIMITED")
  });
  router.use((_req,res,next)=>{
    res.set("Cache-Control","private, no-store");
    res.set("Pragma","no-cache");
    res.set("X-Content-Type-Options","nosniff");
    next();
  });
  router.use((req,res,next)=>{
    if(req.method!=="POST"||!transportOK(req)){
      deny(res,404,"CUTOVER_TRANSPORT_NOT_TRUSTED");return;
    }
    next();
  });
  router.post("/issue",limiter,async(req,res)=>{
    if(!keysExact(req.body,["explicitAction"])||
       req.body.explicitAction!==ACTION){
      deny(res,400,"CUTOVER_ACTION_INVALID");return;
    }
    try{
      const result=await input.core.issue({
        token:(req.get("authorization")??"").slice(7),
        csrf:req.get("x-cst-owner-csrf")??"",
        origin:ORIGIN,explicitAction:ACTION
      });
      res.status(result.code==="CUTOVER_OTP_SENT"?202:403).json(result);
    }catch{deny(res,503,"CUTOVER_TRUSTED_SERVICE_UNAVAILABLE")}
  });
  router.post("/confirm",limiter,async(req,res)=>{
    if(!keysExact(req.body,["challengeId","otp","explicitAction"])||
       req.body.explicitAction!==ACTION||
       typeof req.body.challengeId!=="string"||!UUID.test(req.body.challengeId)||
       typeof req.body.otp!=="string"||!OTP.test(req.body.otp)){
      deny(res,400,"CUTOVER_CONFIRM_INVALID");return;
    }
    try{
      const result=await input.core.confirm({
        token:(req.get("authorization")??"").slice(7),
        csrf:req.get("x-cst-owner-csrf")??"",
        origin:ORIGIN,explicitAction:ACTION,
        challengeId:req.body.challengeId,otp:req.body.otp
      });
      res.status(result.code==="CUTOVER_INTENT_RECORDED"?200:403).json(result);
    }catch{deny(res,503,"CUTOVER_TRUSTED_SERVICE_UNAVAILABLE")}
  });
  return router;
}
