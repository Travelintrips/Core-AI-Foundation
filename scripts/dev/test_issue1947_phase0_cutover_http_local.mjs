/**
 * Isolated REAL Express HTTP tests for unmounted cutover approval endpoint.
 * Synthetic core; no emails, real Google API, database or DEV service.
 */
import test from "node:test";
import assert from "node:assert/strict";
import {createRequire} from "node:module";
import {readFileSync,writeFileSync,mkdtempSync,rmSync} from "node:fs";
import {join,dirname,resolve} from "node:path";
import {tmpdir} from "node:os";
import {pathToFileURL,fileURLToPath} from "node:url";
const repo=resolve(dirname(fileURLToPath(import.meta.url)),"../..");
const api=join(repo,"artifacts","api-server");
const req=createRequire(join(api,"package.json"));
const ts=req("typescript");
const express=req("express");
const supertest=req("supertest");
const limiterModule=req("express-rate-limit");
const limit=limiterModule.default??limiterModule.rateLimit??limiterModule;
globalThis.__cutoverExpress=express;
globalThis.__cutoverRateLimit=limit;
const tmp=mkdtempSync(join(tmpdir(),"cst-phase0-cutover-http-"));
const source=join(api,"src","routes","engineeringPhase0CutoverHttpCandidate.ts");
let output=ts.transpileModule(readFileSync(source,"utf8"),{
  fileName:source,reportDiagnostics:true,
  compilerOptions:{target:ts.ScriptTarget.ES2022,
    module:ts.ModuleKind.ESNext,esModuleInterop:true}
});
assert.equal(output.diagnostics.filter(x=>x.category===ts.DiagnosticCategory.Error).length,0);
let text=output.outputText;
text=text.replace(/import\s*\{\s*Router\s*\}\s*from\s*"express";?/,
  "const { Router } = globalThis.__cutoverExpress;");
text=text.replace(/import\s+rateLimit\s+from\s+"express-rate-limit";?/,
  "const rateLimit = globalThis.__cutoverRateLimit;");
assert.ok(text.includes("globalThis.__cutoverExpress"));
assert.ok(text.includes("globalThis.__cutoverRateLimit"));
assert.ok(!text.includes('from "express"'));
writeFileSync(join(tmp,"router.mjs"),text);
const {createPhase0CutoverHttpCandidate}=await import(
  pathToFileURL(join(tmp,"router.mjs")).href);
test.after(()=>{rmSync(tmp,{recursive:true,force:true});
  delete globalThis.__cutoverExpress;delete globalThis.__cutoverRateLimit;});
