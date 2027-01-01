import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {spawn} from "node:child_process";
import {createServer} from "node:http";
import {fileURLToPath,pathToFileURL} from "node:url";
const root=path.dirname(fileURLToPath(import.meta.url));
const entry=path.join(root,"openclaw-pc-dev-consumer.mjs");
const id="f9081674-7575-4cb3-a627-d51c264f7ef5",receipt="cbd57297-a341-4d87-9281-ca18f814aaab",queued="e1b9893c-f2f1-4647-aeec-2e974404d75d";
const route="/api/ai/agent-runtime/dev/gpt02/continue-partial/after-review";
const token="SYNTHETIC_ONLY_NO_REAL_CREDENTIAL";
function launch(t,{item,target="",origin="",worker="openclaw-pc-worker-dev"}={}){
 const home=fs.mkdtempSync(path.join(os.tmpdir(),"cst-consumer-synthetic-home-"));
 t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
 fs.mkdirSync(path.join(home,"aicore-worker-bootstrap"),{recursive:true});
 fs.mkdirSync(path.join(home,"CST","OpenClaw","gpt02-deepseek-callback-outbox"),{recursive:true});
 fs.writeFileSync(path.join(home,"aicore-worker-bootstrap","ai-worker-dev.env"),"AI_CORE_OPENCLAW_CLIENT_ID=openclaw-pc-worker-dev\nAI_CORE_BASE_URL=https://mock.invalid/api\nAI_CORE_SCOPED_AGENT_TOKEN="+token+"\n");
 const file=path.join(home,"CST","OpenClaw","gpt02-deepseek-callback-outbox",id+".json");
 if(item)fs.writeFileSync(file,JSON.stringify(item));
 const preload=path.join(home,"guard.mjs");
 fs.writeFileSync(preload,[
  'import os from "node:os";',
  'import path from "node:path";',
  'if(path.resolve(os.homedir())!==path.resolve(process.env.CST_TEST_HOME))throw Error("SYNTHETIC_HOME_MISMATCH");',
  'const original=globalThis.fetch;',
  'globalThis.fetch=async(url,init)=>{',
  '  if(String(url)!=="https://mock.invalid'+route+'"||init?.method!=="POST"||init?.redirect!=="manual"||init?.headers?.Authorization!=="Bearer '+token+'")throw Error("UNEXPECTED_NETWORK_DENIED");',
  '  if(!/^http:\\/\\/127\\.0\\.0\\.1:\\d+$/.test(process.env.CST_TEST_ORIGIN))throw Error("MOCK_NETWORK_DENIED");',
  '  return original(process.env.CST_TEST_ORIGIN+"'+route+'",{...init,redirect:"manual"});',
  '};'
 ].join("\n"));
 const env={SystemRoot:process.env.SystemRoot,PATH:path.dirname(process.execPath),TEMP:home,TMP:home,USERPROFILE:home,HOME:home,LOCALAPPDATA:home,CST_TEST_HOME:home,CST_TEST_ORIGIN:origin,AI_CORE_OPENCLAW_REVIEW_WORKER_ID:worker,AI_CORE_OPENCLAW_FLUSH_CALLBACK_OUTBOX_ONLY:"true",AI_CORE_OPENCLAW_TARGET_COMMAND_ID:target};
 const done=new Promise((resolve,reject)=>{
  const p=spawn(process.execPath,["--import",pathToFileURL(preload).href,entry],{env,windowsHide:true,stdio:["ignore","pipe","pipe"]});
  let stdout="",stderr="";p.stdout.on("data",c=>stdout+=c);p.stderr.on("data",c=>stderr+=c);
  const timer=setTimeout(()=>{p.kill();reject(Error("SYNTHETIC_PROCESS_TIMEOUT"));},5000);
  p.on("error",e=>{clearTimeout(timer);reject(e);});
  p.on("close",code=>{clearTimeout(timer);resolve({code,stdout,stderr,file});});
 });
 return done;
}
const old={version:1,commandId:id,createdAt:"2026-12-30T20:27:04.859Z",attempts:5,lastStatus:"REJECTED"};
test("actual consumer flush refuses exhausted legacy record: no claim or external access",async t=>{
 const r=await launch(t,{item:old});
 assert.equal(r.code,1,r.stderr);assert.match(r.stdout,/pending=1/);assert.doesNotMatch(r.stdout,/FLUSH_ONLY_COMPLETE/);assert.deepEqual(JSON.parse(fs.readFileSync(r.file)),old);
});
test("actual consumer flush with target command is denied",async t=>{
 const r=await launch(t,{target:id});
 assert.notEqual(r.code,0);assert.match(r.stderr,/CALLBACK_OUTBOX_TARGET_CONFLICT/);
});
test("actual consumer flush verifies mock continuation receipt, without browser or claim",async t=>{
 let count=0;
 const server=createServer((req,res)=>{
  count++;assert.equal(req.url,route);assert.equal(req.method,"POST");assert.equal(req.headers.authorization,"Bearer "+token);
  let body="";req.on("data",c=>body+=c);req.on("end",()=>{assert.deepEqual(JSON.parse(body),{reviewCommandId:id,reviewResponseId:receipt});res.writeHead(200,{"content-type":"application/json"});res.end(JSON.stringify({accepted:true,queued:true,alreadyQueued:true,reviewCommandId:id,reviewResponseId:receipt,commandId:queued,reviewDecision:"PASS"}));});
 });
 await new Promise(r=>server.listen(0,"127.0.0.1",r));t.after(()=>{server.closeAllConnections();server.close();});
 const r=await launch(t,{item:{...old,attempts:0,lastStatus:"PENDING",reviewResponseId:receipt},origin:"http://127.0.0.1:"+server.address().port});
 assert.equal(r.code,0,r.stderr);assert.match(r.stdout,/resolved=1 pending=0/);assert.match(r.stdout,/CALLBACK_OUTBOX_FLUSH_ONLY_COMPLETE/);assert.equal(count,1);assert.ok(!fs.existsSync(r.file));
});
test("PCHP standby cannot enter DELL outbox flush",async t=>{
 const r=await launch(t,{worker:"openclaw-pchp-dev"});
 assert.notEqual(r.code,0);assert.match(r.stderr,/CALLBACK_OUTBOX_TARGET_CONFLICT/);
});
