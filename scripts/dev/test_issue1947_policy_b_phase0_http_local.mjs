/** Genuine local Express HTTP tests, synthetic signed Hub and disk receipt.
 * No active DEV server, database, GitHub, SMTP, OTP, worker, or PROD access.
 */
import test from "node:test";
import assert from "node:assert/strict";
import {createRequire} from "node:module";
import {pathToFileURL,fileURLToPath} from "node:url";
import {join,resolve,dirname} from "node:path";
import {
  readFileSync,writeFileSync,mkdirSync,mkdtempSync,rmSync,chmodSync,
  readdirSync
} from "node:fs";
import {tmpdir} from "node:os";
import {randomUUID} from "node:crypto";
import {
  createPolicyBPhase0BootstrapIntent,PHASE0_HOST,PHASE0_EXPLICIT_ACTION
} from "./issue1947_policy_b_phase0_bootstrap_intent.mjs";
import {createPhase0PrivateAudit} from
 "./issue1947_policy_b_phase0_private_file_audit.mjs";

const repo=resolve(dirname(fileURLToPath(import.meta.url)),"../..");
const api=join(repo,"artifacts","api-server");
const req=createRequire(join(api,"package.json"));
const ts=req("typescript");
const express=req("express");
const supertest=req("supertest");
const temp=mkdtempSync(join(api,".issue1947-phase0-http-"));
const input=join(api,"src/routes/engineeringStage2PolicyBPhase0Http.ts");
const compiled=join(temp,"engineeringStage2PolicyBPhase0Http.js");
try{
 const output=ts.transpileModule(readFileSync(input,"utf8"),{
  fileName:input,reportDiagnostics:true,
  compilerOptions:{module:ts.ModuleKind.ESNext,
    target:ts.ScriptTarget.ES2022,esModuleInterop:true}
 });
 if(output.diagnostics?.some(x=>x.category===ts.DiagnosticCategory.Error))
  throw Error("PHASE0_HTTP_TYPESCRIPT_TRANSPILE_FAILED");
 writeFileSync(compiled,output.outputText);
 for(const relative of [
   "src/services/engineeringOwnerSession.ts",
   "src/services/engineeringOwnerOtpScopedOwnerRead.ts",
   "src/services/cstHubGpt02OwnerIdentityVerifier.ts",
   "src/services/engineeringStage2PolicyBPhase0TrustedOwner.ts"
 ]){
   const source=join(api,relative);
   const emitted=ts.transpileModule(readFileSync(source,"utf8"),{
     fileName:source,reportDiagnostics:true,
     compilerOptions:{target:ts.ScriptTarget.ES2022,
       module:ts.ModuleKind.ESNext,esModuleInterop:true}
   });
   if(emitted.diagnostics?.some(x=>x.category===ts.DiagnosticCategory.Error))
     throw Error("PHASE0_FULL_OWNER_HTTP_TS_TRANSPILE_FAILED");
   const file=join(temp,relative.replace(/\.ts$/,".js"));
   mkdirSync(dirname(file),{recursive:true});
   writeFileSync(file,emitted.outputText);
 }
}catch(e){rmSync(temp,{recursive:true,force:true});throw e}
const {createPhase0BootstrapHttpRouter,PHASE0_HOST:API_HOST}=await import(
 pathToFileURL(compiled).href);
const {createPhase0VerifiedOwnerPortFromTrustedPorts}=await import(
 pathToFileURL(join(temp,
  "src/services/engineeringStage2PolicyBPhase0TrustedOwner.js")).href);
