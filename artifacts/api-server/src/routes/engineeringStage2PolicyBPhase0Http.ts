/**
 * Issue1947 — Phase-0 standalone bootstrap-only POST boundary.
 * SOURCE ONLY / DEFAULT OFF. Never registered in app.ts, shared API or worker.
 * Does not provision SQL, grant a LOGIN role, send email, or authorize PROD.
 *
 * The caller supplies ONLY trusted server-side Phase-0 core instantiated
 * with the real CST Hub Google Super Admin Owner port, current PR read-only
 * verification and independent private audit receipt. No HTTP body may
 * inject or substitute these trusted ports.
 */
import {Router,type Request,type Response} from "express";
import rateLimit from "express-rate-limit";

export const PHASE0_HOST="dev-ai-task.cstlogistic.co.id" as const;
export const PHASE0_ORIGIN="https://dev-ai-task.cstlogistic.co.id" as const;
export const PHASE0_PROJECT="xssrfshdrtdfupgqwfdw" as const;
export const PHASE0_ACTION="REQUEST_DEV_ONLY_NOLOGIN_SCHEMA_BOOTSTRAP" as const;
const BEARER=/^Bearer [A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const HEX48=/^[a-f0-9]{48}$/;
const HEX64=/^[a-f0-9]{64}$/;
const MAX_BODY=2048;
interface Phase0Core {
  issue(input:{bearerToken:string;origin:string}):Promise<Record<string,unknown>>;
  confirm(input:{
    bearerToken:string;origin:string;nonce:string;csrf:string;
    contextSha256:string;explicitAction:string;
  }):Promise<Record<string,unknown>>;
}
export interface Phase0HttpTrustedPorts {
  enabled:true;
  project:typeof PHASE0_PROJECT;
  core:Phase0Core;
}
const count=(req:Request,key:string)=>{
  let total=0;
  for(let i=0;i<req.rawHeaders.length;i+=2)
    if(req.rawHeaders[i]?.toLowerCase()===key)total++;
  return total;
};
const error=(res:Response,code:number,reason:string)=>
  res.status(code).set("Cache-Control","private, no-store")
    .set("Pragma","no-cache")
    .set("X-Content-Type-Options","nosniff")
    .json({error:reason,bootstrapIntentRecorded:false,
      canApplySchema:false,canEnableLogin:false,releaseAuthorized:false,
      prodAuthorized:false,workerDispatchAuthorized:false});
const exact=(body:unknown,keys:readonly string[]):body is Record<string,unknown>=>{
  if(!body || typeof body!=="object" || Array.isArray(body))return false;
  const present=Object.keys(body).sort();
  return present.length===keys.length &&
    present.every((v,i)=>v===[...keys].sort()[i]);
};
function trustedRequest(req:Request):boolean {
  const remote=req.socket.remoteAddress??"";
  return ["127.0.0.1","::1","::ffff:127.0.0.1"].includes(remote) &&
    req.secure===true && req.protocol==="https" &&
    // A loopback proxy must replace, not forward, client-controlled TLS
    // metadata. Reject duplicated or comma-delimited values even if Express
    // would otherwise pick the first protocol. A later proxy config must
    // overwrite X-Forwarded-Proto with its OWN verified TLS status.
    count(req,"x-forwarded-proto")===1 &&
    req.get("x-forwarded-proto")==="https" &&
    count(req,"host")===1 && req.get("host")===PHASE0_HOST &&
    count(req,"authorization")===1 &&
    BEARER.test(req.get("authorization")??"") &&
    count(req,"origin")===1 && req.get("origin")===PHASE0_ORIGIN &&
    count(req,"content-type")===1 &&
    req.is("application/json")==="application/json" &&
    count(req,"x-forwarded-host")===0 &&
    count(req,"forwarded")===0 &&
    count(req,"cookie")===0 &&
    count(req,"transfer-encoding")===0 &&
    count(req,"content-length")===1 &&
    /^([1-9][0-9]{0,3})$/.test(req.get("content-length")??"") &&
    Number(req.get("content-length"))<=MAX_BODY;
}
export function createPhase0BootstrapHttpRouter(
  config:Phase0HttpTrustedPorts
):Router {
  if(!config || config.enabled!==true || config.project!==PHASE0_PROJECT ||
     !config.core || typeof config.core.issue!=="function" ||
     typeof config.core.confirm!=="function")
    throw Error("PHASE0_HTTP_DEFAULT_OFF_OR_TRUSTED_CORE_MISSING");
  const r=Router();
  const limiter=rateLimit({
    windowMs:15*60_000,limit:6,standardHeaders:"draft-8",
    legacyHeaders:false,handler:(_req,res)=>{
      error(res,429,"PHASE0_RATE_LIMITED");
    }
  });
  r.use((_req,res,next)=>{
    res.set("Cache-Control","private, no-store")
      .set("Pragma","no-cache")
      .set("X-Content-Type-Options","nosniff");
    next();
  });
  r.use((req,res,next)=>{
    if(req.method!=="POST" || !trustedRequest(req)){
      error(res,404,"PHASE0_TRANSPORT_NOT_TRUSTED");return;
    }
    next();
  });
  r.post("/issue",limiter,async(req,res)=>{
    if(!exact(req.body,["explicitAction"]) ||
       req.body.explicitAction!==PHASE0_ACTION){
      error(res,400,"PHASE0_ACTION_INVALID");return;
    }
    const bearer=(req.get("authorization")??"").slice(7);
    try{
      const result=await config.core.issue({bearerToken:bearer,
        origin:PHASE0_ORIGIN});
      const success=result.code==="PHASE0_CHALLENGE_ISSUED";
      res.status(success?200:403).json(result);
    }catch{error(res,503,"PHASE0_TRUSTED_SERVICE_UNAVAILABLE")}
  });
  r.post("/confirm",limiter,async(req,res)=>{
    if(!exact(req.body,["contextSha256","csrf","explicitAction","nonce"]) ||
       req.body.explicitAction!==PHASE0_ACTION ||
       typeof req.body.nonce!=="string"||!HEX48.test(req.body.nonce) ||
       typeof req.body.csrf!=="string"||!HEX64.test(req.body.csrf) ||
       typeof req.body.contextSha256!=="string"||
       !HEX64.test(req.body.contextSha256) ||
       count(req,"x-cst-owner-csrf")!==1 ||
       req.get("x-cst-owner-csrf")!==req.body.csrf){
      error(res,403,"PHASE0_CONFIRM_CONTEXT_INVALID");return;
    }
    const bearer=(req.get("authorization")??"").slice(7);
    try{
      const result=await config.core.confirm({
        bearerToken:bearer,origin:PHASE0_ORIGIN,
        nonce:req.body.nonce,csrf:req.body.csrf,
        contextSha256:req.body.contextSha256,
        explicitAction:req.body.explicitAction
      });
      const success=result.code==="PHASE0_AUTHENTICATED_INTENT_RECORDED";
      // A recorded intent is NOT a DDL/LOGIN/release authorization.
      res.status(success?200:403).json(result);
    }catch{error(res,503,"PHASE0_TRUSTED_SERVICE_UNAVAILABLE")}
  });
  return r;
}
