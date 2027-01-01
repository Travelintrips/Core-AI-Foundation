// Linux-only adapter for the existing bound worker. No network-body capture,
// session export, provider endpoint replay, new tabs or login automation.
import fs from "node:fs";
import path from "node:path";
import { createHash, createPrivateKey, sign } from "node:crypto";
const WORKER="openclaw-vps-chatgpt-wake-dev";
const KEY=WORKER+"-ed25519-v1";
const UUID=/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const HEX=/^[a-f0-9]{64}$/;
const TARGET=/^[a-fA-F0-9]{32}$/;
const sha=value=>createHash("sha256").update(value,"utf8").digest("hex");
const need=(ok,reason)=>{if(!ok)throw new Error(reason);};
const ROOT_PROFILE="/var/lib/cst-chatgpt-desktop";

export function attemptDigest(commandId,claimToken,revision){
  need(UUID.test(commandId)&&UUID.test(claimToken)&&HEX.test(revision),"VPS_ATTEMPT_IDENTITY_INVALID");
  return sha(JSON.stringify(["vps-wake-claim/v1",commandId,WORKER,claimToken,revision]));
}
export function nativeMessage(context,work){
  // Match existing helper's single-line protocol; no arbitrary commands.
  const task=work.instruction.match(/ task=([A-Za-z0-9_-]+)$/)?.[1];
  let text="";
  if(task){const b=Buffer.from(task,"base64url");need(b.toString("base64url")===task,"VPS_TASK_ENCODING");text=new TextDecoder("utf-8",{fatal:true}).decode(b);}
  const escaped=value=>JSON.stringify(value).replace(/[^\x00-\x7f]/g,c=>"\\u"+c.charCodeAt(0).toString(16).padStart(4,"0"));
  let job=text?"Kerjakan job AI Core berikut (JSON-escaped UTF-8, interpretasikan isi string setelah decoding): "+escaped(text)+". ":
    "Lanjutkan pekerjaan sebelumnya. Periksa checkpoint AI Core DEV dan kerjakan sampai hasil terverifikasi. ";
  if(text.includes('"SOP_CHECKPOINT"')&&UUID.test(work.commandId)&&typeof context.metadata.correlationId==="string"){
    job+=" Khusus checkpoint DEV ini, jika dan hanya jika langkah pertama memang PAUSED, balas SATU objek JSON mentah (tanpa Markdown, tag escape, atau teks di luar JSON). Gunakan commandId="+escaped(work.commandId)+" dan correlationId="+escaped(context.metadata.correlationId)+" sebagai properti JSON. Tempatkan token attestation ACK yang diwajibkan SATU kali di properti string JSON attestationAck, bukan setelah objek. Pertahankan kind=SOP_CHECKPOINT, status=PAUSED, jobId, checkpointId, sopVersion, nextStepId dari SOP; jangan mengarang tanda tangan, checkpointReceipt, atau ACK akhir. ";
  }
  const message="[AI_CORE_WAKE:"+context.eventId+"] [AI_CORE_ATTEST:"+context.challenge+"] "+job+
    "Jangan melewati persetujuan keamanan, jangan mengubah PROD. Pada balasan pertama setelah wake ini, sertakan token [AI_CORE_ATTEST_ACK:"+context.challenge+"] satu kali.";
  need(message.length<=4096&&!/[^\x20-\x7e]/.test(message),"VPS_MESSAGE_INVALID");
  need([context.eventId,context.challenge].every(x=>HEX.test(x)),"VPS_MARKER_INVALID");
  for(const marker of ["[AI_CORE_WAKE:"+context.eventId+"]","[AI_CORE_ATTEST:"+context.challenge+"]","[AI_CORE_ATTEST_ACK:"+context.challenge+"]"])
    need(message.split(marker).length===2,"VPS_MARKER_AMBIGUOUS");
  return message;
}

