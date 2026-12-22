// CST-DEV one-shot native reader/receiver. No queue claim, dispatch, session wake,
// model call, credential issuance, database writes by the client or generic worker.
// A trusted supervisor MUST provision the single-role binding and scoped credential.
import {execFile} from "node:child_process";
import {promisify} from "node:util";
import {open,lstat} from "node:fs/promises";
import {constants} from "node:fs";
import {isAbsolute} from "node:path";
import {pathToFileURL} from "node:url";
import {buildSopReadReceipt,gitBlobSha} from "./local-first-sop-pilot.mjs";
import {readPublicGitHubPin} from "./local-first-sop-native-public-github.mjs";

const exec = promisify(execFile);
const sha = x => typeof x==="string" && /^[a-f0-9]{40}$/.test(x);
const event = x => typeof x==="string" && /^[A-Za-z0-9:._-]{1,160}$/.test(x);
const fingerprint = x => typeof x==="string" && /^[a-f0-9]{64}$/.test(x);
const fields = ["jobId","commandId","correlationId","eventId","repository","branch",
  "environment","policyVersion","policyCommit","baseSha","projectGuidancePath",
  "projectGuidanceBlob","checkpointRef","executorId","leaseId","leaseFence"];
const devPath="/api/ai/agent-runtime/dev/sop-read";
const exactDevOrigin="https://dev.cstlogistic.co.id";
const isolatedHost=host=>["localhost","127.0.0.1","[::1]"].includes(host)||/^sop-qa-[a-f0-9]{12,32}$/.test(host);

function validBinding(binding) {
  if (!binding || binding.environment!=="CST-DEV" ||
      fields.some(k=>k==="leaseFence"?
        !Number.isSafeInteger(binding[k])||binding[k]<1:
        typeof binding[k]!=="string"||!binding[k]||binding[k].length>200) ||
      !["jobId","commandId","correlationId","eventId"].every(k=>event(binding[k])) ||
      !["policyCommit","baseSha","projectGuidanceBlob"].every(k=>sha(binding[k])) ||
      !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(binding.repository) ||
      ["main","master","production","prod"].includes(binding.branch.toLowerCase()))
    throw Error("NATIVE_BINDING_INVALID");
  return structuredClone(binding);
}
function matchAssignment(assignment,binding,nowMs) {
  if (!assignment || fields.some(k=>assignment[k]!==binding[k]) ||
      assignment.activeExecutorCount!==1 ||
      !Array.isArray(assignment.approvedActions) || assignment.approvedActions.length!==1 ||
      assignment.approvedActions[0]!=="read" ||
      !Number.isSafeInteger(assignment.nowMs) ||
      Math.abs(nowMs-assignment.nowMs)>30000 ||
      !Number.isSafeInteger(assignment.leaseExpiresAtMs) ||
      assignment.leaseExpiresAtMs<=nowMs ||
      !Number.isSafeInteger(assignment.leaseIssuedAtMs) ||
      assignment.leaseIssuedAtMs>assignment.nowMs ||
      !Array.isArray(assignment.runbookPins)||assignment.runbookPins.length>16)
    throw Error("NATIVE_ASSIGNMENT_DENIED");
}
// The URL and exact trusted origin come from supervisor configuration, not job
// payloads or redirects. A private isolated TLS origin must be explicitly opted in;
// do not disable certificate validation or share the active DEV worker token.
export function createNativeSopTransport({endpoint,approvedOrigin,role,token,isolated=false,fetchImpl=fetch}) {
  const base = new URL(endpoint), approved = new URL(approvedOrigin);
  if (!["producer","receiver"].includes(role) ||
      typeof token!=="string"||! /^[A-Za-z0-9._~+\/-]{32,512}={0,2}$/.test(token) ||
      approved.protocol!=="https:"||approved.href!==approved.origin+"/" ||
      base.protocol!=="https:"||base.origin!==approved.origin ||
      base.username||base.password||base.search||base.hash ||
      (isolated!==true && (base.origin!==exactDevOrigin||base.pathname!==devPath)) ||
      (isolated===true && (!isolatedHost(base.hostname)||!base.port||Number(base.port)<1024||base.pathname!==devPath&&base.pathname!=="/")))
    throw Error("NATIVE_TRANSPORT_DENIED");
  const prefix=base.pathname==="/"?"":base.pathname;
  async function request(method,path,body) {
    if ((role==="producer" && !((method==="GET"&&path==="/assignment")||(method==="POST"&&path==="/receipt"))) ||
      (role==="receiver" && !(method==="GET"&&/^\/ack\/[A-Za-z0-9:._-]{1,160}$/.test(path))))
      throw Error("NATIVE_ROLE_DENIED");
    const response=await fetchImpl(new URL(prefix+path,base.origin),{
      method,redirect:"error",cache:"no-store",signal:AbortSignal.timeout(12000),
      headers:{"authorization":"Bearer "+token,"accept":"application/json",
        ...(body===undefined?{}:{"content-type":"application/json"})},
      ...(body===undefined?{}:{body:JSON.stringify(body)})
    });
    if (!response.ok) throw Error("NATIVE_HTTP_"+String(response.status));
    if (!response.headers.get("content-type")?.toLowerCase().startsWith("application/json"))
      throw Error("NATIVE_RESPONSE_TYPE_DENIED");
    if (!response.body) throw Error("NATIVE_EMPTY_RESPONSE");
    const parts=[];let size=0;
    for await (const chunk of response.body) {
      size+=chunk.length;if(size>65536)throw Error("NATIVE_RESPONSE_TOO_LARGE");
      parts.push(Buffer.from(chunk));
    }
    return JSON.parse(Buffer.concat(parts).toString("utf8"));
  }
  return Object.freeze({
    getAssignment:()=>request("GET","/assignment"),
    submitReceipt:receipt=>request("POST","/receipt",receipt),
    readAck:id=>event(id)?request("GET","/ack/"+id):Promise.reject(Error("NATIVE_EVENT_DENIED"))
  });
}

