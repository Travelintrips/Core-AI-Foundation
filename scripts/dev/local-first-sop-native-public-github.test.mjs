import test from "node:test";
import assert from "node:assert/strict";
import {gitBlobSha} from "./local-first-sop-pilot.mjs";
import {readPublicGitHubPin} from "./local-first-sop-native-public-github.mjs";
import {createNativeDocumentReader} from "./local-first-sop-native-client.mjs";
const bytes=Buffer.from("READ FIRST"),pin={repo:"Travelintrips/Core-AI-Foundation",commit:"a".repeat(40),blob:gitBlobSha(bytes),path:"AGENTS.md"};
const json=x=>new Response(JSON.stringify(x),{headers:{"content-type":"application/json"}});
const doc={type:"file",sha:pin.blob,encoding:"base64",content:bytes.toString("base64"),size:bytes.length};
test("public HTTPS explicit opt-in; exact host/ref and no auth or redirect",async()=>{
 let calls=0;const fetchImpl=async(url,o)=>{calls++;assert.equal(url.origin,"https://api.github.com");assert.equal(url.searchParams.get("ref"),pin.commit);assert.equal(o.redirect,"error");assert.equal(o.headers.authorization,undefined);return json(doc)};
 await assert.rejects(readPublicGitHubPin(pin,{fetchImpl}),/DENIED/);
 assert.equal(calls,0);
 assert.deepEqual(await readPublicGitHubPin(pin,{enabled:true,fetchImpl}),bytes);assert.equal(calls,1);
});
test("public content SHA and byte size mismatch rejected, repo/ref/path constrained",async()=>{
 for(const p of [{...pin,repo:"unknown/other"},{...pin,commit:"develop"},{...pin,path:"../AGENTS.md"}])
  await assert.rejects(readPublicGitHubPin(p,{enabled:true,fetchImpl:async()=>assert.fail("network")}),/DENIED/);
 await assert.rejects(readPublicGitHubPin(pin,{enabled:true,fetchImpl:async()=>json({...doc,content:Buffer.from("WRONG DATA").toString("base64")})}),/BLOB_MISMATCH/);
});
test("native client public mode only allowed when no checkout deliberately registered",async()=>{
 let calls=0;const fetchImpl=async()=>{calls++;return json(doc)};
 const reader=createNativeDocumentReader({githubMode:"public-https",allowGithub:true,fetchImpl,execute:async()=>assert.fail("no CLI")});
 assert.deepEqual(await reader(pin),bytes);assert.equal(calls,1);
 const deny=createNativeDocumentReader({githubMode:"public-https",allowGithub:false,fetchImpl});
 await assert.rejects(deny(pin),/LOCAL_CHECKOUT_REQUIRED/);assert.equal(calls,1);
});
test("401/private or rate-limited output is not retried or treated as a pin",async()=>{
 let calls=0;await assert.rejects(readPublicGitHubPin(pin,{enabled:true,fetchImpl:async()=>{calls++;return new Response("",{status:403})}}),/UNAVAILABLE/);assert.equal(calls,1);
});
