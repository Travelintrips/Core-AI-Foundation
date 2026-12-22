import test from "node:test";
import assert from "node:assert/strict";
import {buildSopReadReceipt,verifySopReadReceipt,acceptSopReadReceipt,gitBlobSha} from "./local-first-sop-pilot.mjs";
const core = "Travelintrips/Core-AI-Foundation", hub = "Travelintrips/AI-Task-Hub";
const base = "a".repeat(40), policyCommit = "b".repeat(40);
const policy = Buffer.from("Versi 1.2.0 · QA\nLOCAL FIRST\nSOP_READ\n"), guide = Buffer.from("project guidance"), runbook = Buffer.from("OpenClaw runbook");
const pin = (repo,commit,path,bytes) => ({repo,commit,path,blob:gitBlobSha(bytes)});
const nowMs = Date.parse("2026-12-22T10:00:00Z");
const ctx = {
  jobId:"SOP-QA",commandId:"SOP-QA-CMD",correlationId:"SOP-QA-CORR",eventId:"SOP-QA-EVT",
  repository:hub,branch:"develop",environment:"CST-DEV",policyVersion:"1.2.0",
  policyCommit,baseSha:base,projectGuidancePath:"AGENTS.md",projectGuidanceBlob:gitBlobSha(guide),
  checkpointRef:"fixture:checkpoint",executorId:"fixture-openclaw",leaseId:"fixture-lease",leaseFence:2,
  approvedActions:["read"],activeExecutorCount:1,nowMs,leaseIssuedAtMs:nowMs-1000,leaseExpiresAtMs:nowMs+60000,
  policyPin:pin(core,policyCommit,"CST-GLOBAL-DEVELOPMENT-SOP.md",policy),
  projectPin:pin(hub,base,"AGENTS.md",guide),
  runbookPins:[pin(core,policyCommit,"scripts/windows/OPENCLAW_PC_WORKER.md",runbook)],
};
const docs = new Map([[ctx.policyPin.blob,policy],[ctx.projectPin.blob,guide],[ctx.runbookPins[0].blob,runbook]]);
const read = async p => docs.get(p.blob);
const receipt = await buildSopReadReceipt(ctx,read);
test("worker read -> independent Hub/Core verification",async()=>{
  assert.equal(receipt.documents.length,3);
  assert.equal((await verifySopReadReceipt(receipt,ctx,ctx.executorId,read)).matched,true);
});
for (const [name,patch] of [
  ["mismatched job",{jobId:"other"}],["wrong command",{commandId:"other"}],
  ["wrong correlation",{correlationId:"other"}],["wrong event",{eventId:"other"}],
  ["missing policy",{policyCommit:undefined}],["expired read",{readAt:"2020-01-01T00:00:00Z"}],
  ["one missing document",{documents:receipt.documents.slice(0,2)}],
  ["forged digest",{documents:receipt.documents.map((d,i)=>i===0?{...d,sha256:"0".repeat(64)}:d)}],
  ["forged PASS",{kind:"PASS"}],["other lease",{leaseFence:1}],
]) test(name,async()=>assert.equal((await verifySopReadReceipt({...receipt,...patch},ctx,ctx.executorId,read)).matched,false));
test("transport identity mismatch",async()=>assert.equal((await verifySopReadReceipt(receipt,ctx,"other-worker",read)).matched,false));
test("changed bytes",async()=>assert.rejects(buildSopReadReceipt(ctx,async()=>Buffer.from("incorrect")),/DOCUMENT_CONTENT_MISMATCH/));
test("unapproved extra action",async()=>assert.rejects(buildSopReadReceipt({...ctx,approvedActions:["read","deploy"]},read),/PILOT_SCOPE_DENIED/));
test("untrusted path",async()=>assert.rejects(buildSopReadReceipt({...ctx,runbookPins:[{...ctx.runbookPins[0],path:"../secret"}]},read),/INVALID_DOCUMENT_PINS/));
test("wrong policy version",async()=>assert.rejects(buildSopReadReceipt({...ctx,policyVersion:"1.1.0"},read),/POLICY_CONTENT_MISMATCH/));
test("missing persistence",async()=>assert.equal((await acceptSopReadReceipt(receipt,ctx,ctx.executorId,read,null)).reason,"PERSISTENCE_UNAVAILABLE"));
test("atomic fixture store, independent readback, duplicate",async()=>{
  const rows = new Map();
  const store = {
    async commitIfCurrent({context,evidence,fingerprint}) {
      if (context.leaseFence!==2) return "conflict";
      if (rows.has(context.eventId)) return rows.get(context.eventId).fingerprint===fingerprint?"duplicate":"conflict";
      rows.set(context.eventId,{jobId:evidence.jobId,fingerprint}); return "inserted";
    },
    async readBack(id){return rows.get(id);}
  };
  const first=await acceptSopReadReceipt(receipt,ctx,ctx.executorId,read,store);
  assert.equal(first.reason,"SOP_READ_ACK_VERIFIED");
  const second=await acceptSopReadReceipt(receipt,ctx,ctx.executorId,read,store);
  assert.equal(second.duplicate,true);assert.equal(rows.size,1);
});
test("store conflict/lease changed during independent read",async()=>{
  const store={commitIfCurrent:async()=>"conflict",readBack:async()=>assert.fail("no readback")};
  assert.equal((await acceptSopReadReceipt(receipt,ctx,ctx.executorId,read,store)).reason,"STALE_OR_CONFLICT");
});
test("false success without matching durable readback",async()=>{
  const store={commitIfCurrent:async()=>"inserted",readBack:async()=>({jobId:ctx.jobId,fingerprint:"wrong"})};
  assert.equal((await acceptSopReadReceipt(receipt,ctx,ctx.executorId,read,store)).reason,"ACK_READBACK_MISMATCH");
});

test("only allowlisted evidence fields persist",async()=>{
  const extra = {...receipt,unused:"do not persist",documents:receipt.documents.map(d=>({...d,unused:"do not persist"}))};
  let persisted;
  const store={async commitIfCurrent({evidence,fingerprint}) {
    assert.equal(Object.hasOwn(evidence,"unused"),false);
    assert.ok(evidence.documents.every(d=>!Object.hasOwn(d,"unused")));
    persisted={jobId:evidence.jobId,fingerprint};return "inserted";
  },readBack:async()=>persisted};
  assert.equal((await acceptSopReadReceipt(extra,ctx,ctx.executorId,read,store)).matched,true);
});
test("uncertain persistence must reconcile, no retry",async()=>{
  let writes=0;
  const store={async commitIfCurrent(){writes++;throw Error("uncertain");},readBack:async()=>assert.fail("no readback")};
  assert.equal((await acceptSopReadReceipt(receipt,ctx,ctx.executorId,read,store)).reason,"STORE_RESULT_UNCERTAIN_RECONCILE");
  assert.equal(writes,1);
});