// LOCAL FIRST: consume immutable Git object bytes, never the mutable working tree.
// A known local checkout with a wrong/missing pin fails closed (no fallback).
// Remote GitHub is only an explicitly approved read connector when no local
// checkout for that repo is provisioned. No shell interpolation or secret output.
const checkedPin=p=>p&&/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(p.repo)&&sha(p.commit)&&sha(p.blob)&&
  typeof p.path==="string"&&p.path.length<=512&&/^[A-Za-z0-9_.\/-]+$/.test(p.path)&&
  !p.path.split("/").some(x=>!x||x==="."||x==="..");
function safeChildEnv(allowGithub) {
  const keys=["PATH","Path","HOME","USERPROFILE","APPDATA","LOCALAPPDATA","SystemRoot","SYSTEMROOT","TEMP","TMP","TMPDIR","XDG_CONFIG_HOME"];
  if(allowGithub)keys.push("GH_CONFIG_DIR","GH_TOKEN","GITHUB_TOKEN");
  return {...Object.fromEntries(keys.filter(k=>process.env[k]!==undefined).map(k=>[k,process.env[k]])),
    GIT_OPTIONAL_LOCKS:"0",GIT_NO_LAZY_FETCH:"1",GH_PROMPT_DISABLED:"1",GH_HOST:"github.com"};
}
export function createNativeDocumentReader({checkouts={},allowGithub=false,githubMode="gh",execute=exec,fetchImpl=fetch}) {
  if(!["gh","public-https"].includes(githubMode))throw Error("NATIVE_GITHUB_MODE_DENIED");
  const trusted=new Map(Object.entries(checkouts));
  for(const [repo,root] of trusted)if(!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)||!isAbsolute(root))throw Error("NATIVE_CHECKOUT_INVALID");
  return async pin=>{
    if(!checkedPin(pin))throw Error("NATIVE_PIN_INVALID");
    const root=trusted.get(pin.repo);
    const opts={encoding:"buffer",timeout:12000,maxBuffer:1600000,windowsHide:true};
    let bytes;
    if(root){
      const tree=await execute("git",["--no-replace-objects","-C",root,"ls-tree","-z",pin.commit,"--",pin.path],{...opts,env:safeChildEnv(false)});
      const expected="100644 blob "+pin.blob+"\t"+pin.path+"\0";
      const executable="100755 blob "+pin.blob+"\t"+pin.path+"\0";
      if(![expected,executable].includes(tree.stdout.toString("utf8")))throw Error("NATIVE_LOCAL_PIN_MISMATCH");
      bytes=(await execute("git",["--no-replace-objects","-C",root,"cat-file","blob",pin.blob],{...opts,env:safeChildEnv(false)})).stdout;
    } else {
      if(allowGithub!==true)throw Error("NATIVE_LOCAL_CHECKOUT_REQUIRED");
      if(githubMode==="public-https")return readPublicGitHubPin(pin,{enabled:true,fetchImpl});
      const target="/repos/"+pin.repo+"/contents/"+pin.path.split("/").map(encodeURIComponent).join("/")+"?ref="+pin.commit;
      const out=await execute("gh",["api","--hostname","github.com","--method","GET",target],{...opts,env:safeChildEnv(true)});
      const doc=JSON.parse(out.stdout.toString("utf8"));
      if(doc?.type!=="file"||doc.encoding!=="base64"||doc.sha!==pin.blob||typeof doc.content!=="string")
        throw Error("NATIVE_REMOTE_PIN_MISMATCH");
      bytes=Buffer.from(doc.content.replace(/\r?\n/g,""),"base64");
    }
    if(!Buffer.isBuffer(bytes)||bytes.length===0||bytes.length>1048576||gitBlobSha(bytes)!==pin.blob)
      throw Error("NATIVE_DOCUMENT_CONTENT_MISMATCH");
    return bytes;
  };
}

