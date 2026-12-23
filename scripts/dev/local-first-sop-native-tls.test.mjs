// Actual TLS/process-boundary focused test for the new native client. The store
// here is a test double; prior isolated PostgreSQL results are not replayed.
import test from "node:test";
import assert from "node:assert/strict";
import {mkdtemp,writeFile,readFile,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {execFile} from "node:child_process";
import {promisify} from "node:util";
import {createServer} from "node:https";
import {randomBytes,createHash} from "node:crypto";
import {createNativeSopAuthority,SOP_NATIVE_SCOPES} from "./local-first-sop-native-authority.mjs";
import {createSopReadServer} from "./local-first-sop-http.mjs";
import {gitBlobSha} from "./local-first-sop-pilot.mjs";
const exec=promisify(execFile);

test("native one-shot producer and independent receiver in separate real TLS processes",async()=>{
 const root=await mkdtemp(join(tmpdir(),"native-sop-tls-"));let server;
 try {
  const key=join(root,"tls.key"),cert=join(root,"tls.crt");
  await exec("openssl",["req","-x509","-newkey","rsa:2048","-sha256","-nodes","-days","1","-keyout",key,"-out",cert,"-subj","/CN=127.0.0.1","-addext","subjectAltName=IP:127.0.0.1"],{timeout:8000});
  const checkout=join(root,"checkout");
  await exec("git",["init","-q",checkout]);
  const git=(...args)=>exec("git",["-C",checkout,...args]);
  await git("config","user.name","QA");await git("config","user.email","qa@example.invalid");
  const policy=Buffer.from("Versi 1.2.1 · disposable QA\nREAD FIRST\nLOCAL FIRST\nSOP_READ\n"),guide=Buffer.from("Read first in native test");
  await writeFile(join(checkout,"CST-GLOBAL-DEVELOPMENT-SOP.md"),policy);
  await writeFile(join(checkout,"AGENTS.md"),guide);
  await git("add",".");await git("commit","-qm","isolated native CLI TLS QA");
  const commit=(await git("rev-parse","HEAD")).stdout.trim(),repo="Travelintrips/Core-AI-Foundation";
  const pin=(path,bytes)=>({repo,commit,path,blob:gitBlobSha(bytes)});
  const policyPin=pin("CST-GLOBAL-DEVELOPMENT-SOP.md",policy),projectPin=pin("AGENTS.md",guide);
  const binding={jobId:"NATIVE-TLS-ONLY",commandId:"native-cmd",correlationId:"native-corr",eventId:"native:receipt",
    repository:repo,branch:"develop",environment:"CST-DEV",policyVersion:"1.2.1",
    policyCommit:commit,baseSha:commit,projectGuidancePath:"AGENTS.md",projectGuidanceBlob:projectPin.blob,
    checkpointRef:"tls:checkpoint",executorId:"qa-native-producer",leaseId:"tls:lease",leaseFence:1};
  const producerToken=randomBytes(32).toString("hex"),receiverToken=randomBytes(32).toString("hex");
  let persisted,producerCalls=0,receiverCalls=0;
  const expiresAtMs=Date.now()+120000;
  const hash=x=>createHash("sha256").update(x).digest("hex");
  const credentials=[
    {id:"qa-producer",tokenHash:hash(producerToken),isActive:true,generation:1,scopes:[SOP_NATIVE_SCOPES.producer],expiresAtMs},
    {id:"qa-receiver",tokenHash:hash(receiverToken),isActive:true,generation:1,scopes:[SOP_NATIVE_SCOPES.receiver],expiresAtMs}
  ];
  const authority=createNativeSopAuthority({enabled:true,environment:"CST-DEV",
    lookupCredential:async tokenHash=>credentials.find(c=>c.tokenHash===tokenHash),
    readBinding:async credentialId=>{
      const c=credentials.find(c=>c.id===credentialId);if(!c)return null;
      return {credentialId,credentialGeneration:c.generation,environment:"CST-DEV",
        role:credentialId==="qa-producer"?"producer":"receiver",jobId:binding.jobId,eventId:binding.eventId,
        executorId:binding.executorId,expiresAtMs};
    },
    readAuthority:async ({credentialId})=>{producerCalls++;const now=Date.now();return {...binding,
      credentialId,credentialGeneration:1,credentialExpiresAtMs:expiresAtMs,
      approvedActions:["read"],activeExecutorCount:1,nowMs:now,leaseIssuedAtMs:now-10000,leaseExpiresAtMs:expiresAtMs,
      policyPin,projectPin,runbookPins:[]}},
    commitIfCurrent:async({context,evidence,fingerprint})=>{
      assert.equal(context.credentialId,"qa-producer");assert.equal(context.credentialGeneration,1);
      persisted={jobId:evidence.jobId,fingerprint};return "inserted";
    },
    readReceipt:async({eventId,credentialId})=>{if(credentialId)receiverCalls++;return eventId===binding.eventId?persisted:undefined}
  });
  const http=createSopReadServer({...authority,readDocument:async p=>p.blob===policyPin.blob?policy:guide});
  // TLS only, loopback, no certificate-validation bypass or published port.
  server=createServer({key:await readFile(key),cert:await readFile(cert)},http.listeners("request")[0]);
  await new Promise((res,rej)=>{server.once("error",rej);server.listen(0,"127.0.0.1",res)});
  const origin="https://127.0.0.1:"+server.address().port;
  const producerCfg=join(root,"producer.json"),receiverCfg=join(root,"receiver.json");
  await writeFile(producerCfg,JSON.stringify({role:"producer",endpoint:origin+"/",approvedOrigin:origin,
    isolated:true,binding,checkouts:{[repo]:checkout},allowGithub:false}),{mode:0o600});
  // Replace the working tree after commit; producer must read the pinned object.
  await writeFile(join(checkout,"AGENTS.md"),"not the committed guidance");
  const cli=new URL("./local-first-sop-native-client.mjs",import.meta.url).pathname;
  const childEnv=(cfg,token,trust)=>({PATH:process.env.PATH,HOME:process.env.HOME,
    CST_SOP_READ_ONCE:"1",CST_SOP_READ_CONFIG:cfg,CST_SOP_READ_TOKEN:token,
    ...(trust?{NODE_EXTRA_CA_CERTS:cert}:{})});
  // Wrong trust fails before any authenticated request, not a bypass.
  await assert.rejects(exec(process.execPath,[cli,"--sop-read-once"],{env:childEnv(producerCfg,producerToken,false),timeout:15000}));
  assert.equal(producerCalls,0);
  const producer=JSON.parse((await exec(process.execPath,[cli,"--sop-read-once"],{env:childEnv(producerCfg,producerToken,true),timeout:15000})).stdout);
  assert.equal(producer.stage,"RECEIPT_ACCEPTED_NOT_FINAL_ACK");assert.equal(producer.jobId,binding.jobId);
  assert.equal(producer.fingerprint,persisted.fingerprint);
  await writeFile(receiverCfg,JSON.stringify({role:"receiver",endpoint:origin+"/",approvedOrigin:origin,
    isolated:true,binding,expectedFingerprint:producer.fingerprint}),{mode:0o600});
  await assert.rejects(exec(process.execPath,[cli,"--sop-read-once"],{env:childEnv(receiverCfg,producerToken,true),timeout:15000}));
  assert.equal(receiverCalls,0);
  const receiver=JSON.parse((await exec(process.execPath,[cli,"--sop-read-once"],{env:childEnv(receiverCfg,receiverToken,true),timeout:15000})).stdout);
  assert.equal(receiver.stage,"INDEPENDENT_RECEIPT_ACK_MATCH");assert.equal(receiver.fingerprint,persisted.fingerprint);
  assert.equal(receiverCalls,1);
 }finally{
  if(server)await new Promise(res=>{server.close(res);server.closeAllConnections()});
  await rm(root,{recursive:true,force:true});
 }
});
