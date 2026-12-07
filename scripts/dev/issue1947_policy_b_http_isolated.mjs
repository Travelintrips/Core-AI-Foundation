/**
 * CST-DEV Policy B purpose-only HTTP fixture, strictly local and default-OFF.
 *
 * DO NOT import into app.ts or any production runtime. This has no listener;
 * isolated tests explicitly bind a new node:http server to 127.0.0.1.
 *
 * This is NOT an authenticated CST-DEV Owner login or live email/DB service:
 * core ports supplied by tests are synthetic. Never use with real credentials.
 */
import {POLICY_B_ORIGIN} from "../../artifacts/api-server/src/services/engineeringStage2PolicyBOwnerConsentCore.ts";

const LIMIT=2048;
const validKeys=(v,keys)=>
 v && typeof v==="object" && !Array.isArray(v) &&
 Object.keys(v).sort().join("|")===keys.slice().sort().join("|");
const headerCount=(req,name)=>{
 const headers=req.rawHeaders??[];
 let n=0;
 for(let i=0;i<headers.length;i+=2)
  if(headers[i].toLowerCase()===name)n++;
 return n;
};
const respond=(res,status,body)=>{
 res.writeHead(status,{
  "content-type":"application/json; charset=utf-8",
  "cache-control":"private, no-store",
  "pragma":"no-cache",
  "x-content-type-options":"nosniff",
 });
 res.end(JSON.stringify(body));
};
const codeStatus=code=>
 code==="OTP_SENT"?202:
 code==="RECEIPT_RECORDED"||code==="RECEIPT_FOUND"?200:
 code==="NOT_AUTHORIZED"||code==="CSRF_INVALID"?403:
 code==="INPUT_INVALID"?400:
 code==="OTP_INVALID"?401:
 code==="EXPIRED_OR_REPLAYED"||code==="CONTEXT_MISMATCH"||
 code==="CONTEXT_INVALID"?409:503;

export function makeIsolatedPolicyBHttpHandler(core,{enabled=false,expectedPort=null}={}){
 if(typeof core?.issue!=="function"||typeof core?.confirm!=="function"||
   typeof core?.readback!=="function"||!Number.isInteger(expectedPort)||
   expectedPort<=1024||expectedPort>65535){
  throw Error("ISOLATED_HTTP_TRUSTED_PORTS_REQUIRED");
 }
 return async(req,res)=>{
  if(!enabled)return respond(res,503,{error:"ISOLATED_POLICY_B_OFF"});
  try{
   const client=req.socket?.remoteAddress;
   if(client!=="127.0.0.1"&&client!=="::ffff:127.0.0.1"){
    return respond(res,404,{error:"NOT_FOUND"});
   }
   if(req.method!=="POST" || !["/issue","/confirm","/readback"].includes(req.url)){
    return respond(res,404,{error:"NOT_FOUND"});
   }
   if(headerCount(req,"host")!==1||
      req.headers.host!=="127.0.0.1:"+expectedPort||
      headerCount(req,"origin")!==1||req.headers.origin!==POLICY_B_ORIGIN||
      headerCount(req,"authorization")!==1||
      headerCount(req,"x-cst-owner-csrf")!==1||
      headerCount(req,"content-type")!==1||
      req.headers["content-type"]!=="application/json"||
      headerCount(req,"cookie")!==0||
      headerCount(req,"transfer-encoding")!==0||
      headerCount(req,"x-forwarded-host")!==0||
      headerCount(req,"x-forwarded-proto")!==0){
    return respond(res,403,{error:"OWNER_TRANSPORT_CONTEXT_INVALID"});
   }
   const a=req.headers.authorization??"";
   if(typeof a!=="string" || !/^Bearer [A-Za-z0-9._-]{48,8192}$/.test(a)){
    return respond(res,403,{error:"OWNER_SESSION_INVALID"});
   }
   const length=req.headers["content-length"];
   if(typeof length!=="string"||!/^(0|[1-9][0-9]{0,3})$/.test(length)||
      Number(length)>LIMIT){
    return respond(res,413,{error:"BODY_SIZE_OR_ENCODING_INVALID"});
   }
   const chunks=[];
   let size=0;
   for await (const chunk of req){
    size+=chunk.length;
    if(size>LIMIT)return respond(res,413,{error:"BODY_TOO_LARGE"});
    chunks.push(chunk);
   }
   if(size!==Number(length))
    return respond(res,400,{error:"BODY_LENGTH_MISMATCH"});
   let body;
   try{body=JSON.parse(Buffer.concat(chunks).toString("utf8"))}
   catch{return respond(res,400,{error:"BAD_JSON"})}
   const input={
    sessionToken:a.slice(7),
    origin:POLICY_B_ORIGIN,
    csrf:req.headers["x-cst-owner-csrf"],
   };
   let answer;
   if(req.url==="/issue"){
    if(!validKeys(body,["decision","riskNoticeAcknowledged"]))
      return respond(res,400,{error:"ISSUE_BODY_SCHEMA_INVALID"});
    answer=await core.issue(input,body.decision,body.riskNoticeAcknowledged);
   }else if(req.url==="/confirm"){
    if(!validKeys(body,["challengeId","decision","otp"]))
      return respond(res,400,{error:"CONFIRM_BODY_SCHEMA_INVALID"});
    answer=await core.confirm(input,body.challengeId,body.decision,body.otp);
   }else{
    if(!validKeys(body,["challengeId"]))
      return respond(res,400,{error:"READBACK_BODY_SCHEMA_INVALID"});
    answer=await core.readback(input,body.challengeId);
   }
   return respond(res,codeStatus(answer.code),answer);
  }catch{
   return respond(res,503,{error:"ISOLATED_POLICY_B_FAIL_CLOSED"});
  }
 };
}