const ORIGIN="https://dev-ai-task.cstlogistic.co.id";
const HOST="dev-ai-task.cstlogistic.co.id";
const ACTION="APPROVE_DEV_PHASE0_RUNTIME_CUTOVER_ONLY";
const jwt="a".repeat(45)+"."+"b".repeat(45)+"."+"c".repeat(45);
const csrf="a".repeat(64);
const cid="11111111-1111-4111-8111-111111111111";
const issueBody={explicitAction:ACTION};
const confirmBody={challengeId:cid,otp:"12345678",explicitAction:ACTION};
function fixture(override={}){
  const calls=[];
  const core={
    issue:async x=>{calls.push(["issue",x]);return {
      code:"CUTOVER_OTP_SENT",cutoverIntentRecorded:false,
      releaseAuthorized:false,devRuntimeActivated:false
    }},
    confirm:async x=>{calls.push(["confirm",x]);return {
      code:"CUTOVER_INTENT_RECORDED",cutoverIntentRecorded:true,
      releaseAuthorized:false,devRuntimeActivated:false
    }},
    ...override
  };
  const app=express();
  app.set("trust proxy","loopback");
  app.use(express.json({strict:true,limit:"2kb"}));
  app.use("/api/cst-owner-phase0/cutover",
    createPhase0CutoverHttpCandidate({
      enabled:true,project:"xssrfshdrtdfupgqwfdw",core
    }));
  return {app,calls};
}
function post(app,which="issue"){
  return supertest(app).post("/api/cst-owner-phase0/cutover/"+which)
    .set("Host",HOST).set("Origin",ORIGIN)
    .set("Authorization","Bearer "+jwt)
    .set("X-CST-Owner-CSRF",csrf)
    .set("X-Forwarded-Proto","https")
    .set("Content-Type","application/json");
}
test("OFF and untrusted core refuse to construct router",()=>{
  assert.throws(()=>createPhase0CutoverHttpCandidate(),
    /CUTOVER_HTTP_DEFAULT_OFF_OR_UNTRUSTED_CORE/);
  assert.throws(()=>createPhase0CutoverHttpCandidate({
    enabled:true,project:"xssrfshdrtdfupgqwfdw",core:{issue:async()=>null}
  }),/CUTOVER_HTTP_DEFAULT_OFF_OR_UNTRUSTED_CORE/);
});
test("valid trusted HTTPS issue reaches only supplied cutover core",async()=>{
  const {app,calls}=fixture();
  const r=await post(app).send(issueBody);
  assert.equal(r.status,202);assert.equal(r.body.code,"CUTOVER_OTP_SENT");
  assert.equal(r.body.releaseAuthorized,false);
  assert.equal(calls.length,1);
  assert.equal(calls[0][1].token,jwt);
  assert.equal(calls[0][1].origin,ORIGIN);
  assert.equal(calls[0][1].csrf,csrf);
  assert.match(r.headers["cache-control"],/no-store/);
});
test("valid confirm returns intent only, never actual runtime activation",async()=>{
  const {app,calls}=fixture();
  const r=await post(app,"confirm").send(confirmBody);
  assert.equal(r.status,200);assert.equal(r.body.code,"CUTOVER_INTENT_RECORDED");
  assert.equal(r.body.releaseAuthorized,false);assert.equal(r.body.devRuntimeActivated,false);
  assert.equal(calls.length,1);
  assert.equal(calls[0][1].challengeId,cid);
  assert.equal(calls[0][1].otp,"12345678");
});
test("plain HTTP and missing trusted TLS proxy are refused",async()=>{
  const {app,calls}=fixture();
  const r=await post(app).set("X-Forwarded-Proto","http").send(issueBody);
  assert.equal(r.status,404);assert.equal(calls.length,0);
  const absent=await post(app).unset("X-Forwarded-Proto").send(issueBody);
  assert.equal(absent.status,404);assert.equal(calls.length,0);
});
test("spoofed host/origin and extra cookie deny before core",async()=>{
  const {app,calls}=fixture();
  assert.equal((await post(app).set("Host","prod.example").send(issueBody)).status,404);
  assert.equal((await post(app).set("Origin","https://prod.example").send(issueBody)).status,404);
  assert.equal((await post(app).set("Cookie","session=fake").send(issueBody)).status,404);
  assert.equal(calls.length,0);
});
test("client Forwarded metadata and forwarded-host are refused",async()=>{
  const {app,calls}=fixture();
  assert.equal((await post(app).set("Forwarded","proto=https").send(issueBody)).status,404);
  assert.equal((await post(app).set("X-Forwarded-Host",HOST).send(issueBody)).status,404);
  assert.equal(calls.length,0);
});
test("non bearer or missing CSRF header is refused",async()=>{
  const {app,calls}=fixture();
  assert.equal((await post(app).set("Authorization","Basic x").send(issueBody)).status,404);
  assert.equal((await post(app).unset("X-CST-Owner-CSRF").send(issueBody)).status,404);
  assert.equal(calls.length,0);
});
test("wrong action, unknown keys, array body, and malformed OTP are denied",async()=>{
  const {app,calls}=fixture();
  assert.equal((await post(app).send({explicitAction:"APPROVE_PROD"})).status,400);
  assert.equal((await post(app).send({...issueBody,releaseAuthorized:true})).status,400);
  assert.equal((await post(app).send([issueBody])).status,400);
  assert.equal((await post(app,"confirm").send({...confirmBody,otp:"1234"})).status,400);
  assert.equal((await post(app,"confirm").send({...confirmBody,challengeId:"fake"})).status,400);
  assert.equal(calls.length,0);
});
test("GET and other methods never expose OTP controls",async()=>{
  const {app,calls}=fixture();
  const r=await supertest(app).get("/api/cst-owner-phase0/cutover/issue");
  assert.equal(r.status,404);assert.equal(calls.length,0);
});
test("trusted backend errors are redacted and do not grant release",async()=>{
  const {app}=fixture({issue:async()=>{throw Error("REAL_SMTP_PASSWORD_HIDDEN")}});
  const r=await post(app).send(issueBody);
  assert.equal(r.status,503);assert.equal(r.body.releaseAuthorized,false);
  assert.doesNotMatch(r.text,/SMTP_PASSWORD/);
});
test("backend rejected Owner remains 403 and never release",async()=>{
  const {app}=fixture({issue:async()=>({code:"CUTOVER_OWNER_NOT_VERIFIED",
    cutoverIntentRecorded:false,releaseAuthorized:false})});
  const r=await post(app).send(issueBody);
  assert.equal(r.status,403);assert.equal(r.body.releaseAuthorized,false);
});
