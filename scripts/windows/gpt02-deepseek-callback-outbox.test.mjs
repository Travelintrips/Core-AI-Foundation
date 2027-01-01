import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createServer } from "node:http";
import { createGpt02CallbackOutbox } from "./gpt02-deepseek-callback-outbox.mjs";
const id="f9081674-7575-4cb3-a627-d51c264f7ef5";
const receipt="cbd57297-a341-4d87-9281-ca18f814aaab";
const queued="e1b9893c-f2f1-4647-aeec-2e974404d75d";
const route="/ai/agent-runtime/dev/gpt02/continue-partial/after-review";
function context(t,requestResponse){
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),"cst-outbox-mock-"));
  t.after(()=>fs.rmSync(directory,{recursive:true,force:true}));
  return {directory,outbox:createGpt02CallbackOutbox({directory,requestResponse}),file:path.join(directory,id+".json")};
}
function accepted(){return {accepted:true,queued:true,reviewCommandId:id,reviewResponseId:receipt,commandId:queued,reviewDecision:"PASS",alreadyQueued:true};}
test("persisted receipt is required and wrong receipt is rejected",async t=>{
 let calls=0;const {outbox,file}=context(t,async()=>{calls++;return Response.json(accepted());});
 outbox.begin(id);
 assert.equal((await outbox.attempt(id)).status,"RECEIPT_REQUIRED");
 assert.equal(calls,0);assert.ok(fs.existsSync(file));
 outbox.confirmReceipt(id,receipt);
 assert.throws(()=>outbox.confirmReceipt(id,queued),/CONFLICT/);
});
test("real loopback ambiguous 503 is retained and never sent twice",async t=>{
 let requests=0;
 const server=createServer((req,res)=>{
  assert.equal(req.url,route);assert.equal(req.method,"POST");
  let body="";req.on("data",b=>body+=b);req.on("end",()=>{
   assert.deepEqual(JSON.parse(body),{reviewCommandId:id,reviewResponseId:receipt});requests++;
   res.writeHead(requests===1?503:200,{"content-type":"application/json"});res.end(JSON.stringify(requests===1?{}:accepted()));
  });
 });
 await new Promise(r=>server.listen(0,"127.0.0.1",r));t.after(()=>{server.closeAllConnections();server.close();});
 const requestResponse=(r,init)=>fetch("http://127.0.0.1:"+server.address().port+r,init);
 const {outbox,file,directory}=context(t,requestResponse);
 outbox.begin(id);outbox.confirmReceipt(id,receipt);
 assert.deepEqual(await outbox.flush(),{resolved:0,pending:1});assert.equal(JSON.parse(fs.readFileSync(file)).attempts,1);
 const recovered=createGpt02CallbackOutbox({directory,requestResponse});
 assert.deepEqual(await recovered.flush(),{resolved:0,pending:1});assert.equal(requests,1);assert.equal(fs.existsSync(file),true);
});
test("prior or concurrent attempt fences prevent replay across process recovery",async t=>{
 let calls=0,release;const {outbox,file,directory}=context(t,async()=>{calls++;await new Promise(r=>{release=r;});return Response.json(accepted());});
 outbox.begin(id);outbox.confirmReceipt(id,receipt);
 const first=outbox.attempt(id);const recovered=createGpt02CallbackOutbox({directory,requestResponse:async()=>{calls++;throw Error("unexpected replay");}});
 assert.equal((await recovered.attempt(id)).status,"RECONCILIATION_REQUIRED");release();assert.equal((await first).status,"QUEUED");
 assert.equal(calls,1);assert.equal(fs.existsSync(file),false);assert.throws(()=>recovered.begin(id),/PRIOR_ATTEMPT/);
});
test("legacy interrupted attempt remains blocked without network",async t=>{
 let calls=0;const {outbox,file}=context(t,async()=>{calls++;throw Error("unexpected replay");});
 const old={version:1,commandId:id,reviewResponseId:receipt,createdAt:"2026-12-31T00:00:00.000Z",attempts:1,lastStatus:"PENDING",lastError:null};
 fs.writeFileSync(file,JSON.stringify(old));assert.equal((await outbox.attempt(id)).status,"RECONCILIATION_REQUIRED");assert.equal(calls,0);assert.deepEqual(JSON.parse(fs.readFileSync(file)),old);
});
test("mismatched server receipt never removes record",async t=>{
 const {outbox,file}=context(t,async()=>Response.json({...accepted(),reviewResponseId:queued}));
 outbox.begin(id);outbox.confirmReceipt(id,receipt);
 assert.deepEqual(await outbox.flush(),{resolved:0,pending:1});assert.equal(JSON.parse(fs.readFileSync(file)).lastStatus,"RECEIPT_MISMATCH");
});
test("existing exhausted record is preserved without resetting or network",async t=>{
 let calls=0;const {outbox,file}=context(t,async()=>{calls++;throw Error("must not call");});
 const old={version:1,commandId:id,createdAt:"2026-12-30T20:27:04.859Z",attempts:5,lastStatus:"REJECTED",lastError:409};
 fs.writeFileSync(file,JSON.stringify(old));
 outbox.begin(id);
 assert.deepEqual(await outbox.flush(),{resolved:0,pending:1});assert.equal(calls,0);assert.deepEqual(JSON.parse(fs.readFileSync(file)),old);
});
test("malformed legacy and interrupted write remain pending, no request",async t=>{
 let calls=0;const {outbox,file,directory}=context(t,async()=>{calls++;throw Error("must not call");});
 fs.writeFileSync(file,"invalid");fs.writeFileSync(path.join(directory,"interrupted.tmp"),"partial");
 assert.deepEqual(await outbox.flush(),{resolved:0,pending:2});assert.equal(calls,0);
});
test("ambiguous transport failure is classified and never retried",async t=>{
 let calls=0;const {outbox,file}=context(t,async()=>{calls++;throw new TypeError("SYNTHETIC_SECRET",{cause:Object.assign(new Error("SYNTHETIC_SECRET"),{code:"ECONNRESET"})});});
 outbox.begin(id);outbox.confirmReceipt(id,receipt);
 for(let i=0;i<6;i++)assert.deepEqual(await outbox.flush(),{resolved:0,pending:1});
 assert.equal(calls,1);const stored=fs.readFileSync(file,"utf8");assert.ok(!stored.includes("SYNTHETIC_SECRET"));assert.match(stored,/category=TRANSPORT/);
});

