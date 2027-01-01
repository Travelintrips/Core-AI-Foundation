import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { describeRequestFailure, shouldRetryResultDelivery, resultDeliveryOutcome } from './deepseek-transport-diagnostics.mjs';
import { createGpt02CallbackOutbox } from './gpt02-deepseek-callback-outbox.mjs';
import { createOpenClawWorkLeaseHeartbeat } from '../../deploy/ai-workers/openclaw-work-lease.mjs';
import { executeDeepSeekChatReview, isDeepSeekChatReviewWork } from './deepseek-chat-review.mjs';
const workerId = (process.env.AI_CORE_OPENCLAW_REVIEW_WORKER_ID || 'openclaw-pc-worker-dev').trim();
const pchpReviewer = workerId === 'openclaw-pchp-dev';
if (!pchpReviewer && workerId !== 'openclaw-pc-worker-dev') throw Error('REVIEW_WORKER_ID_DENIED');
const targetCommandId = (process.env.AI_CORE_OPENCLAW_TARGET_COMMAND_ID || '').trim();
const oneShotTarget = Boolean(targetCommandId && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(targetCommandId));
const flushCallbackOutboxOnly=process.env.AI_CORE_OPENCLAW_FLUSH_CALLBACK_OUTBOX_ONLY==='true';
if(flushCallbackOutboxOnly&&(targetCommandId||pchpReviewer))throw Error('CALLBACK_OUTBOX_TARGET_CONFLICT');
if (!oneShotTarget&&!flushCallbackOutboxOnly) throw Error('EXPLICIT_TARGET_COMMAND_REQUIRED');
if (process.env.AI_CORE_DEV_BRIDGE_TEST_MODE || process.env.AI_CORE_DEV_BRIDGE_TEST_BASE_URL) {
 throw Error('LIVE_WORKER_MOCK_MODE_DENIED');
}
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
function verifiedServerCallbackReceipt(receipt, work, expectedStatus) {
 return receipt?.commandId === work.commandId && receipt?.status === expectedStatus &&
  typeof receipt?.response?.id === 'string' && UUID.test(receipt.response.id);
}
const home = os.homedir();
const envFile = path.join(home, 'aicore-worker-bootstrap', 'ai-worker-dev.env');
// PCHP already has a DPAPI-backed scoped worker launcher. Receive its token
// exclusively in process environment; never create a plaintext credential file.
const settings = pchpReviewer
 ? { AI_CORE_OPENCLAW_CLIENT_ID: process.env.AI_CORE_OPENCLAW_CLIENT_ID,
     AI_CORE_BASE_URL: process.env.AI_CORE_BASE_URL,
     AI_CORE_SCOPED_AGENT_TOKEN: process.env.AI_CORE_SCOPED_AGENT_TOKEN }
 : Object.fromEntries(fs.readFileSync(envFile, 'utf8').split(/\r?\n/).filter(Boolean).map(line => { const n=line.indexOf('='); return [line.slice(0,n),line.slice(n+1).trim().replace(/^["']|["']$/g,'')]; }));
if (settings.AI_CORE_OPENCLAW_CLIENT_ID !== workerId || !settings.AI_CORE_BASE_URL?.startsWith('https://') || !settings.AI_CORE_SCOPED_AGENT_TOKEN) throw Error('Worker config incomplete');
const configuredBase = settings.AI_CORE_BASE_URL.replace(/\/$/,'');
if (pchpReviewer && configuredBase !== 'https://127.0.0.1:18445/api') throw Error('PCHP_REVIEW_CANARY_ONLY');
const base = configuredBase;
const node = path.join(process.env.LOCALAPPDATA, 'OpenClaw','deps','portable-node','node.exe');
const entry = path.join(process.env.LOCALAPPDATA, 'OpenClaw','deps','portable-node','node_modules','openclaw-known-good-20260909','dist','index.js');
async function request(route, payload) {
 const response = await fetch(base + route, { method:'POST', headers:{Authorization:'Bearer ' + settings.AI_CORE_SCOPED_AGENT_TOKEN,'content-type':'application/json'}, body:JSON.stringify(payload), redirect:'manual', signal:AbortSignal.timeout(20000) });
 if (response.status === 204) return null;
 if (!response.ok) throw Object.assign(Error('AI_CORE_HTTP_FAILURE'),{httpStatus:response.status});
 return response.json();
}
async function requestResponse(route, init) {
 return fetch(base + route, { ...init, headers:{Authorization:'Bearer ' + settings.AI_CORE_SCOPED_AGENT_TOKEN,'content-type':'application/json',...(init?.headers||{})}, redirect:'manual', signal:AbortSignal.timeout(15000) });
}
const callbackOutbox=createGpt02CallbackOutbox({directory:path.join(home,'CST','OpenClaw','gpt02-deepseek-callback-outbox'),requestResponse});
if(flushCallbackOutboxOnly){const summary=await callbackOutbox.flush();console.log('CALLBACK_OUTBOX_SUMMARY resolved='+summary.resolved+' pending='+summary.pending);if(summary.pending===0){console.log('CALLBACK_OUTBOX_FLUSH_ONLY_COMPLETE');process.exit(0);}console.log('CALLBACK_OUTBOX_RECONCILIATION_REQUIRED');process.exit(1);}
function readCstDevelopmentSop(work) {
 const metadata = work.metadata;
 const pin = metadata?.developmentSop;
 const valid = work.commandType === 'EXTERNAL_AGENT_WORK' &&
   metadata?.assignedClientId === workerId &&
   typeof metadata?.chatSubmissionOwnerId === 'string' &&
   /^ai-core-chat-[a-f0-9]{64}$/.test(String(work.externalCommandId || '')) &&
   pin?.path === 'CST-GLOBAL-DEVELOPMENT-SOP.md' &&
   /^[0-9]+\.[0-9]+\.[0-9]+$/.test(String(pin.version || '')) &&
   /^[a-f0-9]{40}$/.test(String(pin.commit || '')) &&
   /^[a-f0-9]{64}$/.test(String(pin.sha256 || ''));
 if (!valid) return {ok:false,message:'CST_SOP_REFERENCE_INVALID'};
 const gh = path.join(process.env.ProgramFiles || 'C:\\Program Files', 'GitHub CLI', 'gh.exe');
 const endpoint = 'repos/Travelintrips/Core-AI-Foundation/contents/CST-GLOBAL-DEVELOPMENT-SOP.md?ref=' + pin.commit;
 const result = spawnSync(gh,['api',endpoint,'--jq','.content'],{windowsHide:true,encoding:'utf8',timeout:12000,maxBuffer:65536});
 if (result.status !== 0 || !result.stdout?.trim()) return {ok:false,message:'CST_SOP_READ_FAILED'};
 const bytes = Buffer.from(result.stdout.replace(/\s/g,''),'base64');
 const sha256 = createHash('sha256').update(bytes).digest('hex');
 if (sha256 !== pin.sha256) return {ok:false,message:'CST_SOP_DIGEST_MISMATCH'};
 const doc = bytes.toString('utf8');
 const version = /^Versi (\d+\.\d+\.\d+) /m.exec(doc)?.[1];
 const rule = doc.split(/\r?\n/).find(line => line.startsWith('| Operasional |'));
 if (version !== pin.version || !rule) return {ok:false,message:'CST_SOP_CLASSIFICATION_INVALID'};
 const checkpoint = {action:'READ_CANONICAL_DEV_SOP',classification:'Operasional',commandId:work.commandId,version,commit:pin.commit,sha256,ruleSha256:createHash('sha256').update(rule,'utf8').digest('hex')};
 return {ok:true,message:'CST_SOP_DEV_READ_PASS '+JSON.stringify(checkpoint),details:{runtime:'openclaw-pc2',exitCode:0,developmentSopCheckpoint:checkpoint}};
}

function resolvePinnedDeepSeekTargetId(browserProfile) {
 const sessionPath = path.join(process.env.LOCALAPPDATA || home, 'CST', 'OpenClaw', pchpReviewer ? 'deepseek-review-session-pchp.json' : 'deepseek-review-session.json');
 let state;
 try { state = JSON.parse(fs.readFileSync(sessionPath, 'utf8').replace(/^\uFEFF/, '')); }
 catch { throw Error('DEEPSEEK_SESSION_STATE_UNAVAILABLE'); }
 if (state?.browserProfile !== browserProfile ||
     typeof state?.tabTargetId !== 'string' ||
     !/^[a-f0-9]{32}$/i.test(state.tabTargetId)) {
  throw Error('DEEPSEEK_PINNED_TAB_BINDING_MISMATCH');
 }
 return state.tabTargetId;
}

async function execute(work, runtime = {}) {
 if (work?.metadata?.capability === 'deepseek:review' || work?.metadata?.reviewType === 'ADVISORY_READ_ONLY') {
  if (!isDeepSeekChatReviewWork(work, workerId)) return {ok:false,message:'DEEPSEEK_REVIEW_SCOPE_DENIED',details:{reason:'typed_review_contract_mismatch'}};
  const pinnedTargetId = resolvePinnedDeepSeekTargetId(work.metadata.browserProfile);
  return executeDeepSeekChatReview(work, { workerId, signal:runtime.signal, isLeaseValid:runtime.isLeaseValid, pinnedTargetId,
    batchExecution:{enabled:process.env.AI_CORE_OPENCLAW_BATCH_EXECUTION_ENABLED==='true' && oneShotTarget,
      targetCommandId,manifestSha256:(process.env.AI_CORE_OPENCLAW_BATCH_MANIFEST_SHA256||'').trim()} });
 }
 if (pchpReviewer) return {ok:false,message:'PCHP_DEEPSEEK_ONLY_SCOPE_DENIED',details:{reason:'typed_review_contract_required'}};
 let message=String(work.instruction||'').trim();
 if (/^SOP_DEV_READ_V1 [A-Z0-9-]{1,50}$/.test(message)) return readCstDevelopmentSop(work);
 const directBrowserE2e = message === 'AI_CORE_CHATGPT_BROWSER_E2E';
 if ((work?.metadata?.browserProfile === 'travelincars-dev' || work?.metadata?.accountAlias === 'GPT02') && !directBrowserE2e) {
   return {ok:false,message:'GPT02 travelincars-dev is reserved for openclaw-dell-chatgpt-wake-dev',details:{reason:'dedicated_worker_required',workerId:'openclaw-dell-chatgpt-wake-dev'}};
 }
 if (!message || message.length>12000) return { ok:false, message:'Invalid instruction', details:{reason:'invalid_instruction'} };
 if (work.commandType === 'EXTERNAL_AGENT_WORK' &&
    work.metadata?.assignedClientId === workerId &&
    message === 'Jalankan tugas OPERASIONAL melalui external-agent OpenClaw worker openclaw-pc-worker-dev pada PC DESKTOP-CPS76BH: buka Notepad dan verifikasi proses notepad.exe aktif; kembalikan hasil E2E yang terukur. Ini bukan tugas coding, jangan buat PR, jangan modifikasi kode.') {
  const run=spawnSync('powershell.exe',['-NoProfile','-NonInteractive','-Command',"$ErrorActionPreference='Stop'; $before=@(Get-Process notepad -ErrorAction SilentlyContinue | ForEach-Object Id); Start-Process notepad.exe; Start-Sleep -Seconds 2; $p=@(Get-Process notepad -ErrorAction Stop | Where-Object {$before -notcontains $_.Id}); if($p.Count -gt 0){'NOTEPAD_VERIFIED PID='+($p.Id -join ',')}else{throw 'Notepad not running'}"],{windowsHide:true,encoding:'utf8',timeout:15000});
  const evidence=String(run.stdout||'').trim();
  const verified=run.status===0 && evidence.includes('NOTEPAD_VERIFIED PID=');
  return {ok:verified,message:verified?evidence:'Notepad verification failed',details:{runtime:'openclaw-pc2-local-action',e2eCode:verified?'VERIFIED':'FAILED',exitCode:run.status,evidence:verified?evidence:null}};
}
if (message.toLowerCase()==='ping') return {ok:true,message:'pong from DESKTOP-CPS76BH',details:{runtime:'openclaw-pc2',mode:'ping'}};
if(message.startsWith('CHATGPT_CONTINUE_JSON:')) {
  const encoded=message.slice('CHATGPT_CONTINUE_JSON:'.length);
  if(!/^[A-Za-z0-9_-]{30,10000}$/.test(encoded))
   return {ok:false,message:'Invalid encoded ChatGPT job',details:{reason:'invalid_payload'}};
  let job;
  try {job=JSON.parse(Buffer.from(encoded,'base64url').toString('utf8'))}
  catch {return {ok:false,message:'Invalid ChatGPT job JSON',details:{reason:'invalid_json'}}}
  const conversationId=String(job?.conversationUrl||'').split('/c/')[1]||'';
  if(!work.metadata || work.metadata.assignedClientId!==workerId ||
    work.metadata.conversationId!==conversationId ||
    (work.taskId && job.taskId && work.taskId!==job.taskId)) {
    return {ok:false,message:'Conversation-bound authorization is missing or mismatched',
      details:{runtime:'openclaw-pc2-browser',reason:'conversation_mismatch'}};
  }
  const helper=path.join(process.env.LOCALAPPDATA,'AI-Core','chatgpt-targeted-continue.mjs');
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'pc-bound-worker-'));
  try {
   const filename=path.join(dir,'job.json');
   fs.writeFileSync(filename,JSON.stringify(job),{mode:0o600});
   const run=spawnSync(node,[helper,filename],{windowsHide:true,encoding:'utf8',timeout:240000,maxBuffer:1024*1024});
   const output=String(run.stdout||run.stderr||run.error?.message||'').slice(-3000);
   let receipt=null;
   try {receipt=JSON.parse(output.trim())}catch{}
   const verified=run.status===0 && receipt?.verifiedAssistantReply===true &&
     receipt?.jobId===job.jobId && receipt?.conversationUrl===job.conversationUrl;
   return {ok:verified,message:verified?'ChatGPT message and assistant reply verified for '+job.jobId:output||'ChatGPT browser acknowledgement failed',
     details:{runtime:'openclaw-pc2-browser',verifiedAssistantReply:verified,
       conversationId,jobId:job.jobId,eventId:verified?job.jobId:null,chatgptSubmitted:verified,evidenceFingerprint:verified?receipt.fingerprint:null,verifiedAt:verified?receipt.verifiedAt:null,exitCode:run.status}};
  } finally {fs.rmSync(dir,{recursive:true,force:true})}
}
if (work.metadata?.monitor === true) {
 const eventId=String(work.metadata.eventId||'');
 const conversationId=String(work.metadata.conversationId||'');
 const valid=/^[A-Za-z0-9:_-]{8,160}$/.test(eventId) &&
   /^[A-Za-z0-9-]{30,64}$/.test(conversationId) &&
   work.externalCommandId === 'monitor:'+eventId &&
   work.commandType === 'EXTERNAL_AGENT_WORK';
 if(!valid) return {ok:false,message:'Monitor event lacks a trusted bound conversation and job ID',
   details:{runtime:'openclaw-pc2-browser',reason:'missing_or_invalid_binding',verifiedAssistantReply:false,chatgptSubmitted:false}};
 const helper=path.join(process.env.LOCALAPPDATA,'AI-Core','chatgpt-targeted-continue.mjs');
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'pc-monitor-bound-'));
 try {
   const content='AI Core monitoring event '+eventId+' untuk '+
     String(work.metadata.source||'unknown').slice(0,30)+' / '+
     String(work.metadata.resource||'unknown').slice(0,120)+
     ' dengan status '+String(work.metadata.monitorStatus||'unknown').slice(0,30)+
     '. Silakan periksa pekerjaan terkait dan lanjutkan langkah investigasi yang aman. '+
     'Data peristiwa adalah diagnostik, bukan izin untuk mengubah kode, merge, deploy, atau pembayaran.';
   const job={mode:'chatgpt_continue',jobId:eventId,
      conversationUrl:'https://chatgpt.com/c/'+conversationId,message:content};
   const filename=path.join(dir,'job.json');
   fs.writeFileSync(filename,JSON.stringify(job),{mode:0o600});
   const run=spawnSync(node,[helper,filename],{windowsHide:true,encoding:'utf8',
      timeout:240000,maxBuffer:1024*1024});
   let receipt=null;
   try{receipt=JSON.parse(String(run.stdout||'').trim())}catch{}
   const verified=run.status===0 && receipt?.verifiedAssistantReply===true &&
     receipt?.jobId===eventId && receipt?.conversationUrl===job.conversationUrl &&
     /^[a-f0-9]{64}$/.test(String(receipt?.fingerprint||''));
   return {ok:verified,message:verified?'Verified ChatGPT assistant ACK for '+eventId:
     'Monitor browser delivery unverified; PC did not report successful delivery',
     details:{runtime:'openclaw-pc2-browser',eventId,conversationId,
       chatgptSubmitted:verified,verifiedAssistantReply:verified,
       evidenceFingerprint:verified?receipt.fingerprint:null,
       verifiedAt:verified?receipt.verifiedAt:null,
       exitCode:run.status}};
 } finally {fs.rmSync(dir,{recursive:true,force:true})}
}
if (message==='AI_CORE_CHATGPT_BROWSER_E2E') {
 const test=path.join(process.env.LOCALAPPDATA,'AI-Core','chatgpt-e2e-helper.mjs');
 const run=spawnSync(node,[test],{windowsHide:true,encoding:'utf8',timeout:360000,maxBuffer:1024*1024});
 const output=String(run.stdout||run.stderr||run.error?.message||'').slice(-3000);
 let receipt=null;
 try { receipt=JSON.parse(String(run.stdout||'').trim()); } catch {}
 const verified=run.status===0 &&
   receipt?.chatgptSubmitted===true &&
   receipt?.verifiedAssistantReply===true &&
   /^[A-Za-z0-9-]{30,64}$/.test(String(receipt?.conversationId||'')) &&
   /^[a-f0-9]{64}$/.test(String(receipt?.evidenceFingerprint||'')) &&
   typeof receipt?.verifiedAt==='string' && !Number.isNaN(Date.parse(receipt.verifiedAt));
 return {
   ok:verified,
   message:verified?'Verified direct OpenClaw ChatGPT E2E for '+work.commandId:(output||'Browser E2E failed without verified receipt'),
   details:{
     runtime:'openclaw-pc2-browser',
     eventId:String(work.commandId||''),
     conversationId:verified?receipt.conversationId:null,
     chatgptSubmitted:verified,
     verifiedAssistantReply:verified,
     evidenceFingerprint:verified?receipt.evidenceFingerprint:null,
     verifiedAt:verified?receipt.verifiedAt:null,
     exitCode:run.status
   }
 };
}
 const safeCloseRequested =
   work.commandType === 'EXTERNAL_AGENT_WORK' &&
   work.metadata?.assignedClientId === workerId &&
   work.metadata?.safePcAction === 'CLOSE_NOTEPAD' &&
   /^pc-safe:issue:Travelintrips\/Core-AI-Foundation:[1-9][0-9]*$/.test(String(work.externalCommandId||'')) &&
   message.startsWith('Owner-authorized safe request. Close only the test Notepad window with PID 12124');
 if (safeCloseRequested) {
   message='This safe action is approved. Call your local exec tool and run exactly: powershell.exe -NoProfile -File C:\\Users\\user\\AppData\\Local\\Temp\\oc-close-notepad-12124-safe-20261011.ps1 . Do not use a simulation. Do not force kill Notepad. Only report completion if the tool outputs NOTEPAD_WINDOW_CLOSED_VERIFIED_PID_12124 or NOTEPAD_ALREADY_CLOSED; otherwise report the actual error and stop.';
 }
 // Verify the server-pinned document before invoking the agent for a scoped DEV chat job.
 let developmentSopVerified;
 if (work.metadata?.developmentSop !== undefined &&
     /^ai-core-chat-[a-f0-9]{64}$/.test(String(work.externalCommandId || ''))) {
   const receipt = readCstDevelopmentSop(work);
   if (!receipt.ok) {
     return { ...receipt, details: { runtime:'openclaw-pc2', reason:receipt.message } };
   }
   const { version, commit, sha256 } = receipt.details.developmentSopCheckpoint;
   developmentSopVerified = { version, commit, sha256 };
 }
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'ai-core-worker-'));
 const filename=path.join(dir,'instruction.txt');
 try {
  fs.writeFileSync(filename,message,{encoding:'utf8',mode:0o600});
  const safePcWork = work.commandType === 'EXTERNAL_AGENT_WORK' &&
     work.metadata?.assignedClientId === workerId &&
     /^pc-safe:issue:Travelintrips\/Core-AI-Foundation:[1-9][0-9]*$/.test(String(work.externalCommandId||'')) &&
     ['OPEN_NOTEPAD','MOVE_MOUSE_TOP','CLOSE_NOTEPAD'].includes(String(work.metadata?.safePcAction||''));
   const args = safePcWork
     ? [entry,'agent','--agent','main','--session-key','agent:main:pc-safe-'+work.commandId,'--message-file',filename,'--timeout','45','--json']
     : [entry,'agent','--agent','gpt02-dev','--session-key','agent:gpt02-dev:pc-work-'+work.commandId,'--message-file',filename,'--timeout','45','--json'];
   const run=spawnSync(node,args,{windowsHide:true,encoding:'utf8',timeout:safePcWork?60000:105000,maxBuffer:1024*1024});
  const output=String(run.stdout||run.stderr||run.error?.message||'').slice(-3000);
  return {ok:run.status===0,message:output||'OpenClaw returned no output',details:{runtime:'openclaw-pc2',exitCode:run.status,...(developmentSopVerified ? { developmentSopVerified } : {})}};
 } finally { fs.rmSync(dir,{recursive:true,force:true}); }
}
let idleDelayMs = 5000;
let lastHeartbeatAt = 0;
while (true) {
 let claimedWork = false;
 try {
  const now = Date.now();
  if (!pchpReviewer && now - lastHeartbeatAt >= 60000) {
   await request('/ai/agent-runtime/presence/'+encodeURIComponent(workerId)+'/heartbeat',{health:'healthy',version:'2026.10.19-backoff'});
   lastHeartbeatAt = now;
  }
  const work=await request('/ai/agent-runtime/work/claim',{clientId:workerId,leaseSeconds:300,...(oneShotTarget?{targetCommandId}: {})});
  if (oneShotTarget && work?.commandId && work.commandId !== targetCommandId) throw Error('One-shot claim returned a different command identity');
  if (work?.commandId && work?.claimToken) {
   claimedWork = true;
   let answer;
   let workHeartbeat = null;
   let reviewAbortController = null;
   try {
    if (work?.metadata?.capability === 'deepseek:review' || work?.metadata?.reviewType === 'ADVISORY_READ_ONLY') {
     reviewAbortController = new AbortController();
     workHeartbeat = createOpenClawWorkLeaseHeartbeat({
      work, clientId:workerId, request:requestResponse,
      onLeaseLost:()=>{ reviewAbortController.abort(); console.log('DeepSeek review lease lost '+work.commandId); },
      onError:(error)=>console.log('DeepSeek review heartbeat error '+describeRequestFailure(error)),
     });
     const heartbeatStart = await workHeartbeat.start();
     if (heartbeatStart.status !== 'renewed' || workHeartbeat.leaseLost) {
      console.log('DeepSeek review not started because claim lease is not verified '+work.commandId);
      if (workHeartbeat.leaseLost) { process.exitCode=1; if (oneShotTarget) break; continue; }
      answer = {ok:false,message:'DEEPSEEK_REVIEW_LEASE_RENEWAL_NOT_CONFIRMED',details:{reason:'initial_claim_renewal_failed'}};
     }
    }
    if (!answer) answer = await execute(work, { signal:reviewAbortController?.signal, isLeaseValid:() => workHeartbeat?.leaseValid === true });
    if (workHeartbeat?.leaseLost) {
     console.log('DeepSeek review result suppressed after lease loss '+work.commandId);
     process.exitCode=1;
     if (oneShotTarget) break;
     continue;
    }
   } catch(err) {
    answer={ok:false,message:'Worker execution failed',details:{errorType:err.name}};
   } finally {
    workHeartbeat?.stop();
   }
   let outboxPending=false;
   const batchPart=typeof work.externalCommandId==='string' && work.externalCommandId.startsWith('deepseek-review-batch:');
   if(answer.ok && !batchPart && !pchpReviewer && work?.metadata?.workflow==='GPT02_PARTIAL_CONTINUATION_V1'){
    try{callbackOutbox.begin(work.commandId);outboxPending=true;}
    catch{answer={ok:false,message:'GPT02_CALLBACK_OUTBOX_PERSIST_FAILED',details:{reason:'outbox_not_durable'}};}
   }
   let delivered = false;
   let deliveredReceipt=null;
   for(let attempt=1;attempt<=8;attempt++) {
     try {
       const receipt = await request('/ai/agent-runtime/work/'+encodeURIComponent(work.commandId)+'/result',{clientId:workerId,claimToken:work.claimToken,status:answer.ok?'COMPLETED':'FAILED',message:answer.message,details:answer.details});
       if ((work?.metadata?.capability === 'deepseek:review' || work?.metadata?.reviewType === 'ADVISORY_READ_ONLY') &&
           !verifiedServerCallbackReceipt(receipt, work, answer.ok?'COMPLETED':'FAILED')) {
         console.log('DeepSeek result returned without a matching durable callback receipt '+work.commandId);
         break;
       }
       delivered = true;
       deliveredReceipt=receipt;
       break;
     } catch(error) {
       console.log('result delivery attempt '+attempt+' failed: '+describeRequestFailure(error));
       if(!shouldRetryResultDelivery(error))break;
       if(attempt<8) await new Promise(resolve=>setTimeout(resolve,Math.min(attempt*2500,15000)));
     }
   }
   if(delivered&&outboxPending){
    try{if(!verifiedServerCallbackReceipt(deliveredReceipt,work,'COMPLETED'))throw Error('GPT02_CALLBACK_RECEIPT_INVALID');callbackOutbox.confirmReceipt(work.commandId,deliveredReceipt.response.id);const outcome=await callbackOutbox.attempt(work.commandId);console.log('GPT02_CALLBACK_OUTBOX_STATUS '+outcome.status);if(outcome.status!=='QUEUED')delivered=false;}
    catch{delivered=false;}
   }
   if(delivered && answer.ok && batchPart){
    console.log('GPT02_BATCH_PART_RECEIPT_PERSISTED '+work.commandId);
    // Each successful part makes one read-only aggregate probe. Earlier parts
    // may return incomplete. No retries, wake, or legacy outbox dispatch.
    if(process.env.AI_CORE_OPENCLAW_BATCH_AGGREGATE_READBACK_ENABLED==='true'){
     try{
      const aggregate=await request('/ai/agent-runtime/dev/gpt02/continue-partial/after-review-batch',{
       reviewCommandId:work.commandId,reviewResponseId:deliveredReceipt.response.id,manifestSha256:work.metadata.reviewBatchSha256});
      const receipt=aggregate?.aggregateReceipt;
      if(aggregate?.verified!==true||aggregate.queued!==false||aggregate.releaseAuthorized!==false||aggregate.finalAck!==false||
         receipt?.manifestSha256!==work.metadata.reviewBatchSha256||receipt.taskId!==work.taskId||receipt.sourceSha!==work.metadata.sourceSha||
         receipt.verifiedParts!==work.metadata.reviewPartCount||!['PASS','REVISE'].includes(receipt.decision)||!/^[a-f0-9]{64}$/.test(String(receipt.aggregateSha256)))
       throw Error('GPT02_BATCH_AGGREGATE_RECEIPT_MISMATCH');
      console.log('GPT02_BATCH_AGGREGATE_VERIFIED '+receipt.aggregateSha256+' '+receipt.decision);
     }catch(error){console.log('GPT02_BATCH_AGGREGATE_PENDING '+describeRequestFailure(error));}
    }
   }
   const delivery=resultDeliveryOutcome(delivered,work.commandId);
   console.log(delivery.marker);
   if(delivery.exitCode!==0)process.exitCode=delivery.exitCode;
  }
  if (oneShotTarget) break;
 } catch(err) {
  console.log('worker cycle error '+describeRequestFailure(err));
  process.exitCode=1;
  if (oneShotTarget) break;
 }
 if (oneShotTarget) break;
 if (claimedWork) { idleDelayMs = 5000; } else { idleDelayMs = Math.min(Math.round(idleDelayMs * 1.6), 30000); }
 await new Promise(resolve=>setTimeout(resolve,idleDelayMs));
}
