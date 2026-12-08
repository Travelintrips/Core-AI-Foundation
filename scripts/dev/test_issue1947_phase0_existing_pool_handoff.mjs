/**
 * CST-DEV Phase-0 local-only Owner Pool handoff.
 * Does NOT import or alter live OTP, send mail, issue challenges, or deploy.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL, fileURLToPath } from "node:url";
import { auditPolicyBOwnerChannel } from "./issue1947_policy_b_owner_channel_audit.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const api = join(root, "artifacts", "api-server");
const require = createRequire(join(api, "package.json"));
const ts = require("typescript");
const express = require("express");
const supertest = require("supertest");
const source = join(api, "src", "services", "engineeringOwnerOtpPhase0PoolHandoff.ts");
const runtime = readFileSync(join(api, "src", "engineering-owner-otp-phase0-candidate-runtime.ts"), "utf8");
const legacyRuntime = readFileSync(join(api, "src", "engineering-owner-otp-runtime.ts"), "utf8");
const legacyStandalone = readFileSync(join(api, "src", "engineering-owner-otp-standalone.ts"), "utf8");
const tmp = mkdtempSync(join(tmpdir(), "issue1947-handoff-"));
let make;
try {
 const emitted = ts.transpileModule(readFileSync(source, "utf8"), {
   fileName: source, reportDiagnostics: true,
   compilerOptions: { target: ts.ScriptTarget.ES2022,
     module: ts.ModuleKind.ESNext, esModuleInterop: true }
 });
 assert.ok(!emitted.diagnostics?.some(d =>
   d.category === ts.DiagnosticCategory.Error), "TypeScript syntax");
 const file = join(tmp, "bridge.mjs");
 writeFileSync(file, emitted.outputText);
 make = (await import(pathToFileURL(file).href)).createPhase0OtpPoolHandoff;
} catch (error) {
 rmSync(tmp, {recursive: true, force: true});
 throw error;
}
test.after(() => rmSync(tmp, {recursive: true, force: true}));
const owner = Object.freeze({
 id: 27, email: "synthetic-owner@example.test", role: "owner",
 accountType: "internal", status: "active", mustChangePassword: false
});
const pool = id => ({ options: {max:1}, query: async () => ({rows:[]}), id });
const next = () => {throw Error("UNEXPECTED_NEXT")};
function mockResponse() {
 const data = {status:0,body:null,headers:{}};
 const res = {
  set(k,v) { data.headers[k]=v; return this },
  status(v) { data.status=v; return this },
  json(v) { data.body=v; return this }
 };
 return {data,res};
}
const valid = overrides => ({
 enabled:true,expectedOwnerId:27,
 lookupOwnerById:async()=>owner,
 lookupOwnerByEmail:async()=>owner,
 prepare:async()=>((req,res)=>res.status(202).json({bootstrapIntentOnly:true,
     releaseAuthorized:false})),
 ...overrides
});
const flush = async () => {
 for(let i=0;i<8;i++) await Promise.resolve();
};
test("disabled: no module/DB/route side effects and preserves legacy Owner",async()=>{
 let calls=0;
 const h=make(valid({enabled:false,prepare:async()=>{calls++;return null}}));
 assert.equal(await h.lookupOwnerById(pool(1),27),owner);
 await flush();
 assert.equal(h.state(),"OFF");
 assert.equal(calls,0);
 const {res,data}=mockResponse();
 h.router({},res,next);
 assert.deepEqual(data.body,{error:"NOT_FOUND"});
 assert.equal(data.status,404);
 assert.equal(data.headers["Cache-Control"],"private, no-store");
});
test("not initialized before pinned Owner lookup: deny instead of guessing",()=>{
 const h=make(valid());
 const {res,data}=mockResponse();
 h.router({},res,next);
 assert.equal(data.status,503);
 assert.deepEqual(data.body,{error:"PHASE0_NOT_READY"});
 assert.equal(h.state(),"WAITING_OWNER");
});
test("valid Owner callback captures identical Pool; OTP lookup never waits",async()=>{
 const p=pool(1);
 let observed,builds=0,proceed;
 const gate=new Promise(r=>{proceed=r});
 const h=make(valid({prepare:async(again)=>{
  builds++;observed=again;return gate;
 }}));
 assert.equal(await h.lookupOwnerById(p,27),owner);
 await flush();
 assert.equal(observed,p);
 assert.equal(builds,1);
 assert.equal(h.state(),"VERIFYING_SOURCE");
 const before=mockResponse();
 h.router({},before.res,next);
 assert.equal(before.data.status,503);
 proceed((req,res)=>res.status(202).json({bootstrapIntentOnly:true,
   canApplySchema:false,releaseAuthorized:false}));
 await flush();
 assert.equal(h.state(),"READY");
 const after=mockResponse();
 h.router({},after.res,next);
 assert.equal(after.data.status,202);
 assert.equal(after.data.body.releaseAuthorized,false);
 assert.equal(await h.lookupOwnerById(p,27),owner);
 await flush();
 assert.equal(builds,1);
});
test("valid Hub-linked Owner email callback shares same existing Pool",async()=>{
 const p=pool(1),seen=[];
 const h=make(valid({lookupOwnerByEmail:async(pool,email)=>{
  seen.push({pool,email});return owner;
 },prepare:async(given)=>{
  seen.push({given});return (req,res)=>res.status(202).json({ok:true});
 }}));
 assert.equal(await h.lookupOwnerByEmail(p,owner.email),owner);
 await flush();
 assert.equal(h.state(),"READY");
 assert.equal(seen[0].pool,p);
 assert.equal(seen[1].given,p);
});
test("unverified/foreign/inactive/changed-password identities cannot initiate",async()=>{
 for(const item of [
  null,{...owner,id:28},{...owner,role:"admin"},
  {...owner,accountType:"tenant"},{...owner,status:"inactive"},
  {...owner,mustChangePassword:true}
 ]) {
  let attempted=0;
  const h=make(valid({lookupOwnerById:async()=>item,
   prepare:async()=>{attempted++;throw Error("MUST_NOT_LOAD")}}));
  assert.equal(await h.lookupOwnerById(pool(1),27),item);
  await flush();
  assert.equal(h.state(),"WAITING_OWNER");
  assert.equal(attempted,0);
 }
});
test("invalid/unbounded Pool fails closed; never constructs second connection",async()=>{
 for(const bad of [
  null,{}, {options:{max:2},query:async()=>({rows:[]})},
  {options:{max:1},query:"not-a-function"}
 ]) {
  let attempts=0;
  const h=make(valid({prepare:async()=>{attempts++;return null}}));
  assert.equal(await h.lookupOwnerById(bad,27),owner);
  await flush();
  assert.equal(h.state(),"DENIED");
  assert.equal(attempts,0);
  const {res,data}=mockResponse();
  h.router({},res,next);
  assert.equal(data.status,503);
 }
});
test("failed/undefined preparation is fail-closed and leaves legacy login working",async()=>{
 for(const prepare of [
  async()=>null,async()=>{throw Error("BAD_SECRET_MUST_NOT_LEAK")}
 ]) {
  const h=make(valid({prepare}));
  const p=pool(1);
  assert.equal(await h.lookupOwnerById(p,27),owner);
  await flush();
  assert.equal(h.state(),"DENIED");
  assert.equal(await h.lookupOwnerById(p,27),owner);
  const {res,data}=mockResponse();
  h.router({},res,next);
  assert.equal(data.status,503);
  assert.ok(!JSON.stringify(data).includes("BAD_SECRET"));
 }
});
test("unexpected second Pool denies Phase-0, even if prior router was ready",async()=>{
 const h=make(valid());
 await h.lookupOwnerById(pool(1),27);
 await flush();
 assert.equal(h.state(),"READY");
 await h.lookupOwnerById(pool(2),27);
 await flush();
 assert.equal(h.state(),"DENIED");
 const {res,data}=mockResponse();
 h.router({},res,next);
 assert.equal(data.status,503);
});
test("two concurrent Owner lookups must trigger only one initialization",async()=>{
 const p=pool(1);
 let called=0;
 const h=make(valid({prepare:async()=>{called++;
  return (req,res)=>res.status(200).json({ok:true})}}));
 await Promise.all([h.lookupOwnerById(p,27),
   h.lookupOwnerByEmail(p,owner.email)]);
 await flush();
 assert.equal(called,1);
 assert.equal(h.state(),"READY");
});
test("legacy Owner reader error is not swallowed by Phase-0 wrapper",async()=>{
 const p=pool(1);let attempted=false;
 const h=make(valid({lookupOwnerById:async()=>{throw Error("LEGACY_READER_ERROR")},
  prepare:async()=>{attempted=true;return null}}));
 await assert.rejects(h.lookupOwnerById(p,27),/LEGACY_READER_ERROR/);
 await flush();
 assert.equal(h.state(),"WAITING_OWNER");
 assert.equal(attempted,false);
});
test("runtime: explicit OFF, lazy import, no new Pool and protected route untouched",()=>{
 assert.ok(runtime.includes('enabled:process.env["CST_PHASE0_ENABLED"]==="true"'));
 assert.ok(runtime.includes('lookupOwnerById:phase0.lookupOwnerById'));
 assert.ok(runtime.includes('lookupOwnerByEmail:phase0.lookupOwnerByEmail'));
 assert.ok(runtime.includes('legacyOwnerPool:pool,expectedOwnerId:ownerId'));
 assert.ok(runtime.includes('app.use("/api/engineering-owner-phase0/bootstrap",phase0.router)'));
 assert.equal((runtime.match(/createEngineeringOwnerOtpHttpRouter\(/g)||[]).length,1);
 assert.ok(!runtime.includes("new PostgresPool"));
 assert.ok(runtime.includes("serveEngineeringOwnerOtpPhase0Candidate"));
 assert.ok(!legacyRuntime.includes("createPhase0OtpPoolHandoff"));
 assert.ok(!legacyRuntime.includes("engineeringOwnerOtpPhase0Optional"));
 assert.ok(!legacyRuntime.includes("engineering-owner-phase0/bootstrap"));
 assert.ok(!legacyStandalone.includes("Phase0Candidate"));
 assert.ok(!legacyStandalone.includes("phase0"));
 const legacy=auditPolicyBOwnerChannel(root);
 assert.equal(legacy.sourceStatus,"VERIFIED_SOURCE_ONLY");
 assert.equal(legacy.verifiedFiles,5);
 assert.equal(legacy.legacyOtpDirectReuseAllowed,false);
 assert.equal(legacy.decision,"NO_GO");
});
test("real isolated Express HTTP: OFF=404, unready=503, authorized stub handoff=202",async()=>{
 const p=pool(1);
 const h=make(valid({prepare:async(existing)=>{
  assert.equal(existing,p);
  const route=express.Router();
  // Synthetic only: tests handoff routing, not actual Google/OTP consent.
  route.post("/issue",(_req,res)=>res.status(202).json({
   syntheticHandoffOnly:true,canApplySchema:false,releaseAuthorized:false
  }));
  return route;
 }}));
 const app=express();
 app.use(express.json({limit:"2kb"}));
 app.use("/api/engineering-owner-phase0/bootstrap",h.router);
 const path="/api/engineering-owner-phase0/bootstrap/issue";
 const premature=await supertest(app).post(path).send({});
 assert.equal(premature.status,503);
 assert.deepEqual(premature.body,{error:"PHASE0_NOT_READY"});
 await h.lookupOwnerById(p,27);
 await flush();
 const success=await supertest(app).post(path).send({});
 assert.equal(success.status,202);
 assert.equal(success.body.syntheticHandoffOnly,true);
 assert.equal(success.body.releaseAuthorized,false);
 const disabled=make(valid({enabled:false}));
 const off=express();
 off.use("/api/engineering-owner-phase0/bootstrap",disabled.router);
 const denied=await supertest(off).post(path).send({});
 assert.equal(denied.status,404);
 assert.deepEqual(denied.body,{error:"NOT_FOUND"});
});
