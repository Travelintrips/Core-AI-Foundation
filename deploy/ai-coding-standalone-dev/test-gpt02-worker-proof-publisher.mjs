import test from "node:test";
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { request as httpsRequest } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPublisherServer, TARGET } from "./gpt02-worker-proof-publisher.mjs";

const credentialId="b994bcd3-8190-4ad8-b275-6950215fd131";
const binding="a".repeat(64);
const keys=generateKeyPairSync("ed25519");
const der=keys.publicKey.export({type:"spki",format:"der"});
const env={
  GPT02_PUBLISHER_BIND_ADDRESS:"127.0.0.1",
  GPT02_DEV_CUSTODY_ATTESTOR_PUBLIC_KEY_SPKI_B64:der.toString("base64"),
  GPT02_DEV_CUSTODY_ATTESTOR_PUBLIC_KEY_SPKI_SHA256:createHash("sha256").update(der).digest("hex"),
};
function makeEnvelope(overrides={}) {
  const receipt={...TARGET,credentialId,credentialBinding:binding,issuer:"CST_DEV_AGENT_CREDENTIAL_ADMIN",nonce:Buffer.alloc(32,7).toString("base64url"),
    notBefore:Date.now()-1000,expiresAt:Date.now()+60_000,...overrides};
  return {receipt,signature:sign(null,Buffer.from(JSON.stringify(receipt)),keys.privateKey).toString("base64url")};
}
async function fixture(fetchImpl) {
  const root=await mkdtemp(join(tmpdir(),"gpt02-publisher-test-"));
  const tlsKey=join(root,"tls-key.pem"),tlsCert=join(root,"tls-cert.pem");
  execFileSync("openssl",["req","-x509","-newkey","rsa:2048","-nodes","-keyout",tlsKey,"-out",tlsCert,"-days","1","-subj","/CN=dev.cstlogistic.co.id","-addext","subjectAltName=DNS:dev.cstlogistic.co.id"]);
  const tls={key:await readFile(tlsKey),cert:await readFile(tlsCert)};
  const workerDir=join(root,"custody"),replayDir=join(root,"replay");
  await mkdir(workerDir,{mode:0o700});await mkdir(replayDir,{mode:0o700});
  const server=createPublisherServer({env,fetchImpl,workerPath:join(workerDir,"worker-attestation.json"),replayDir,tls});
  await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
  const address=server.address(),url=`https://127.0.0.1:${address.port}/v1/worker-attestation`;
  return {root,server,url,tlsCert:tls.cert,close:async()=>{await new Promise(resolve=>server.close(resolve));await rm(root,{recursive:true,force:true});}};
}
function broker(fetchState={}) {
  return async(url,opts)=>{
    fetchState.calls=(fetchState.calls??0)+1;
    assert.equal(url,"https://dev.cstlogistic.co.id/api/gpt02-reader-custody/attestation-request");
    assert.equal(opts.method,"GET");
    assert.equal(opts.headers.Authorization,"Bearer "+"x".repeat(64));
    return {ok:true,json:async()=>({state:"AWAITING_AUTHORIZED_WORKER_ATTESTOR",authorizationGranted:false,
      signingPermitted:false,dispatchPermitted:false,unsignedRequest:{credentialId:fetchState.id??credentialId,credentialBinding:fetchState.binding??binding}})};
  };
}
async function post(url,envelope,ca,servername="dev.cstlogistic.co.id") {
  const body=Buffer.from(JSON.stringify(envelope));
  return new Promise((resolve,reject)=>{
    const u=new URL(url);
    const req=httpsRequest({host:u.hostname,port:u.port,path:u.pathname,method:"POST",servername,ca,rejectUnauthorized:true,headers:{Authorization:"Bearer "+"x".repeat(64),"Content-Type":"application/json","Content-Length":body.length}},res=>{
      const chunks=[];res.on("data",chunk=>chunks.push(chunk));res.on("end",()=>resolve({status:res.statusCode,json:async()=>JSON.parse(Buffer.concat(chunks).toString("utf8"))}));
    });
    req.on("error",reject);req.end(body);
  });
}

test("publishes signed proof only after live broker binding and independently reads exact bytes",async()=>{
  const state={};const f=await fixture(broker(state));
  try{
    const envelope=makeEnvelope(),response=await post(f.url,envelope,f.tlsCert),body=await response.json();
    assert.equal(response.status,201);assert.equal(body.state,"WORKER_ATTESTATION_PUBLISHED");
    assert.equal(body.independentReadback,true);assert.equal(body.dbaReceiptPublished,false);
    assert.equal(body.readerCredentialChanged,false);assert.equal(body.dispatchPermitted,false);
    const bytes=await readFile(join(f.root,"custody","worker-attestation.json"));
    assert.deepEqual(JSON.parse(bytes.toString()),envelope);
    assert.equal(state.calls,1);
  }finally{await f.close();}
});

test("rejects a second use of the signed nonce without replacing the published proof",async()=>{
  const f=await fixture(broker());
  try{
    const envelope=makeEnvelope(),first=await post(f.url,envelope,f.tlsCert),before=await readFile(join(f.root,"custody","worker-attestation.json"));
    const second=await post(f.url,envelope,f.tlsCert),after=await readFile(join(f.root,"custody","worker-attestation.json"));
    assert.equal(first.status,201);assert.equal(second.status,409);
    assert.deepEqual(after,before);assert.equal((await second.json()).error,"PUBLISHER_REPLAY_REJECTED");
  }finally{await f.close();}
});

test("rejects broker credential generation mismatch before filesystem publication",async()=>{
  const f=await fixture(broker({binding:"b".repeat(64)}));
  try{
    const response=await post(f.url,makeEnvelope(),f.tlsCert);
    assert.equal(response.status,403);assert.equal((await response.json()).error,"PUBLISHER_CREDENTIAL_BINDING_MISMATCH");
    await assert.rejects(readFile(join(f.root,"custody","worker-attestation.json")));
  }finally{await f.close();}
});

test("rejects invalid signature and expired evidence before contacting broker",async()=>{
  const state={};const f=await fixture(broker(state));
  try{
    const invalid=makeEnvelope();invalid.signature="A".repeat(86);
    const bad=await post(f.url,invalid,f.tlsCert);assert.equal(bad.status,403);
    const expired=makeEnvelope({notBefore:Date.now()-120_000,expiresAt:Date.now()-1});
    const old=await post(f.url,expired,f.tlsCert);assert.equal(old.status,400);
    assert.equal(state.calls??0,0);
  }finally{await f.close();}
});

test("rejects an unsigned or malformed nonce",async()=>{
  const state={};const f=await fixture(broker(state));
  try{
    const bad=makeEnvelope({nonce:"short"});
    const response=await post(f.url,bad,f.tlsCert);
    assert.equal(response.status,400);assert.equal(state.calls??0,0);
  }finally{await f.close();}
});

test("refuses plaintext service construction and enforces TLS hostname validation",async()=>{
  assert.throws(()=>createPublisherServer({env}),/PUBLISHER_TLS_REQUIRED/);
  const f=await fixture(broker());
  try { await assert.rejects(post(f.url,makeEnvelope(),f.tlsCert,"publisher.invalid")); }
  finally { await f.close(); }
});