for(const status of [401,403,404,405,409]){
 test("HTTP "+status+" is retained and never retried automatically",async t=>{
  let calls=0;
  const {outbox,file,directory}=context(t,async()=>{calls++;return new Response("SYNTHETIC_SECRET",{status});});
  outbox.begin(id);outbox.confirmReceipt(id,receipt);
  assert.equal((await outbox.attempt(id)).status,"REJECTED");
  const before=fs.readFileSync(file,"utf8");
  const recovered=createGpt02CallbackOutbox({directory,requestResponse:async()=>{calls++;throw Error("unexpected replay");}});
  assert.equal((await recovered.attempt(id)).status,"RECONCILIATION_REQUIRED");
  assert.deepEqual(await recovered.flush(),{resolved:0,pending:1});
  assert.equal(calls,1);assert.equal(fs.readFileSync(file,"utf8"),before);
  assert.ok(!before.includes("SYNTHETIC_SECRET"));
 });
}
test("mismatched receipt is held without repeating a possibly committed continuation",async t=>{
 let calls=0;
 const {outbox,file}=context(t,async()=>{calls++;return Response.json({...accepted(),reviewResponseId:queued});});
 outbox.begin(id);outbox.confirmReceipt(id,receipt);
 assert.equal((await outbox.attempt(id)).status,"RECEIPT_MISMATCH");
 const before=fs.readFileSync(file,"utf8");
 assert.equal((await outbox.attempt(id)).status,"RECONCILIATION_REQUIRED");
 assert.equal(calls,1);assert.equal(fs.readFileSync(file,"utf8"),before);
});

for(const decision of ["REVISE","PASS"]){
 test("server contract accepts correlated advisory "+decision,async t=>{
  const {outbox,file}=context(t,async()=>Response.json({...accepted(),reviewDecision:decision}));
  outbox.begin(id);outbox.confirmReceipt(id,receipt);
  assert.equal((await outbox.attempt(id)).status,"QUEUED");
  assert.equal(fs.existsSync(file),false);
 });
}
test("a blocked or legacy decision cannot masquerade as a queued receipt",async t=>{
 const {outbox,file}=context(t,async()=>Response.json({...accepted(),reviewDecision:"BLOCKED"}));
 outbox.begin(id);outbox.confirmReceipt(id,receipt);
 assert.equal((await outbox.attempt(id)).status,"RECEIPT_MISMATCH");
 assert.equal(fs.existsSync(file),true);
});

for(const decision of ['CONTINUE','RETEST']){test('legacy '+decision+' is held',async t=>{const {outbox,file}=context(t,async()=>Response.json({...accepted(),reviewDecision:decision}));outbox.begin(id);outbox.confirmReceipt(id,receipt);assert.equal((await outbox.attempt(id)).status,'RECEIPT_MISMATCH');assert.equal(fs.existsSync(file),true);});}