export async function runNativeSopProducer({binding,transport,readDocument,now=Date.now}) {
  binding=validBinding(binding);
  const assignment=await transport.getAssignment();
  matchAssignment(assignment,binding,now());
  const receipt=await buildSopReadReceipt(assignment,readDocument);
  if(assignment.leaseExpiresAtMs<=now())throw Error("NATIVE_LEASE_EXPIRED_BEFORE_SUBMIT");
  // A lost response is uncertain: reconcile by receiver/status, never retry POST automatically.
  let result;
  try{result=await transport.submitReceipt(receipt);}
  catch{throw Error("NATIVE_SUBMIT_UNCERTAIN_RECONCILE_NO_RETRY");}
  if(result?.matched!==true||result.reason!=="SOP_READ_ACK_VERIFIED"||!fingerprint(result.fingerprint))
    throw Error("NATIVE_RECEIPT_NOT_ACCEPTED");
  return {stage:"RECEIPT_ACCEPTED_NOT_FINAL_ACK",jobId:binding.jobId,eventId:binding.eventId,fingerprint:result.fingerprint};
}
// Receiver is run with a DIFFERENT scoped credential/process. The expected
// fingerprint must be obtained from trusted evidence, not its own response.
export async function runNativeSopReceiver({binding,transport,expectedFingerprint}) {
  binding=validBinding(binding);
  if(!fingerprint(expectedFingerprint))throw Error("NATIVE_EXPECTED_FINGERPRINT_REQUIRED");
  const evidence=await transport.readAck(binding.eventId);
  if(evidence?.jobId!==binding.jobId||evidence.fingerprint!==expectedFingerprint)
    throw Error("NATIVE_INDEPENDENT_ACK_MISMATCH");
  return {stage:"INDEPENDENT_RECEIPT_ACK_MATCH",jobId:binding.jobId,eventId:binding.eventId,fingerprint:expectedFingerprint};
}

// Default-OFF executable. Trusted supervisor passes a read-only config file,
// one role's token, and exact one-shot flag. It never loads existing worker env.
async function main(){
  if(process.env.CST_SOP_READ_ONCE!=="1"||process.argv.length!==3||process.argv[2]!=="--sop-read-once")
    throw Error("NATIVE_ONE_SHOT_DISABLED");
  const path=process.env.CST_SOP_READ_CONFIG;
  if(!path||!isAbsolute(path))throw Error("NATIVE_CONFIG_REQUIRED");
  const stat=await lstat(path);
  if(!stat.isFile()||stat.isSymbolicLink()||stat.size>65536)throw Error("NATIVE_CONFIG_DENIED");
  const handle=await open(path,constants.O_RDONLY|(constants.O_NOFOLLOW??0));
  let cfg;try{
    const current=await handle.stat();
    if(!current.isFile()||current.size>65536||current.dev!==stat.dev||current.ino!==stat.ino)throw Error("NATIVE_CONFIG_CHANGED");
    cfg=JSON.parse(await handle.readFile("utf8"));
  }finally{await handle.close();}
  const role=cfg.role;
  const transport=createNativeSopTransport({endpoint:cfg.endpoint,approvedOrigin:cfg.approvedOrigin,
    role,token:process.env.CST_SOP_READ_TOKEN,isolated:cfg.isolated===true});
  const result=role==="producer"?await runNativeSopProducer({binding:cfg.binding,transport,
    readDocument:createNativeDocumentReader({checkouts:cfg.checkouts,allowGithub:cfg.allowGithub===true,githubMode:cfg.githubMode??"gh"})}):
    await runNativeSopReceiver({binding:cfg.binding,transport,expectedFingerprint:cfg.expectedFingerprint});
  console.log(JSON.stringify(result));
}
if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url)
  main().catch(()=>{console.error("NATIVE_SOP_READ_BLOCKED");process.exitCode=1;});