// Pure evidence validation shared by preflight, post-Send observation and tests.
export function verifyVisibleReply(view,message,event,challenge){
  need(view&&Array.isArray(view.messages)&&view.messages.length<=5000&&view.messages.every(x=>x&&typeof x.text==="string"&&x.text.length<=262144&&typeof x.id==="string"&&typeof x.role==="string"),"VPS_VIEW_INVALID");
  if(view.stop||view.blocked)return null;
  const wake="[AI_CORE_WAKE:"+event+"]",ack="[AI_CORE_ATTEST_ACK:"+challenge+"]";
  const users=view.messages.filter(x=>x.role==="user"&&x.text?.includes(wake));
  if(users.length===0)return null;
  need(users.length===1&&users[0].text===message&&UUID.test(users[0].id),"VPS_USER_PROOF_AMBIGUOUS");
  const user=users[0],pos=view.messages.indexOf(user),next=view.messages[pos+1];
  if(!next)return null;
  need(pos+2===view.messages.length,"VPS_REPLY_NOT_LATEST");
  need(next.role==="assistant"&&UUID.test(next.id)&&next.id!==user.id,"VPS_ASSISTANT_ID_UNVERIFIED");
  const acks=view.messages.filter(x=>x.role==="assistant"&&x.text?.includes(ack));
  if(acks.length===0)return null;
  need(acks.length===1&&acks[0]===next&&next.text.split(ack).length===2&&!next.text.includes(wake)&&next.text.length<=4000,"VPS_ASSISTANT_PROOF_AMBIGUOUS");
  need(view.messages.filter(x=>x.id===user.id).length===1&&view.messages.filter(x=>x.id===next.id).length===1,"VPS_DUPLICATE_MESSAGE_ID");
  return {assistantMessageId:next.id,assistantResponseText:next.text,assistantResponseHash:sha(next.text),userMessageId:user.id};
}

export function assertProcessIdentity({pid,port,profile=ROOT_PROFILE,read=fs.readFileSync,readlink=fs.readlinkSync,realpath=fs.realpathSync,list=fs.readdirSync}){
  need(process.platform==="linux"&&Number.isInteger(pid)&&pid>1&&Number.isInteger(port)&&port>=1024&&port<=65535,"VPS_PROCESS_CONTEXT_INVALID");
  need(profile===ROOT_PROFILE&&realpath(profile)===profile,"VPS_PROFILE_PATH_INVALID");
  const argv=read("/proc/"+pid+"/cmdline").toString().split("\0").filter(Boolean);
  const exact=(prefix,value)=>argv.filter(a=>a.startsWith(prefix)).length===1&&argv.includes(prefix+value);
  need(exact("--user-data-dir=",profile)&&exact("--remote-debugging-port=",String(port))&&exact("--remote-debugging-address=","127.0.0.1")&&!argv.some(a=>a.startsWith("--type=")),"VPS_CHROME_PROCESS_MISMATCH");
  need(path.basename(readlink("/proc/"+pid+"/exe"))==="chrome","VPS_CHROME_EXECUTABLE_MISMATCH");
  // Require a uniquely owned loopback listener in this PID's namespace.
  const hex=port.toString(16).padStart(4,"0").toUpperCase();
  const listening=read("/proc/net/tcp","utf8").split("\n").slice(1).map(s=>s.trim().split(/\s+/)).filter(a=>a[1]?.split(":")[1]===hex&&a[3]==="0A");
  need(listening.length===1&&listening[0][1]==="0100007F:"+hex,"VPS_CDP_NOT_EXCLUSIVE_LOOPBACK");
  const ipv6=read("/proc/net/tcp6","utf8").split("\n").slice(1).map(s=>s.trim().split(/\s+/)).filter(a=>a[1]?.split(":")[1]===hex&&a[3]==="0A");
  need(ipv6.length===0,"VPS_CDP_IPV6_LISTENER_DENIED");
  const inode=listening[0][9];
  need(list("/proc/"+pid+"/fd").some(fd=>{try{return readlink("/proc/"+pid+"/fd/"+fd)==="socket:["+inode+"]";}catch{return false;}}),"VPS_CDP_LISTENER_NOT_OWNED");
  const stat=read("/proc/"+pid+"/stat","utf8");const end=stat.lastIndexOf(")");
  const start=stat.slice(end+2).split(" ")[19];need(/^\d+$/.test(start),"VPS_PID_START_UNVERIFIED");
  need(/^\d+$/.test(inode),"VPS_SOCKET_INODE_INVALID");
  return start+":"+inode;
}

