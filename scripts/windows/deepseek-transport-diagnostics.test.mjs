import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {spawn} from "node:child_process";
import {fileURLToPath,pathToFileURL} from "node:url";
import {createServer} from "node:http";
import {describeTransportError,describeRequestFailure,shouldRetryResultDelivery,resultDeliveryOutcome} from "./deepseek-transport-diagnostics.mjs";
const id="f9081674-7575-4cb3-a627-d51c264f7ef5";
const token="SYNTHETIC_ONLY_NO_REAL_CREDENTIAL";
const entry=path.join(path.dirname(fileURLToPath(import.meta.url)),"openclaw-pc-dev-consumer.mjs");
test("allowlisted diagnostics distinguish categories without raw error data",()=>{
 for(const [code,category] of Object.entries({ENOTFOUND:"DNS",CERT_HAS_EXPIRED:"TLS",ETIMEDOUT:"TIMEOUT",UND_ERR_PROXY:"PROXY",ERR_INVALID_URL:"CONFIGURATION",ECONNRESET:"TRANSPORT"})){
  const err=new TypeError(token,{cause:Object.assign(Error(token),{code})});
  const result=describeTransportError(err);
  assert.match(result,new RegExp("category="+category));
  assert.ok(!result.includes(token));
 }
 assert.equal(describeTransportError(Object.assign(Error(token),{code:token})),"type=Error category=UNKNOWN code=NONE");
});
test("real local socket reset is diagnosed without response data",async t=>{
 const server=createServer((req,res)=>req.socket.destroy());
 await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
 t.after(()=>{server.closeAllConnections();server.close();});
 await assert.rejects(fetch("http://127.0.0.1:"+server.address().port),error=>{
  assert.match(describeTransportError(error),/category=TRANSPORT/);
  return true;
 });
});
test("HTTP redirects and terminal 4xx do not retry",()=>{
 for(const status of [301,302,307,308,400,401,403,404,409,407,429]){
  const err=Object.assign(Error(token),{httpStatus:status});
  assert.equal(shouldRetryResultDelivery(err),false);assert.ok(!describeRequestFailure(err).includes(token));
 }
 assert.equal(shouldRetryResultDelivery(Object.assign(Error(token),{httpStatus:503})),true);
 assert.equal(shouldRetryResultDelivery(Object.assign(Error(token),{code:"CERT_HAS_EXPIRED"})),false);
});
test("explicit aborts cannot trigger a second result delivery",()=>{
 for(const error of [new DOMException("cancelled","AbortError"),Object.assign(Error("cancelled"),{code:"UND_ERR_ABORTED"}),new TypeError("nested",{cause:Object.assign(Error("cancelled"),{name:"AbortError",code:"ECONNRESET"})})]){
  assert.match(describeTransportError(error),/ABORTED/);assert.equal(shouldRetryResultDelivery(error),false);
 }
 assert.equal(shouldRetryResultDelivery(new DOMException("timeout","TimeoutError")),true);
});
test("unverified delivery cannot produce reported command or success exit",()=>{
 assert.deepEqual(resultDeliveryOutcome(false,id),{exitCode:1,marker:"UNDELIVERED "+id+" -- requires claim recovery"});
 assert.deepEqual(resultDeliveryOutcome(true,id),{exitCode:0,marker:"reported command "+id});
 assert.throws(()=>resultDeliveryOutcome(true,token),/COMMAND_ID_INVALID/);
});
function runSynthetic(t,{mode}){
 const home=fs.mkdtempSync(path.join(os.tmpdir(),"cst-consumer-no-provider-"));
 t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
 const preload=path.join(home,"guard.mjs");
 fs.writeFileSync(preload,[
  'import os from "node:os";import path from "node:path";',
  'if(path.resolve(os.homedir())!==path.resolve(process.env.CST_TEST_HOME))throw Error("SYNTHETIC_HOME_MISMATCH");',
  'let claims=0,results=0;',
  'globalThis.fetch=async(url,init)=>{',
  ' if(typeof url!=="string"||!url.startsWith("https://127.0.0.1:18445/api/")||init?.method!=="POST"||init?.redirect!=="manual"||init?.headers?.Authorization!=="Bearer '+token+'")throw Error("UNEXPECTED_NETWORK_DENIED");',
  ' if(url.endsWith("/work/claim")){claims++;console.log("SYNTHETIC_CLAIM_COUNT="+claims);return Response.json({commandId:"'+id+'",claimToken:"SYNTHETIC_CLAIM",metadata:{}});}',
  ' if(url.endsWith("/work/'+id+'/result")){results++;console.log("SYNTHETIC_RESULT_COUNT="+results);return new Response("'+token+'",{status:401});}',
  ' throw Error("UNEXPECTED_NETWORK_DENIED");',
  '};'
 ].join("\n"));
 const env={SystemRoot:process.env.SystemRoot,PATH:path.dirname(process.execPath),TEMP:home,TMP:home,USERPROFILE:home,HOME:home,LOCALAPPDATA:home,CST_TEST_HOME:home,AI_CORE_OPENCLAW_REVIEW_WORKER_ID:"openclaw-pchp-dev",AI_CORE_OPENCLAW_CLIENT_ID:"openclaw-pchp-dev",AI_CORE_BASE_URL:mode==="wrong-base"?"https://mock.invalid/api":"https://127.0.0.1:18445/api",AI_CORE_SCOPED_AGENT_TOKEN:token,AI_CORE_OPENCLAW_TARGET_COMMAND_ID:mode==="missing-target"?"":id};
 return new Promise((resolve,reject)=>{
  const child=spawn(process.execPath,["--import",pathToFileURL(preload).href,entry],{env,windowsHide:true,stdio:["ignore","pipe","pipe"]});
  let stdout="",stderr="";child.stdout.on("data",d=>stdout+=d);child.stderr.on("data",d=>stderr+=d);
  const timer=setTimeout(()=>{child.kill();reject(Error("SYNTHETIC_PROCESS_TIMEOUT"));},5000);
  child.on("error",e=>{clearTimeout(timer);reject(e);});child.on("close",code=>{clearTimeout(timer);resolve({code,stdout,stderr});});
 });
}
test("PCHP exact-command and canary restrictions remain enforced",async t=>{
 for(const [mode,marker] of [["wrong-base","PCHP_REVIEW_CANARY_ONLY"],["missing-target","EXPLICIT_TARGET_COMMAND_REQUIRED"]]){
  const r=await runSynthetic(t,{mode});
  assert.notEqual(r.code,0);assert.match(r.stderr,new RegExp(marker));assert.doesNotMatch(r.stdout,/SYNTHETIC_CLAIM_COUNT/);
 }
});
test("actual consumer with mocked PCHP fail-closed result: 401 no retry and no false report",async t=>{
 const r=await runSynthetic(t,{mode:"rejected"});
 assert.equal(r.code,1,r.stderr);assert.match(r.stdout,/SYNTHETIC_CLAIM_COUNT=1/);
 assert.match(r.stdout,/SYNTHETIC_RESULT_COUNT=1/);assert.doesNotMatch(r.stdout,/SYNTHETIC_RESULT_COUNT=2/);
 assert.match(r.stdout,/HTTP status=401 category=AUTH/);assert.match(r.stdout,/UNDELIVERED /);
 assert.doesNotMatch(r.stdout,/reported command/);assert.ok(!r.stdout.includes(token));
});