const dirs=[];
test.after(()=>{
 rmSync(temp,{recursive:true,force:true});
 for(const d of dirs)rmSync(d,{recursive:true,force:true});
});
const TOKEN=()=>{
 const b=v=>Buffer.from(JSON.stringify(v)).toString("base64url");
 return [b({alg:"HS256",typ:"JWT"}),
   b({jti:randomUUID(),aud:"synthetic-local"}),
   Buffer.alloc(32,19).toString("base64url")].join(".");
};
const gateKey=Buffer.alloc(32,62).toString("base64url");
const auditKey=Buffer.alloc(32,73).toString("base64url");
async function fixture(){
 let allowed=true,reviewed=true;
 const directory=mkdtempSync(join(tmpdir(),"cst-phase0-http-disk-"));
 chmodSync(directory,0o700);dirs.push(directory);
 const store=await createPhase0PrivateAudit({
  directory,secretBase64url:auditKey
 });
 const calls={owner:0,review:0};
 const core=createPolicyBPhase0BootstrapIntent({
  secretBase64url:gateKey,
  verifyHubOwner:async()=>{calls.owner++;
    if(!allowed)return null;
    return {
      identitySource:"VERIFIED_CST_HUB_GOOGLE_SUPERADMIN",
      ownerLinked:true,ownerId:27,
      role:"owner",accountType:"internal",status:"active",
      mustChangePassword:false,verifiedAtMs:Date.now()
    };
  },
  verifyCurrentGithubReview:async()=>{calls.review++;return reviewed},
  recordDurableIntent:store.recordDurableIntent
 });
 const app=express();
 app.disable("x-powered-by");app.set("trust proxy","loopback");
 app.use(express.json({limit:"2048b",strict:true}));
 app.use("/api/phase0",createPhase0BootstrapHttpRouter({
  enabled:true,project:"xssrfshdrtdfupgqwfdw",core
 }));
 app.use((_req,res)=>res.status(404).json({error:"NOT_FOUND"}));
 const token=TOKEN();
 const post=(path,data,csrf)=>{
  let reqq=supertest(app).post("/api/phase0/"+path)
    .set("Host",API_HOST)
    .set("X-Forwarded-Proto","https")
    .set("Origin",PHASE0_HOST)
    .set("Authorization","Bearer "+token)
    .set("Content-Type","application/json");
  if(csrf)reqq=reqq.set("X-CST-Owner-CSRF",csrf);
  return reqq.send(data);
 };
 return {
  post,app,token,calls,directory,store,
  setAllowed:x=>{allowed=x},setReviewed:x=>{reviewed=x}
 };
}
const action=()=>({explicitAction:PHASE0_EXPLICIT_ACTION});
const confirmation=issue=>({
  explicitAction:PHASE0_EXPLICIT_ACTION,nonce:issue.nonce,
  csrf:issue.csrf,contextSha256:issue.contextSha256
});
test("default-OFF route refuses to construct",()=>{
 assert.throws(()=>createPhase0BootstrapHttpRouter({
  enabled:false,project:"xssrfshdrtdfupgqwfdw",
  core:{issue:async()=>({}),confirm:async()=>({})}
 }),/PHASE0_HTTP_DEFAULT_OFF_OR_TRUSTED_CORE_MISSING/);
});
test("real HTTP issue, confirm, disk receipt and replay remain release NO_GO",async()=>{
 const x=await fixture();
 const issue=await x.post("issue",action());
 assert.equal(issue.status,200,JSON.stringify(issue.body));
 assert.equal(issue.body.code,"PHASE0_CHALLENGE_ISSUED");
 assert.equal(issue.body.canApplySchema,false);
 assert.equal(issue.headers["cache-control"],"private, no-store");
 const result=await x.post("confirm",confirmation(issue.body),issue.body.csrf);
 assert.equal(result.status,200,JSON.stringify(result.body));
 assert.equal(result.body.code,"PHASE0_AUTHENTICATED_INTENT_RECORDED");
 assert.equal(result.body.canApplySchema,false);
 assert.equal(result.body.policyBOtpRecorded,false);
 assert.equal(result.body.releaseAuthorized,false);
 const receipt=await x.store.verifyReceipt(
   result.body.receiptId,result.body.payloadSha256);
 assert.equal(receipt.verified,true);
 const replay=await x.post("confirm",confirmation(issue.body),issue.body.csrf);
 assert.equal(replay.status,403);
 assert.equal(replay.body.canApplySchema,false);
 assert.equal(readdirSync(x.directory).length,1);
});
test("plain HTTP without trusted loopback TLS context is refused",async()=>{
 const x=await fixture(),r=await supertest(x.app)
   .post("/api/phase0/issue")
   .set("Host",API_HOST).set("Origin",PHASE0_HOST)
   .set("Authorization","Bearer "+x.token).send(action());
 assert.equal(r.status,404);assert.equal(x.calls.owner,0);
});
test("wrong Host and Origin prevent any trusted Owner lookup",async()=>{
 const x=await fixture();
 const wrongHost=await x.post("issue",action()).set("Host","prod.example.com");
 assert.equal(wrongHost.status,404);
 const wrongOrigin=await x.post("issue",action()).set("Origin","https://prod.example.com");
 assert.equal(wrongOrigin.status,404);assert.equal(x.calls.owner,0);
});
test("cookie or extra spoofed Forwarded headers are refused",async()=>{
 const x=await fixture();
 assert.equal((await x.post("issue",action()).set("Cookie","Owner=true")).status,404);
 assert.equal((await x.post("issue",action()).set("Forwarded","proto=https")).status,404);
 assert.equal(x.calls.owner,0);
});
test("invalid auth and caller-supplied role bypass refused before core",async()=>{
 const x=await fixture();
 assert.equal((await x.post("issue",action())
   .set("Authorization","Bearer fake")).status,404);
 assert.equal((await x.post("issue",{...action(),role:"owner",approved:true})).status,400);
 assert.equal(x.calls.owner,0);
});
test("wrong explicit bootstrap-only scope cannot issue challenge",async()=>{
 const x=await fixture();
 const res=await x.post("issue",{
  explicitAction:"ACCEPT_REDUCED_REVIEWER_PROVENANCE"
 });
 assert.equal(res.status,400);assert.equal(x.calls.owner,0);
});
test("Owner revoked between issue and confirm leaves zero receipt",async()=>{
 const x=await fixture(),i=await x.post("issue",action());
 assert.equal(i.status,200);
 x.setAllowed(false);
 const denial=await x.post("confirm",confirmation(i.body),i.body.csrf);
 assert.equal(denial.status,403);
 assert.equal(readdirSync(x.directory).length,0);
});
test("GitHub source review revoked between issue and confirm leaves zero receipt",async()=>{
 const x=await fixture(),i=await x.post("issue",action());
 assert.equal(i.status,200);
 x.setReviewed(false);
 const denial=await x.post("confirm",confirmation(i.body),i.body.csrf);
 assert.equal(denial.status,403);
 assert.equal(readdirSync(x.directory).length,0);
});
test("tampered or missing anti-CSRF header refuses confirmation",async()=>{
 const x=await fixture(),i=await x.post("issue",action());
 assert.equal(i.status,200);
 const bad=await x.post("confirm",confirmation(i.body),"0".repeat(64));
 assert.equal(bad.status,403);
 assert.equal(x.calls.owner,1);
 const good=await x.post("confirm",confirmation(i.body),i.body.csrf);
 assert.equal(good.status,200);
});
test("wrong purpose cannot use HTTP for login role, SQL or worker",async()=>{
 const x=await fixture();
 const wrong=await x.post("issue",{explicitAction:"GRANT_LOGIN_AND_DISPATCH"});
 assert.equal(wrong.status,400);
 const path=await supertest(x.app).post("/api/phase0/apply-sql");
 assert.equal(path.status,404);
 assert.equal(x.calls.owner,0);
});