async function inventory(port,signal){
  const res=await fetch("http://127.0.0.1:"+port+"/json",{redirect:"error",signal:AbortSignal.any([signal,AbortSignal.timeout(4000)])});
  need(res.ok,"VPS_CDP_INVENTORY_UNAVAILABLE");
  const text=await res.text();need(text.length<=524288,"VPS_CDP_INVENTORY_LIMIT");
  const rows=JSON.parse(text);need(Array.isArray(rows),"VPS_CDP_INVENTORY_INVALID");return rows;
}
export function selectExactTarget(rows,url,port){
  const matches=rows.filter(t=>t?.type==="page"&&t.url===url);
  need(matches.length===1&&TARGET.test(matches[0].id),"VPS_EXACT_TAB_REQUIRED");
  const t=matches[0],expected="ws://127.0.0.1:"+port+"/devtools/page/"+t.id;
  need(t.webSocketDebuggerUrl===expected,"VPS_CDP_WEBSOCKET_IDENTITY_MISMATCH");
  return {id:t.id,ws:expected};
}
async function connect(target,guard,signal){
  guard();const ws=new WebSocket(target.ws);
  let seq=0;const pending=new Map();
  let closed=false; const close=()=>{if(closed)return;closed=true;for(const item of pending.values()){clearTimeout(item.timer);item.reject(new Error("VPS_CDP_CLOSED"));}pending.clear();try{ws.close();}catch{}};
  signal.addEventListener("abort",close,{once:true});
  await new Promise((resolve,reject)=>{const timer=setTimeout(()=>{close();reject(new Error("VPS_CDP_CONNECT_TIMEOUT"));},4000);
    ws.onopen=()=>{clearTimeout(timer);resolve();};ws.onerror=()=>{clearTimeout(timer);reject(new Error("VPS_CDP_CONNECT_FAILED"));};});
  ws.onclose=close;
  ws.onmessage=e=>{try{const m=JSON.parse(e.data);const p=pending.get(m.id);if(!p)return;pending.delete(m.id);clearTimeout(p.timer);if(m.error)p.reject(new Error("VPS_CDP_COMMAND_REJECTED"));else p.resolve(m.result);}catch{close();}};
  return {close:()=>{signal.removeEventListener("abort",close);close();},call:(method,params={})=>{guard();return new Promise((resolve,reject)=>{const id=++seq;const timer=setTimeout(()=>{pending.delete(id);reject(new Error("VPS_CDP_COMMAND_TIMEOUT"));close();},5000);pending.set(id,{resolve,reject,timer});try{ws.send(JSON.stringify({id,method,params}));}catch{close();}});}};
}
// Only visible, rendered message DOM and controls. No hidden storage or APIs.
const VIEW=`(()=>{const visible=e=>!!(e&&e.getClientRects().length&&getComputedStyle(e).visibility==="visible");
const editors=[...document.querySelectorAll('[contenteditable="true"][role="textbox"]')].filter(visible);
const buttons=[...document.querySelectorAll('button')].filter(visible);
const name=e=>(e.getAttribute('aria-label')||e.getAttribute('data-placeholder')||e.innerText||'').trim();
const stop=buttons.some(b=>/^(Stop|Stop generating|Hentikan|Hentikan pembuatan)$/i.test(name(b)));
const blocked=[...document.querySelectorAll('[role="alert"],[role="dialog"]')].filter(visible).some(e=>/captcha|verify you are|rate limit|too many requests|try again later|access denied/i.test(e.innerText||''));
const messages=[...document.querySelectorAll('[data-message-author-role][data-message-id]')].filter(visible).map(e=>({role:e.getAttribute('data-message-author-role'),id:e.getAttribute('data-message-id'),text:e.innerText||''}));
return {url:location.href,stop,blocked,editors:editors.map(e=>({name:name(e),draft:e.innerText||'',focused:document.activeElement===e})),messages};})()`;
async function viewOf(cdp,url){const r=await cdp.call("Runtime.evaluate",{expression:VIEW,returnByValue:true});const v=r?.result?.value;
  need(v&&v.url===url&&Array.isArray(v.editors)&&v.editors.length===1&&["Ask ChatGPT","Tanya ChatGPT"].includes(v.editors[0].name)&&Array.isArray(v.messages),"VPS_VISIBLE_PAIRING_UNVERIFIED");return v;}
