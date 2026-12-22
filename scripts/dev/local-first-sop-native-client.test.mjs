import test from "node:test";
import assert from "node:assert/strict";
import {mkdtemp,writeFile,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {execFile} from "node:child_process";
import {promisify} from "node:util";
import {gitBlobSha} from "./local-first-sop-pilot.mjs";
import {createNativeSopTransport,createNativeDocumentReader,runNativeSopProducer,runNativeSopReceiver} from "./local-first-sop-native-client.mjs";
const exec=promisify(execFile),repo="Travelintrips/Core-AI-Foundation";
const now=Date.now(),policy=Buffer.from("Versi 1.2.1 · QA\nREAD FIRST\nLOCAL FIRST\nSOP_READ\n"),guide=Buffer.from("READ FIRST");
const policyCommit="1".repeat(40),baseSha="2".repeat(40),fp="a".repeat(64);
const p=(commit,path,bytes)=>({repo,commit,path,blob:gitBlobSha(bytes)});
const binding={jobId:"NATIVE-QA",commandId:"cmd-1",correlationId:"corr-1",eventId:"event:1",repository:repo,
 branch:"develop",environment:"CST-DEV",policyVersion:"1.2.1",policyCommit,baseSha,
 projectGuidancePath:"AGENTS.md",projectGuidanceBlob:gitBlobSha(guide),checkpointRef:"qa:1",executorId:"isolated-native-openclaw",leaseId:"lease-1",leaseFence:3};
const assignment={...binding,approvedActions:["read"],activeExecutorCount:1,nowMs:now,leaseIssuedAtMs:now-1000,leaseExpiresAtMs:now+60000,
 policyPin:p(policyCommit,"CST-GLOBAL-DEVELOPMENT-SOP.md",policy),projectPin:p(baseSha,"AGENTS.md",guide),runbookPins:[]};
const read=async pin=>pin.path==="AGENTS.md"?guide:policy;
const cfg={endpoint:"https://sop-qa-1234567890ab:8443/",approvedOrigin:"https://sop-qa-1234567890ab:8443",role:"producer",token:"a".repeat(64),isolated:true};
const json=x=>new Response(JSON.stringify(x),{headers:{"content-type":"application/json"}});
test("one-shot role-restricted transport reaches only assigned HTTPS endpoints",async()=>{
 const paths=[];const t=createNativeSopTransport({...cfg,fetchImpl:async(url,o)=>{paths.push([url.pathname,o.method]);assert.equal(o.redirect,"error");assert.equal(o.headers.authorization,"Bearer "+cfg.token);return json({})}});
 await t.getAssignment();await t.submitReceipt({});await assert.rejects(t.readAck("event:1"),/NATIVE_ROLE_DENIED/);
 assert.deepEqual(paths,[["/assignment","GET"],["/receipt","POST"]]);
});
test("receiver cannot request assignment or submit; colon event preserved",async()=>{
 const t=createNativeSopTransport({...cfg,role:"receiver",fetchImpl:async u=>{assert.equal(u.pathname,"/ack/event:1");return json({})}});
 await assert.rejects(t.getAssignment(),/NATIVE_ROLE_DENIED/);await assert.rejects(t.submitReceipt({}),/NATIVE_ROLE_DENIED/);await t.readAck("event:1");
});
test("deny PROD/external/HTTP/redirecting URL variants before network",()=>{
 for(const endpoint of ["https://aicore.cstlogistic.co.id/","http://localhost/","https://sop-qa-1234567890ab:8443/?a=1","https://user@sop-qa-1234567890ab/"]){
  assert.throws(()=>createNativeSopTransport({...cfg,endpoint,approvedOrigin:new URL(endpoint).origin}),/NATIVE_TRANSPORT_DENIED/);
 }
 assert.throws(()=>createNativeSopTransport({...cfg,isolated:false}),/NATIVE_TRANSPORT_DENIED/);
});
test("native producer binds approved assignment before reads",async()=>{
 let submitted;
 const result=await runNativeSopProducer({binding,now:()=>now,readDocument:read,transport:{getAssignment:async()=>assignment,submitReceipt:async r=>{submitted=r;return {matched:true,reason:"SOP_READ_ACK_VERIFIED",fingerprint:fp}}}});
 assert.equal(submitted.executorId,binding.executorId);assert.equal(submitted.documents.length,2);
 assert.equal(result.stage,"RECEIPT_ACCEPTED_NOT_FINAL_ACK");
});
test("wrong independently provisioned binding cannot read or submit",async()=>{
 await assert.rejects(runNativeSopProducer({binding,now:()=>now,readDocument:async()=>assert.fail("read"),transport:{getAssignment:async()=>({...assignment,checkpointRef:"other"}),submitReceipt:async()=>assert.fail("submit")}}),/NATIVE_ASSIGNMENT_DENIED/);
});
test("lease expiring during real reads prevents submit",async()=>{
 let current=now;
 await assert.rejects(runNativeSopProducer({binding,now:()=>current,readDocument:async p=>{current=now+61000;return read(p)},transport:{getAssignment:async()=>assignment,submitReceipt:async()=>assert.fail("submit")}}),/NATIVE_LEASE_EXPIRED_BEFORE_SUBMIT/);
});
test("unknown receipt submission result is never retried",async()=>{
 let writes=0;
 await assert.rejects(runNativeSopProducer({binding,now:()=>now,readDocument:read,transport:{getAssignment:async()=>assignment,submitReceipt:async()=>{writes++;throw Error("timeout")}}}),/NATIVE_SUBMIT_UNCERTAIN_RECONCILE_NO_RETRY/);
 assert.equal(writes,1);
});
test("independent receiver compares pre-bound fingerprint, never self-asserts it",async()=>{
 const transport={readAck:async id=>{assert.equal(id,binding.eventId);return {jobId:binding.jobId,fingerprint:fp}}};
 assert.equal((await runNativeSopReceiver({binding,transport,expectedFingerprint:fp})).stage,"INDEPENDENT_RECEIPT_ACK_MATCH");
 await assert.rejects(runNativeSopReceiver({binding,transport,expectedFingerprint:"b".repeat(64)}),/NATIVE_INDEPENDENT_ACK_MISMATCH/);
});
test("LOCAL FIRST real Git object read ignores mutable working tree; wrong pin fails",async()=>{
 const root=await mkdtemp(join(tmpdir(),"sop-native-local-"));
 try{
  const git=(...args)=>exec("git",["-C",root,...args]);
  await git("init","-q");await git("config","user.email","qa@example.invalid");await git("config","user.name","QA");
  await writeFile(join(root,"AGENTS.md"),guide);await git("add","AGENTS.md");await git("commit","-qm","test immutable docs");
  const commit=(await git("rev-parse","HEAD")).stdout.trim();
  await writeFile(join(root,"AGENTS.md"),"mutable not trusted");
  const reader=createNativeDocumentReader({checkouts:{[repo]:root},allowGithub:true});
  assert.deepEqual(await reader(p(commit,"AGENTS.md",guide)),guide);
  await assert.rejects(reader({...p(commit,"AGENTS.md",guide),blob:"f".repeat(40)}),/NATIVE_LOCAL_PIN_MISMATCH/);
 }finally{await rm(root,{recursive:true,force:true});}
});
test("no local checkout denies GitHub unless explicitly authorized; child does not receive SOP token",async()=>{
 let calls=0;const pin=p(baseSha,"AGENTS.md",guide);
 const execute=async(cmd,args,opts)=>{calls++;assert.equal(cmd,"gh");assert.ok(args.at(-1).endsWith("?ref="+baseSha));assert.equal(opts.env.CST_SOP_READ_TOKEN,undefined);return {stdout:Buffer.from(JSON.stringify({type:"file",sha:pin.blob,encoding:"base64",content:guide.toString("base64")}))}};
 await assert.rejects(createNativeDocumentReader({execute})(pin),/NATIVE_LOCAL_CHECKOUT_REQUIRED/);assert.equal(calls,0);
 assert.deepEqual(await createNativeDocumentReader({allowGithub:true,execute})(pin),guide);
 assert.equal(calls,1);
});
test("CLI defaults OFF, before any credential/config read",async()=>{
 const script=new URL("./local-first-sop-native-client.mjs",import.meta.url);
 await assert.rejects(exec(process.execPath,[script.pathname,"--sop-read-once"],{env:{...process.env,CST_SOP_READ_ONCE:"0"}}),e=>e.code===1&&e.stderr.includes("NATIVE_SOP_READ_BLOCKED"));
});