test("real existing Owner resolver → Phase-0 HTTP → private durable receipt E2E",async()=>{
 const directory=mkdtempSync(join(tmpdir(),"cst-phase0-joined-pipeline-"));
 chmodSync(directory,0o700);dirs.push(directory);
 const audit=await createPhase0PrivateAudit({
   directory,secretBase64url:auditKey
 });
 let ownerStatus="active",hubLink=true,githubReview=true;
 const calls=[];
 const verifier=createPhase0VerifiedOwnerPortFromTrustedPorts({
   expectedOwnerId:27,
   verifyHubGoogleSession:async token=>{
     calls.push("signed-hub");
     assert.match(token,/^[A-Za-z0-9_-]+\./);
     return {
       id:"google_synthetic-qa-01",email:"owner@example.test",
       role:"super_admin",authSource:"supabase_google_identity",
       authSupabaseId:"11111111-1111-4111-8111-111111111111",
       authVerifiedAt:Date.now()
     };
   },
   verifyHubOwnerLink:async()=>{
     calls.push("hub-owner-link");return hubLink;
   },
   lookupOwner:async email=>{
     calls.push("restricted-owner-read");
     assert.equal(email,"owner@example.test");
     return {id:27,email,role:"owner",
       accountType:"internal",status:ownerStatus,
       mustChangePassword:false};
   }
 });
 const core=createPolicyBPhase0BootstrapIntent({
   secretBase64url:gateKey,
   verifyHubOwner:verifier.verifyHubOwner,
   verifyCurrentGithubReview:async()=>{
     calls.push("trusted-github-current-head");return githubReview;
   },
   recordDurableIntent:audit.recordDurableIntent
 });
 const app=express();app.set("trust proxy","loopback");
 app.use(express.json({limit:"2048b",strict:true}));
 app.use("/api/phase0",createPhase0BootstrapHttpRouter({
   enabled:true,project:"xssrfshdrtdfupgqwfdw",core
 }));
 const token=TOKEN();
 const post=(path,data,csrf)=>{
   let r=supertest(app).post("/api/phase0/"+path)
     .set("Host",API_HOST).set("X-Forwarded-Proto","https")
     .set("Origin",PHASE0_HOST)
     .set("Authorization","Bearer "+token)
     .set("Content-Type","application/json");
   if(csrf)r=r.set("X-CST-Owner-CSRF",csrf);
   return r.send(data);
 };
 const first=await post("issue",action());
 assert.equal(first.status,200,JSON.stringify(first.body));
 assert.deepEqual(calls,[
   "signed-hub","hub-owner-link","restricted-owner-read",
   "trusted-github-current-head"
 ]);
 const accepted=await post("confirm",confirmation(first.body),first.body.csrf);
 assert.equal(accepted.status,200,JSON.stringify(accepted.body));
 assert.equal(accepted.body.code,"PHASE0_AUTHENTICATED_INTENT_RECORDED");
 assert.equal(calls.filter(x=>x==="signed-hub").length,2);
 assert.equal(calls.filter(x=>x==="restricted-owner-read").length,2);
 assert.equal((await audit.verifyReceipt(
  accepted.body.receiptId,accepted.body.payloadSha256)).verified,true);
 assert.equal(accepted.body.canApplySchema,false);
 assert.equal(accepted.body.policyBOtpRecorded,false);
 assert.equal(accepted.body.prodAuthorized,false);
 const repeated=await post("confirm",confirmation(first.body),first.body.csrf);
 assert.equal(repeated.status,403);
 assert.equal(readdirSync(directory).length,1);
 // Newly revoked owner identity must block fresh challenge.
 ownerStatus="suspended";
 const revoked=await post("issue",action());
 assert.equal(revoked.status,403);
 assert.equal(readdirSync(directory).length,1);
});

test("proxy TLS metadata must be exactly one trusted HTTPS value",async()=>{
 const x=await fixture();
 const missing=await x.post("issue",action()).unset("X-Forwarded-Proto");
 assert.equal(missing.status,404);
 const wrong=await x.post("issue",action()).set("X-Forwarded-Proto","http");
 assert.equal(wrong.status,404);
 const duplicatedValue=await x.post("issue",action())
   .set("X-Forwarded-Proto","https, http");
 assert.equal(duplicatedValue.status,404);
 const commaSame=await x.post("issue",action())
   .set("X-Forwarded-Proto","https,https");
 assert.equal(commaSame.status,404);
 const mixedCase=await x.post("issue",action())
   .set("X-Forwarded-Proto","HTTPS");
 assert.equal(mixedCase.status,404);
 assert.equal(x.calls.owner,0);
 assert.equal(x.calls.review,0);
 assert.equal(readdirSync(x.directory).length,0);
});