export function reserveAttempt(dir,context,message,target,attempt,revision){
  need(HEX.test(context.wakeBinding.bindingFingerprint)&&HEX.test(context.eventId)&&UUID.test(context.conversationId)&&TARGET.test(target.id)&&HEX.test(attempt)&&HEX.test(revision),"VPS_RESERVATION_IDENTITY_INVALID");
  const st=fs.lstatSync(dir);need(st.isDirectory()&&!st.isSymbolicLink()&&(st.mode&0o077)===0&&st.uid===process.getuid(),"VPS_RECEIPT_DIRECTORY_UNSAFE");
  const file=path.join(dir,context.wakeBinding.bindingFingerprint+"-"+context.eventId+".native-input.json");
  const data={version:1,state:"SEND_RESERVED_OUTCOME_UNKNOWN",eventId:context.eventId,bindingFingerprint:context.wakeBinding.bindingFingerprint,
    conversationId:context.conversationId,rawTargetId:target.id,messageHash:sha(message),claimAttemptDigest:attempt,configRevision:revision,reservedAt:new Date().toISOString()};
  const fd=fs.openSync(file,fs.constants.O_WRONLY|fs.constants.O_CREAT|fs.constants.O_EXCL|fs.constants.O_NOFOLLOW,0o600);
  try{fs.writeFileSync(fd,JSON.stringify(data));fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
  const dfd=fs.openSync(dir,fs.constants.O_DIRECTORY|fs.constants.O_RDONLY);try{fs.fsyncSync(dfd);}finally{fs.closeSync(dfd);}
  return data;
}
function assertRegistry(runtime,context){
  const now=runtime.readPairings();
  const rows=now?.enabled===true&&Array.isArray(now.bindings)?now.bindings.filter(x=>x.enabled===true&&["accountAlias","ownerChannel","targetConversationId","workerId","browserProfile","bindingFingerprint"].every(k=>x[k]===context.wakeBinding[k])):[];
  need(rows.length===1&&HEX.test(context.wakeBinding.bindingFingerprint)&&context.wakeBinding.workerId===WORKER,"VPS_LOCAL_BINDING_REVOKED");
}
export async function probeVpsNative(runtime,context,lease){
  need(runtime.vps?.explicitlyEnabled===true&&context.wakeBinding?.workerId===WORKER,"VPS_NATIVE_NOT_ACTIVATED");
  const {pid,port}=runtime.vps,url="https://chatgpt.com/c/"+context.conversationId;
  assertRegistry(runtime,context);
  const start=assertProcessIdentity({pid,port});
  const controller=new AbortController();
  const guard=()=>{need(!controller.signal.aborted&&(!lease||lease.usable()),"VPS_LEASE_UNAVAILABLE");assertRegistry(runtime,context);
    need(assertProcessIdentity({pid,port})===start,"VPS_BROWSER_REPLACED");};
  if(lease?.abort?.signal)lease.abort.signal.addEventListener("abort",()=>controller.abort(),{once:true});
  const target=selectExactTarget(await inventory(port,controller.signal),url,port);
  const cdp=await connect(target,guard,controller.signal);
  try{const view=await viewOf(cdp,url);need(!view.stop&&!view.blocked&&view.editors[0].draft==="","VPS_COMPOSER_NOT_IDLE");
    return {target,cdp,guard,url,controller,view,processIdentity:start};}catch(e){cdp.close();controller.abort();throw e;}
}
function signPayload(privateKeyPath,payload){
  const fd=fs.openSync(privateKeyPath,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW);
  try{const s=fs.fstatSync(fd);need(s.isFile()&&s.uid===process.getuid()&&(s.mode&0o077)===0&&s.size<=8192,"VPS_SIGNER_FILE_UNSAFE");
    const secret=fs.readFileSync(fd);try{const key=createPrivateKey(secret);need(key.asymmetricKeyType==="ed25519","VPS_SIGNER_KEY_INVALID");return sign(null,Buffer.from(payload,"utf8"),key).toString("base64");}finally{secret.fill(0);}}
  finally{fs.closeSync(fd);}
}
export function attestationPayload(a){
 return ["dev-chatgpt-assistant-attestation/v2",...["keyId","workerId","conversationId","eventId","challenge","assistantMessageId","assistantResponseHash","observedAt","bindingFingerprint","browserProfile","claimAttemptDigest","configRevision","nativeProcessEvidenceDigest"].map(k=>k+"="+a[k])].join("\n");
}
export async function executeVpsNative(context,work,runtime,lease){
  const rev=context.metadata.vpsWakeConfigRevision,attempt=attemptDigest(work.commandId,work.claimToken,rev);
  const msg=nativeMessage(context,work);
  let session, reserved=false;
  try{
    session=await probeVpsNative(runtime,context,lease);
    const {cdp,guard,url,target,view}=session;
    need(!view.messages.some(x=>x.text?.includes(context.eventId)||x.text?.includes(context.challenge)),"VPS_PRIOR_EVENT_RECONCILE_REQUIRED");
    const fresh=selectExactTarget(await inventory(runtime.vps.port,session.controller.signal),url,runtime.vps.port);
    need(fresh.id===target.id,"VPS_TARGET_REPLACED");
    reserveAttempt(runtime.vps.receiptDir,context,msg,target,attempt,rev);reserved=true;
    guard();
    await cdp.call("Accessibility.enable");
    const ax=await cdp.call("Accessibility.getFullAXTree");
    const hits=ax.nodes.filter(n=>!n.ignored&&n.role?.value==="textbox"&&n.name?.value===view.editors[0].name);
    need(hits.length===1&&Number.isInteger(hits[0].backendDOMNodeId),"VPS_AX_COMPOSER_AMBIGUOUS");
    const described=await cdp.call("DOM.describeNode",{backendNodeId:hits[0].backendDOMNodeId,depth:0});
    const attrs=described.node?.attributes||[], map=Object.fromEntries(Array.from({length:attrs.length/2},(_,i)=>[attrs[2*i],attrs[2*i+1]]));
    need(map.role==="textbox"&&map.contenteditable==="true","VPS_AX_DOM_COMPOSER_MISMATCH");
    await cdp.call("DOM.focus",{backendNodeId:hits[0].backendDOMNodeId});
    const pre=await viewOf(cdp,url);need(pre.editors[0].focused&&pre.editors[0].draft===""&&!pre.stop&&!pre.blocked,"VPS_PREINPUT_GUARD_FAILED");
    await cdp.call("Input.insertText",{text:msg});
    const draft=await viewOf(cdp,url);need(draft.editors[0].focused&&draft.editors[0].draft===msg&&!draft.stop&&!draft.blocked,"VPS_DRAFT_EXACT_READBACK_FAILED");
    const tree=await cdp.call("Accessibility.getFullAXTree");
    const sends=tree.nodes.filter(n=>!n.ignored&&n.role?.value==="button"&&["Send","Kirim"].includes(n.name?.value));
    need(sends.length===1&&Number.isInteger(sends[0].backendDOMNodeId),"VPS_SEND_CONTROL_AMBIGUOUS");
    const node=await cdp.call("DOM.describeNode",{backendNodeId:sends[0].backendDOMNodeId,depth:0});
    need(node.node?.nodeName==="BUTTON","VPS_SEND_CONTROL_INVALID");
    const sendTarget=selectExactTarget(await inventory(runtime.vps.port,session.controller.signal),url,runtime.vps.port);
    need(sendTarget.id===target.id,"VPS_TARGET_REPLACED_BEFORE_SEND");
    const final=await viewOf(cdp,url);need(final.editors[0].draft===msg&&final.editors[0].focused&&!final.stop&&!final.blocked,"VPS_PRESEND_GUARD_FAILED");
    // One native UI button invocation; a timeout is ambiguous, never replay.
    const obj=await cdp.call("DOM.resolveNode",{backendNodeId:sends[0].backendDOMNodeId});need(obj.object?.objectId,"VPS_SEND_NODE_UNAVAILABLE");
    const result=await cdp.call("Runtime.callFunctionOn",{objectId:obj.object.objectId,functionDeclaration:"function(url,msg){const editors=[...document.querySelectorAll('[contenteditable=\"true\"][role=\"textbox\"]')].filter(e=>e.getClientRects().length&&getComputedStyle(e).visibility===\"visible\");if(location.href!==url||editors.length!==1||document.activeElement!==editors[0]||editors[0].innerText!==msg||this.tagName!==\"BUTTON\"||!this.isConnected||!this.getClientRects().length||this.disabled||this.getAttribute(\"aria-disabled\")===\"true\"||![\"Send\",\"Kirim\"].includes((this.getAttribute(\"aria-label\")||this.innerText||\"\").trim()))return false;this.click();return true}",arguments:[{value:url},{value:msg}],returnByValue:true});
    need(result.result?.value===true,"VPS_SEND_OUTCOME_UNKNOWN");
    let proof, previous;const deadline=Date.now()+180000;
    while(Date.now()<deadline&&lease.usable()){
      guard();const v=await viewOf(cdp,url);need(!v.blocked,"VPS_PROVIDER_BLOCKED");
      const candidate=verifyVisibleReply(v,msg,context.eventId,context.challenge);
      if(candidate&&previous&&JSON.stringify(candidate)===JSON.stringify(previous)){proof=candidate;break;}
      previous=candidate;
      if(!await lease.wait(2000))break;
    }
    need(proof&&lease.usable(),"VPS_ASSISTANT_PROOF_UNAVAILABLE");
    guard();const unsigned={version:2,algorithm:"Ed25519",keyId:KEY,workerId:WORKER,conversationId:context.conversationId,eventId:context.eventId,challenge:context.challenge,
      assistantMessageId:proof.assistantMessageId,assistantResponseHash:proof.assistantResponseHash,observedAt:new Date().toISOString(),bindingFingerprint:context.wakeBinding.bindingFingerprint,
      browserProfile:context.browserProfile,claimAttemptDigest:attempt,configRevision:rev,nativeProcessEvidenceDigest:sha(JSON.stringify(["vps-native-process/v1",attempt,session.processIdentity,ROOT_PROFILE,target.id,proof.userMessageId,proof.assistantMessageId,proof.assistantResponseHash]))};
    const signature=signPayload(runtime.vps.privateKeyPath,attestationPayload(unsigned));guard();
    const details={mode:"chatgpt-browser-wake-dev",runtime:"openclaw-vps",workerId:WORKER,verified:true,modelInvoked:true,challenge:context.challenge,wakeBinding:context.wakeBinding,bindingFingerprint:context.wakeBinding.bindingFingerprint,chatgptSubmitted:true,browserConfirmed:true,browserPairingVerified:true,verifiedAssistantReply:true,exitCode:0,conversationId:context.conversationId,eventId:context.eventId,
      browserProfile:context.browserProfile,evidenceFingerprint:sha(JSON.stringify([attempt,session.processIdentity,target.id,proof.assistantMessageId,proof.assistantResponseHash])),verifiedAt:unsigned.observedAt,
      assistantResponseText:proof.assistantResponseText,attestation:{...unsigned,signature}};
    return {ok:true,message:proof.assistantResponseText,details};
  }catch{
    if(reserved)throw new Error("VPS_NATIVE_ATTEMPT_RECONCILIATION_REQUIRED");
    return {ok:false,message:"VPS native preflight denied",details:{reason:"VPS_NATIVE_PREFLIGHT_DENIED"}};
  }finally{session?.cdp.close();session?.controller.abort();}
}

// Registration is a separate, explicitly authorized one-shot operation.
// The OAuth channel must first be read back through the official authenticated
// ChatGPT MCP client; a local config value alone never establishes OAuth.
const REG_FIELDS=["accountAlias","ownerChannel","targetConversationId","workerId","browserProfile","bindingFingerprint"];
export function sessionRegistrationPayload(challenge,observedAt){
 return ["dev-chatgpt-session-registration/v1",...["challengeId","nonce",...REG_FIELDS].map(k=>k+"="+challenge[k]),"observedAt="+observedAt].join("\n");
}
export function requireRegistrationBinding(binding,oauthOwnerChannel){
 need(binding?.version===1&&binding.enabled===true&&binding.workerId===WORKER&&
 /^GPT[0-9]{2,4}$/.test(binding.accountAlias)&&binding.accountAlias!=="GPT01"&&
 /^ai-engine-oauth:[a-f0-9]{64}$/.test(binding.ownerChannel)&&binding.ownerChannel===oauthOwnerChannel&&
 UUID.test(binding.targetConversationId)&&/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(binding.browserProfile)&&
 HEX.test(binding.bindingFingerprint)&&binding.bindingFingerprint===sha(["dev-chatgpt-account-binding/v2",binding.accountAlias,binding.ownerChannel,binding.targetConversationId].join("|")),"VPS_REGISTRATION_BINDING_INVALID");
}
export function verifyRegistrationChallenge(challenge,binding,now=Date.now()){
 need(challenge&&REG_FIELDS.every(k=>challenge[k]===binding[k])&&/^[a-f0-9]{32}$/.test(challenge.challengeId)&&
 /^[A-Za-z0-9_-]{43}$/.test(challenge.nonce)&&Number.isFinite(Date.parse(challenge.expiresAt))&&
 Date.parse(challenge.expiresAt)>now&&Date.parse(challenge.expiresAt)<=now+120000,"VPS_REGISTRATION_CHALLENGE_INVALID");
}
function reserveRegistration(dir,binding,session){
 const st=fs.lstatSync(dir);need(st.isDirectory()&&!st.isSymbolicLink()&&(st.mode&0o077)===0&&st.uid===process.getuid(),"VPS_RECEIPT_DIRECTORY_UNSAFE");
 const file=path.join(dir,binding.bindingFingerprint+".registration.json");
 const fd=fs.openSync(file,fs.constants.O_WRONLY|fs.constants.O_CREAT|fs.constants.O_EXCL|fs.constants.O_NOFOLLOW,0o600);
 try{fs.writeFileSync(fd,JSON.stringify({state:"REGISTRATION_RESERVED_OUTCOME_UNKNOWN",bindingFingerprint:binding.bindingFingerprint,
   nativeProcessEvidenceDigest:sha(JSON.stringify([session.processIdentity,session.target.id,ROOT_PROFILE])),reservedAt:new Date().toISOString()}));fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
 const dfd=fs.openSync(dir,fs.constants.O_DIRECTORY|fs.constants.O_RDONLY);try{fs.fsyncSync(dfd);}finally{fs.closeSync(dfd);}
}
export async function registerVpsNativeSession(runtime,binding,post){
 need(runtime.settings.AI_CORE_VPS_NATIVE_REGISTRATION_ENABLED==="true","VPS_REGISTRATION_NOT_AUTHORIZED");
 requireRegistrationBinding(binding,runtime.settings.AI_CORE_VPS_OAUTH_OWNER_CHANNEL);
 const session=await probeVpsNative(runtime,{conversationId:binding.targetConversationId,wakeBinding:binding},null);
 try{
   reserveRegistration(runtime.vps.receiptDir,binding,session);
   session.guard();
   const tuple=Object.fromEntries(REG_FIELDS.filter(k=>k!=="bindingFingerprint").map(k=>[k,binding[k]]));
   const staged=await post("/ai/core-chat/dev/accounts/stage",tuple);
   need(staged&&["STAGED","ALREADY_STAGED"].includes(staged.status)&&staged.enabled===false&&
     ["accountAlias","workerId","browserProfile","bindingFingerprint"].every(k=>staged[k]===binding[k]),"VPS_REGISTRATION_STAGE_INVALID");
   session.guard();
   const challenge=await post("/ai/core-chat/dev/accounts/session/challenge",{bindingFingerprint:binding.bindingFingerprint});
   verifyRegistrationChallenge(challenge,binding);
   const fresh=selectExactTarget(await inventory(runtime.vps.port,session.controller.signal),session.url,runtime.vps.port);
   need(fresh.id===session.target.id,"VPS_REGISTRATION_TARGET_CHANGED");
   const view=await viewOf(session.cdp,session.url);need(!view.stop&&!view.blocked&&view.editors[0].draft==="","VPS_REGISTRATION_COMPOSER_NOT_IDLE");
   session.guard();
   const observedAt=new Date().toISOString();
   const signature=signPayload(runtime.vps.privateKeyPath,sessionRegistrationPayload(challenge,observedAt));
   session.guard();
   const receipt=await post("/ai/core-chat/dev/accounts/session/activate",{challengeId:challenge.challengeId,nonce:challenge.nonce,observedAt,signature,keyId:KEY});
   need(receipt?.status==="SESSION_ACTIVE"&&["accountAlias","workerId","browserProfile","bindingFingerprint"].every(k=>receipt[k]===binding[k])&&
    HEX.test(receipt.receiptFingerprint)&&receipt.receiptFingerprint===sha(binding.bindingFingerprint+"|"+signature),"VPS_REGISTRATION_RECEIPT_INVALID");
   return {status:receipt.status,bindingFingerprint:binding.bindingFingerprint,receiptFingerprint:receipt.receiptFingerprint,workerId:WORKER};
 }finally{session.cdp.close();session.controller.abort();}
}
