import test from "node:test";
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { chmod, mkdtemp, mkdir, readFile, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { request as httpsRequest } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPublisherServer, TARGET } from "./gpt02-worker-proof-publisher.mjs";

const NOW=1800000000000;
const credentialId="b994bcd3-8190-4ad8-b275-6950215fd131",binding="a".repeat(64);
const keys=generateKeyPairSync("ed25519"),der=keys.publicKey.export({type:"spki",format:"der"});
const env={GPT02_PUBLISHER_BIND_ADDRESS:"127.0.0.1",
  GPT02_DEV_CUSTODY_ATTESTOR_PUBLIC_KEY_SPKI_B64:der.toString("base64"),
  GPT02_DEV_CUSTODY_ATTESTOR_PUBLIC_KEY_SPKI_SHA256:createHash("sha256").update(der).digest("hex")};
const nonce=n=>Buffer.alloc(32,n).toString("base64url");
function makeEnvelope(overrides={},legacy=false){
  const receipt={...TARGET,credentialId,credentialBinding:binding,issuer:"CST_DEV_AGENT_CREDENTIAL_ADMIN",
    ...(!legacy?{nonce:nonce(7)}:{}),notBefore:NOW-1000,expiresAt:NOW+60000,...overrides};
  return {receipt,signature:sign(null,Buffer.from(JSON.stringify(receipt)),keys.privateKey).toString("base64url")};
}
function packet(envelope,overrides={}){return {state:"PENDING_PUBLICATION",envelope,readerE2eVerified:false,signingPermitted:false,dispatchPermitted:false,...overrides};}
function json(value,status=200){return new Response(JSON.stringify(value),{status,headers:{"Content-Type":"application/json"}});}
async function fixture(){
  const root=await mkdtemp(join(tmpdir(),"gpt02-publisher-test-"));
  const tlsKey=join(root,"key.pem"),tlsCert=join(root,"cert.pem");
  execFileSync("openssl",["req","-x509","-newkey","rsa:2048","-nodes","-keyout",tlsKey,"-out",tlsCert,"-days","1","-subj","/CN=dev.cstlogistic.co.id","-addext","subjectAltName=DNS:dev.cstlogistic.co.id"],{stdio:"ignore"});
  const tls={key:await readFile(tlsKey),cert:await readFile(tlsCert)};
  const workerDir=join(root,"custody"),replayDir=join(root,"replay"),workerPath=join(workerDir,"worker-attestation.json");
  await mkdir(workerDir,{mode:0o700});await mkdir(replayDir,{mode:0o700});
  const state={calls:0,now:NOW,reply:()=>json(packet(state.envelope))};
  const fetchImpl=async(url,opts)=>{
    state.calls++;
    assert.equal(url,"https://dev.cstlogistic.co.id/api/gpt02-reader-custody/publisher-handoff");
    assert.equal(opts.method,"GET");assert.equal(opts.redirect,"error");
    assert.equal(opts.headers.Authorization,"Bearer "+"x".repeat(64));
    return state.reply(state.calls);
  };
  const options={env,fetchImpl,workerPath,replayDir,tls,now:()=>state.now,
    owner:{uid:process.getuid(),gid:process.getgid(),allowStickyAncestor:true}};
  let server,url;
  async function start(){server=createPublisherServer(options);await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));url="https://127.0.0.1:"+server.address().port+"/v1/worker-attestation";}
  async function stop(){if(server){await new Promise(resolve=>server.close(resolve));server=null;}}
  async function post(envelope,{authorize=true,servername="dev.cstlogistic.co.id"}={}){
    if(authorize)state.envelope=envelope;
    const body=Buffer.from(JSON.stringify(envelope));
    return new Promise((resolve,reject)=>{
      const u=new URL(url);
      const req=httpsRequest({host:u.hostname,port:u.port,path:u.pathname,method:"POST",servername,ca:tls.cert,rejectUnauthorized:true,
        headers:{Authorization:"Bearer "+"x".repeat(64),"Content-Type":"application/json","Content-Length":body.length}},res=>{
        const chunks=[];res.on("data",c=>chunks.push(c));res.on("end",()=>resolve({status:res.statusCode,body:JSON.parse(Buffer.concat(chunks).toString("utf8"))}));
      });req.on("error",reject);req.end(body);
    });
  }
  await start();
  return {root,workerDir,workerPath,replayDir,state,post,restart:async()=>{await stop();await start();},close:async()=>{await stop();await rm(root,{recursive:true,force:true});}};
}

test("only matching pending Owner handoff is published; byte readback is not runtime ACK",async()=>{
  const f=await fixture();try{
    const doc=makeEnvelope(),r=await f.post(doc);
    assert.equal(r.status,201);assert.equal(r.body.state,"WORKER_ATTESTATION_PUBLISHED");
    assert.equal(r.body.publicationReadbackVerified,true);assert.equal(r.body.runtimeReadbackVerified,false);
    assert.equal(r.body.independentReadback,undefined);assert.equal(r.body.dispatchPermitted,false);
    assert.equal(r.body.dbaReceiptPublished,false);assert.equal(r.body.readerCredentialChanged,false);
    const bytes=await readFile(f.workerPath);
    assert.deepEqual(JSON.parse(bytes),doc);
    assert.equal(r.body.digest,createHash("sha256").update(bytes).digest("hex"));
    assert.equal(f.state.calls,2);
  }finally{await f.close();}
});
test("durable replay rejection preserves the original proof after restart",async()=>{
  const f=await fixture();try{
    const doc=makeEnvelope();assert.equal((await f.post(doc)).status,201);const before=await readFile(f.workerPath);
    await f.restart();
    const r=await f.post(doc);assert.equal(r.status,409);assert.equal(r.body.error,"PUBLISHER_REPLAY_REJECTED");
    assert.deepEqual(await readFile(f.workerPath),before);
  }finally{await f.close();}
});
test("wrong credential generation, different Owner envelope, or absent handoff cannot publish",async()=>{
  const f=await fixture();try{
    const doc=makeEnvelope();
    f.state.envelope=makeEnvelope({credentialBinding:"b".repeat(64)});
    assert.equal((await f.post(doc,{authorize:false})).body.error,"PUBLISHER_HANDOFF_MISMATCH");
    f.state.envelope=makeEnvelope({nonce:nonce(9)});
    assert.equal((await f.post(doc,{authorize:false})).body.error,"PUBLISHER_HANDOFF_MISMATCH");
    f.state.reply=()=>new Response(null,{status:204});
    assert.equal((await f.post(doc)).body.error,"PUBLISHER_HANDOFF_NOT_AUTHORIZED");
    await assert.rejects(readFile(f.workerPath));
  }finally{await f.close();}
});
test("invalid signature, expired evidence, noncanonical nonce and wrong field types are rejected before broker",async()=>{
  const f=await fixture();try{
    const bad=makeEnvelope();bad.signature="A".repeat(86);
    assert.equal((await f.post(bad)).status,403);
    for(const doc of [makeEnvelope({notBefore:NOW-120000,expiresAt:NOW-1}),makeEnvelope({nonce:"short"}),
      makeEnvelope({nonce:"n".repeat(43)}),makeEnvelope({credentialBinding:[binding]})]){
      assert.equal((await f.post(doc)).status,400);
    }
    assert.equal(f.state.calls,0);await assert.rejects(readFile(f.workerPath));
  }finally{await f.close();}
});
test("commit-time handoff revocation preserves previous proof and consumes uncertain nonce",async()=>{
  const f=await fixture();try{
    const doc=makeEnvelope();assert.equal((await f.post(doc)).status,201);
    const before=await readFile(f.workerPath),fresh=makeEnvelope({nonce:nonce(8),notBefore:NOW-500});
    f.state.reply=n=>n===4?json({error:"denied"},403):json(packet(f.state.envelope));
    const denied=await f.post(fresh);assert.equal(denied.status,403);
    assert.deepEqual(await readFile(f.workerPath),before);
    const retry=await f.post(fresh);assert.equal(retry.body.error,"PUBLISHER_REPLAY_REJECTED");
  }finally{await f.close();}
});
test("expiry during final broker verification blocks commit",async()=>{
  const f=await fixture();try{
    const doc=makeEnvelope({expiresAt:NOW+1000});
    f.state.reply=n=>{if(n===2)f.state.now=NOW+1001;return json(packet(f.state.envelope));};
    assert.equal((await f.post(doc)).status,400);
    await assert.rejects(readFile(f.workerPath));
  }finally{await f.close();}
});
test("different old signed nonce cannot roll back even when runtime file is gone",async()=>{
  const f=await fixture();try{
    const latest=makeEnvelope({notBefore:NOW-100});assert.equal((await f.post(latest)).status,201);
    const older=makeEnvelope({nonce:nonce(8),notBefore:NOW-500});
    const blocked=await f.post(older);assert.equal(blocked.body.error,"PUBLISHER_ROLLBACK_REJECTED");
    await unlink(f.workerPath);await f.restart();
    assert.equal((await f.post(older)).body.error,"PUBLISHER_ROLLBACK_REJECTED");
    await assert.rejects(readFile(f.workerPath));
  }finally{await f.close();}
});
test("rejects symlinked target without modifying the sentinel",async()=>{
  const f=await fixture();try{
    const target=join(f.root,"sentinel");await writeFile(target,"unchanged",{mode:0o600});await symlink(target,f.workerPath);
    assert.equal((await f.post(makeEnvelope())).status,503);assert.equal(await readFile(target,"utf8"),"unchanged");
  }finally{await f.close();}
});
test("rejects writable or non-private directory",async()=>{
  const f=await fixture();try{
    await chmod(f.workerDir,0o777);assert.equal((await f.post(makeEnvelope())).status,503);
    await assert.rejects(readFile(f.workerPath));
  }finally{await f.close();}
});
test("only an authentic expired legacy proof may be replaced",async()=>{
  const f=await fixture();try{
    const legacy=makeEnvelope({notBefore:NOW-2000,expiresAt:NOW+1000},true);
    await writeFile(f.workerPath,JSON.stringify(legacy),{mode:0o600});
    assert.equal((await f.post(makeEnvelope())).body.error,"PUBLISHER_LEGACY_PROOF_ACTIVE");
    f.state.now=NOW+2000;assert.equal((await f.post(makeEnvelope())).status,201);
  }finally{await f.close();}
});
test("malformed prior proof is not overwritten",async()=>{
  const f=await fixture();try{
    await writeFile(f.workerPath,"{}",{mode:0o600});
    assert.equal((await f.post(makeEnvelope())).body.error,"PUBLISHER_PRIOR_PROOF_UNSAFE");
    assert.equal(await readFile(f.workerPath,"utf8"),"{}");
  }finally{await f.close();}
});
test("broker cannot grant additional authority or oversized packets",async()=>{
  const f=await fixture();try{
    f.state.reply=()=>json(packet(f.state.envelope,{dispatchPermitted:true}));
    assert.equal((await f.post(makeEnvelope())).status,403);
    f.state.reply=()=>json({body:"x".repeat(9000)});
    assert.equal((await f.post(makeEnvelope())).status,403);
    await assert.rejects(readFile(f.workerPath));
  }finally{await f.close();}
});
test("TLS is required, with normal certificate hostname validation",async()=>{
  assert.throws(()=>createPublisherServer({env}),/PUBLISHER_TLS_REQUIRED/);
  const f=await fixture();try{await assert.rejects(f.post(makeEnvelope(),{servername:"publisher.invalid"}));}
  finally{await f.close();}
});
