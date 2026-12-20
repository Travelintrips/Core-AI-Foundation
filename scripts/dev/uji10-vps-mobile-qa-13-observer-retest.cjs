const fs=require('node:fs'),cp=require('node:child_process'),crypto=require('node:crypto'),path=require('node:path'),assert=require('node:assert/strict');
const root='/tmp/oc-uji10-vps',cf=root+'/openclaw.json',oc='/usr/local/bin/openclaw',base='https://dev.cstlogistic.co.id',parent='uji10-coordinator-dev',reviewer='uji10-reviewer-dev',pa='ai-core-qa-coordinator',ra='ai-core-qa-reviewer',ck='UJI10_QA_COORDINATOR_API_KEY',rk='UJI10_QA_REVIEWER_API_KEY',model=a=>a+'/ai-core-agent',port=18989;
const allowed=['sessions_spawn','sessions_yield','session_status'],denied=['exec','process','read','ls','write','edit','apply_patch','message','browser','gateway','openclaw','github_publish','sessions_send','sessions_create','sessions_history','sessions_list','sessions_search','tool_search','tool_describe','dispatch_action','skills_read','uji10local__*','ai-core-dev__*'];
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
function setup(co,rv){fs.mkdirSync(root,{mode:0o700});for(const a of [parent,reviewer])fs.mkdirSync(root+'/'+a,{mode:0o700});const token=crypto.randomBytes(32).toString('hex');const provider=k=>({baseUrl:base+'/api/ai/agent-runtime/v1',api:'openai-completions',apiKey:{source:'env',provider:'default',id:k},models:[{id:'ai-core-agent',name:'AI Core Cloud OpenAI Primary',reasoning:false,input:['text'],cost:{input:0,output:0,cacheRead:0,cacheWrite:0},contextWindow:128000,maxTokens:8192,api:'openai-completions'}]});
const c={gateway:{port,bind:'loopback',mode:'local',auth:{mode:'token',token}},agents:{ownership:'explicit',defaults:{model:{primary:model(pa),fallbacks:[]},subagents:{maxConcurrent:1,maxChildrenPerAgent:1,maxSpawnDepth:1,runTimeoutSeconds:45,announceTimeoutMs:60000,requireAgentId:true}},entries:{[parent]:{name:'UJI10 coordinator DEV synthetic only',workspace:root+'/'+parent,model:{primary:model(pa),fallbacks:[]},subagents:{allowAgents:[reviewer],requireAgentId:true},skills:[],tools:{allow:allowed,deny:denied}},[reviewer]:{name:'UJI10 reviewer DEV synthetic only',workspace:root+'/'+reviewer,model:{primary:model(ra),fallbacks:[]},subagents:{allowAgents:[],requireAgentId:true},skills:[],tools:{allow:['session_status'],deny:[...denied,'sessions_spawn','sessions_yield','subagents']}}}},tools:{allow:allowed,deny:denied,agentToAgent:{enabled:false},elevated:{enabled:false}},models:{mode:'replace',providers:{[pa]:provider(ck),[ra]:provider(rk)}},plugins:{enabled:false}};
fs.writeFileSync(cf,JSON.stringify(c,null,2),{mode:0o600});
const env={PATH:process.env.PATH,HOME:root,OPENCLAW_STATE_DIR:root+'/state',OPENCLAW_CONFIG_PATH:cf,OPENCLAW_GATEWAY_TOKEN:token,[ck]:co,[rk]:rv};return env;}
function cli(args,env,timeout=25000){return cp.execFileSync(oc,args,{env,cwd:root,encoding:'utf8',timeout,stdio:['ignore','pipe','pipe']});}
function rpc(env,m,p,timeout=25000){return JSON.parse(cli(['gateway','call',m,'--params',JSON.stringify(p),'--json','--timeout',String(timeout),'--expect-url','ws://127.0.0.1:'+port],env,timeout+12000));}
function toolList(o){let a=[];function walk(v){if(Array.isArray(v))v.forEach(walk);else if(v&&typeof v==='object'){if(v.id&&v.status==='available')a.push(v.id);Object.values(v).forEach(walk)}}walk(o.toolAccess??o);return [...new Set(a)];}
async function admission(env,out){const val=JSON.parse(cli(['config','validate','--json'],env));assert.equal(val.valid,true,'CONFIG_INVALID');out.config='PASS';const fd=fs.openSync(root+'/gateway.log','w',0o600);const child=cp.spawn(oc,['gateway','run','--port',String(port),'--bind','loopback'],{env,cwd:root,stdio:['ignore',fd,fd]});fs.closeSync(fd);try{let g=null;for(let i=0;i<12;i++){await sleep(2200);if(child.exitCode!==null)throw Error('GATEWAY_EXITED');try{g=rpc(env,'config.get',{},12000);if(g.valid&&path.resolve(g.path)===cf)break;}catch{}}assert(g?.valid&&path.resolve(g.path)===cf,'ISOLATED_GATEWAY_NOT_READY');const roster=(rpc(env,'agents.list',{}).agents??[]).map(v=>v.id).sort();assert.deepEqual(roster,[parent,reviewer].sort(),'ROSTER_MISMATCH');out.roster=roster;
const key='agent:'+parent+':uji10-13-vps-observer-retest-one',qkey='agent:'+reviewer+':uji10-vps-preflight';const s=rpc(env,'sessions.create',{key,agentId:parent,label:'UJI10 synthetic only',model:model(pa)});const q=rpc(env,'sessions.create',{key:qkey,agentId:reviewer,label:'UJI10 synthetic only',model:model(ra)});assert.equal(s.key,key);assert.equal(q.key,qkey);const p=toolList(rpc(env,'tools.effective',{agentId:parent,sessionKey:key})),v=toolList(rpc(env,'tools.effective',{agentId:reviewer,sessionKey:qkey}));assert(p.includes('sessions_spawn')&&p.every(t=>allowed.includes(t)),'UNEXPECTED_PARENT_TOOLS');assert(v.every(t=>t==='session_status'),'UNEXPECTED_REVIEWER_TOOLS');out.parentTools=p;out.reviewerTools=v;out.admission='PASS';return {child,key,s};}catch(e){child.kill('SIGTERM');throw e;}}

/** DEV proof runner: tokens originate in this process's memory, not a browser.
 * The operator may copy only the SHA-256 commitments into the reviewed DEV
 * release configuration. No app, database, worker or deployment write here. */
const grant='uji10-483-13-observer-retest-20261220', api='/api/ai/agent-runtime', cleanupPath=api+'/credentials/uji10-qa/vps/revoke';
const evidenceDir='/evidence';
const publicHash=value=>crypto.createHash('sha256').update(value,'utf8').digest('hex');
let cancelled=false;process.on('SIGINT',()=>{cancelled=true;});process.on('SIGTERM',()=>{cancelled=true;});
async function request(route,{bearer=null,method='GET'}={}){
  const headers={Accept:'application/json'};
  if(bearer)headers.Authorization='Bearer '+bearer;
  if(method==='POST')headers['Content-Type']='application/json';
  return fetch(base+route,{headers,method,body:method==='POST'?'{}':undefined,redirect:'error',signal:AbortSignal.timeout(12000)});
}
function receipt(h){
  return (h.messages??[]).flatMap(m=>(Array.isArray(m.content)?m.content:[]).map(v=>({
    role:m.role,type:v.type,name:v.name??v.toolName??null,
    text:typeof v.text==='string'?v.text.slice(0,1200):null,
    input:(v.type==='toolCall'||v.type==='tool_use')?JSON.stringify(v.arguments??v.input??{}).slice(0,1200):null,
  }))).filter(x=>x.type==='toolCall'||x.type==='tool_use'||x.role==='toolResult'||x.role==='tool'||(x.role==='assistant'&&x.type==='text'));
}
function acceptedSpawns(h){
  const found=[];
  for(const m of h.messages??[]) {
    if(m.role!=='toolResult'&&m.role!=='tool')continue;
    for(const v of Array.isArray(m.content)?m.content:[]) {
      if(typeof v.text!=='string')continue;
      try {
        const wrapper=JSON.parse(v.text);
        if(wrapper.tool?.name!=='sessions_spawn')continue;
        const d=wrapper.result?.details??JSON.parse(wrapper.result?.content?.[0]?.text??'{}');
        if(d.status==='accepted'&&typeof d.childSessionKey==='string'&&typeof d.runId==='string')
          found.push({childSessionKey:d.childSessionKey,runId:d.runId,context:d.context??null,resolvedModel:d.resolvedModel??null,resolvedProvider:d.resolvedProvider??null,modelApplied:d.modelApplied===true});
      } catch { /* never infer acceptance from prose */ }
    }
  }
  return found;
}
// Diagnostics are deliberately allowlisted. Never persist Error.message, stack, stdout,
// stderr, command/args, environment, bearer material, provider body or raw gateway log.
const transientCodes=new Set(['ETIMEDOUT','ECONNRESET','ECONNREFUSED','EPIPE','EAI_AGAIN','EHOSTUNREACH','ENETUNREACH']);
const stableErrors=new Set(['GATEWAY_EXITED_AFTER_SEND','OBSERVATION_DEADLINE','OBSERVATION_CANCELLED','PARENT_SESSION_MISMATCH','CHILD_SESSION_MISMATCH','REVIEWER_MODEL_MISMATCH','RPC_RESPONSE_SCHEMA','READ_ONLY_METHOD_REQUIRED','OWNER_APPROVAL_NOT_OBSERVED','OPERATOR_CANCELLED','EXACT_APPROVED_SHA_AND_EVIDENCE_MOUNT_REQUIRED','GATEWAY_EXITED','ISOLATED_GATEWAY_NOT_READY','CONFIG_INVALID','ROSTER_MISMATCH','UNEXPECTED_PARENT_TOOLS','UNEXPECTED_REVIEWER_TOOLS','SEND_RECEIPT_MISSING']);
const quotaPattern=/insufficient_quota|rate_limit_exceeded|quota_exceeded|billing_hard_limit|RESOURCE_EXHAUSTED|HTTP 429/gi;
function safeFailure(e){
  const code=typeof e?.code==='string'?e.code:'';
  const message=typeof e?.message==='string'?e.message.slice(0,8192):'';
  const stderr=typeof e?.stderr==='string'?e.stderr.slice(-8192):Buffer.isBuffer(e?.stderr)?e.stderr.subarray(-8192).toString('utf8'):'';
  const diagnostic=message+'\n'+stderr; // inspected in memory, never persisted
  let category='RPC_FAILED',retryable=false;
  if(stableErrors.has(message))category=message;
  else if(/(?:\bHTTP\s*[:=]?\s*429\b|insufficient_quota|rate_limit_exceeded|quota_exceeded|billing_hard_limit|RESOURCE_EXHAUSTED)/i.test(diagnostic))category='QUOTA_OR_RATE_LIMIT_SIGNAL';
  else if(/(?:\bHTTP\s*[:=]?\s*(?:401|403)\b|unauthorized|forbidden|permission denied|invalid (?:token|credentials)|authentication failed)/i.test(diagnostic))category='AUTH_OR_PERMISSION_DENIED';
  else if(e instanceof SyntaxError)category='RPC_INVALID_JSON';
  else if(code==='ERR_ASSERTION')category='RPC_ASSERTION_FAILED';
  else if(transientCodes.has(code)){category='RPC_TRANSPORT_'+code;retryable=true;}
  else if(/\b(?:gateway (?:timeout|timed out|disconnected|closed|not connected|unreachable)|socket hang up|connection reset|connection refused|websocket (?:closed|disconnected)|ETIMEDOUT|ECONNRESET|ECONNREFUSED|EPIPE|EAI_AGAIN)\b/i.test(diagnostic)){category='RPC_TRANSIENT_TRANSPORT';retryable=true;}
  else if(code==='ENOENT')category='RPC_EXEC_NOT_FOUND';
  else if(Number.isInteger(e?.status))category='RPC_EXEC_EXIT_NONZERO';
  else if(e?.signal)category='RPC_EXEC_SIGNAL';
  return {category,retryable,exitCode:Number.isInteger(e?.status)&&e.status>=0&&e.status<=255?e.status:null,signal:['SIGTERM','SIGKILL','SIGINT','SIGABRT','SIGSEGV'].includes(e?.signal)?e.signal:null};
}
const readMethods=new Set(['chat.history','sessions.list']);
const execOverheadMs=12000;
function recordObserver(out,save,now,entry){
  const d=out.observer??={readAttempts:0,transientFailures:0,recent:[]};
  d.last={...entry,at:new Date(now()).toISOString()};
  d.recent.push(d.last);
  if(d.recent.length>48)d.recent.shift();
  save(); // preserve the operation before making the next RPC
}
function gatewayState(child){
  return {exited:child.exitCode!==null||child.signalCode!==null,
    exitCode:Number.isInteger(child.exitCode)&&child.exitCode>=0&&child.exitCode<=255?child.exitCode:null,
    signal:['SIGTERM','SIGKILL','SIGINT','SIGABRT','SIGSEGV'].includes(child.signalCode)?child.signalCode:null};
}
function summarizeGatewayLog(file){
  const maxBytes=131072;let fd;
  try{
    fd=fs.openSync(file,'r');const size=fs.fstatSync(fd).size;
    const buf=Buffer.alloc(Math.min(maxBytes,size));
    const bytes=fs.readSync(fd,buf,0,buf.length,Math.max(0,size-buf.length));const s=buf.subarray(0,bytes).toString('utf8');
    const signals={};
    for(const [k,re] of Object.entries({transportTimeout:/ETIMEDOUT|gateway timed out|gateway timeout/gi,connection:/ECONNRESET|ECONNREFUSED|socket hang up|gateway disconnected/gi,authentication:/HTTP (?:401|403)|unauthorized|forbidden/gi,rpcError:/RPC (?:error|failed)|gateway error/gi,quota:quotaPattern})){
      signals[k]=(s.match(re)??[]).length;
    }
    return {present:true,bytesScanned:bytes,truncated:size>bytes,signals,quotaSignals:[...new Set((s.match(quotaPattern)??[]).map(x=>x.toLowerCase()))]};
  }catch(e){return {present:false,category:e?.code==='ENOENT'?'LOG_NOT_FOUND':'LOG_UNREADABLE',quotaSignals:[]};}
  finally{if(fd!==undefined)try{fs.closeSync(fd);}catch{/* diagnostic must not block cleanup */}}
}
// Post-send observer only. It cannot dispatch or retry chat.send/sessions_spawn.
// A timeout after send is UNKNOWN, not a reason to replay. Preserve each verified
// parent/list/child checkpoint. The 180s absolute budget includes CLI overhead.
async function observeNativeRun({out,parentKey,sessionId,call,save,now=Date.now,pause=sleep,isCancelled=()=>false,isGatewayAlive=()=>true,budgetMs=180000}){
  const deadline=now()+Math.min(180000,Math.max(0,budgetMs));
  out.strictResult='HOLD';
  out.observer={readAttempts:0,transientFailures:0,recent:[]};
  save();
  function check(){
    if(isCancelled())throw Error('OBSERVATION_CANCELLED');
    if(!isGatewayAlive())throw Error('GATEWAY_EXITED_AFTER_SEND');
    if(now()>=deadline)throw Error('OBSERVATION_DEADLINE');
  }
  async function wait(ms){
    check();await pause(Math.min(ms,Math.max(0,deadline-now())));check();
  }
  async function read(step,method,params){
    if(!readMethods.has(method))throw Error('READ_ONLY_METHOD_REQUIRED');
    for(let attempt=1;attempt<=3;attempt++){
      check();
      const timeout=Math.min(15000,deadline-now()-execOverheadMs);
      if(timeout<1000)throw Error('OBSERVATION_DEADLINE');
      const begin=now();out.observer.readAttempts++;
      recordObserver(out,save,now,{step,method,attempt,state:'READ_STARTED',timeoutMs:timeout});
      let response;
      try{response=await call(method,params,timeout);}
      catch(e){
        const error=safeFailure(e);
        if(error.retryable)out.observer.transientFailures++;
        out.observer.lastError={step,method,attempt,...error};
        recordObserver(out,save,now,{step,method,attempt,state:'READ_FAILED',durationMs:Math.max(0,now()-begin),...error});
        if(!error.retryable||attempt===3)throw e;
        await wait(attempt*1000);continue;
      }
      check();
      if(!response||typeof response!=='object'||Array.isArray(response))throw Error('RPC_RESPONSE_SCHEMA');
      recordObserver(out,save,now,{step,method,attempt,state:'READ_SUCCEEDED',durationMs:Math.max(0,now()-begin)});
      return response;
    }
    throw Error('OBSERVATION_DEADLINE');
  }
  while(true){
    await wait(3000);
    const h=await read('parent_history','chat.history',{sessionKey:parentKey,limit:45});
    if(h.sessionId!==sessionId)throw Error('PARENT_SESSION_MISMATCH');
    if(!Array.isArray(h.messages))throw Error('RPC_RESPONSE_SCHEMA');
    out.active=h.sessionInfo?.hasActiveRun??null;
    out.receipts=receipt(h);
    out.spawnCount=out.receipts.filter(x=>x.name==='sessions_spawn'&&(x.type==='toolCall'||x.type==='tool_use')).length;
    out.acceptedSpawns=acceptedSpawns(h);
    save();
    if(out.spawnCount>1||out.acceptedSpawns.length>1)break;
    if(out.acceptedSpawns.length===1){
      const list=await read('reviewer_sessions','sessions.list',{limit:30});
      if(!Array.isArray(list.sessions))throw Error('RPC_RESPONSE_SCHEMA');
      const sessions=list.sessions.filter(x=>x.key?.startsWith('agent:'+reviewer+':subagent:'));
      out.childSessions=sessions.map(x=>({key:x.key,sessionId:x.sessionId,model:x.model??null,modelProvider:x.modelProvider??null}));
      save(); // retain list even if the following history RPC fails
      if(sessions.length>1)break;
      if(sessions.length===1){
        const summary=sessions[0], accepted=out.acceptedSpawns[0];
        if(summary.key!==accepted.childSessionKey||typeof summary.sessionId!=='string'||summary.sessionId===sessionId)throw Error('CHILD_SESSION_MISMATCH');
        if(out.observedChildSessionId&&out.observedChildSessionId!==summary.sessionId)throw Error('CHILD_SESSION_MISMATCH');
        out.observedChildSessionId=summary.sessionId;save();
        if((summary.modelProvider&&summary.modelProvider!==ra)||(summary.model&&![model(ra),'ai-core-agent'].includes(summary.model)))throw Error('REVIEWER_MODEL_MISMATCH');
        const child=await read('child_history','chat.history',{sessionKey:summary.key,limit:20});
        if(child.sessionId!==summary.sessionId||child.sessionId===sessionId)throw Error('CHILD_SESSION_MISMATCH');
        if(!Array.isArray(child.messages))throw Error('RPC_RESPONSE_SCHEMA');
        out.childResults=[{key:summary.key,sessionId:child.sessionId,active:child.sessionInfo?.hasActiveRun??null,items:receipt(child)}];
        save();
        if(out.childResults[0].active===false&&out.active===false&&out.childResults[0].items.some(x=>x.role==='assistant'&&x.type==='text'))break;
      }
    }else if(out.active===false&&out.receipts.some(x=>x.role==='assistant'&&x.type==='text'))break;
  }
  out.strictResult=strictResult(out);save();return out.strictResult;
}
function strictResult(out){
  const child=out.childResults?.[0], accepted=out.acceptedSpawns?.[0];
  const marker=child?.items?.filter(x=>x.role==='assistant'&&x.type==='text').at(-1)?.text?.trim();
  return out.spawnCount===1&&out.acceptedSpawns?.length===1&&out.childSessions?.length===1&&
    accepted?.childSessionKey===child?.key&&accepted?.context==='isolated'&&accepted?.modelApplied===true&&
    accepted?.resolvedProvider===ra&&accepted?.resolvedModel===model(ra)&&typeof child?.sessionId==='string'&&
    typeof out.parentSessionId==='string'&&child.sessionId!==out.parentSessionId&&
    child?.active===false&&out.active===false&&marker==='UJI10-13-CHILD-42-PR2022'?'CANDIDATE_PASS':'HOLD';
}
function safeRecord(file,out,initial=false){
  const where=path.join(evidenceDir,file);
  if(initial){fs.writeFileSync(where,JSON.stringify(out,null,2),{flag:'wx',mode:0o600});return;}
  fs.writeFileSync(where+'.tmp',JSON.stringify(out,null,2),{mode:0o600});fs.renameSync(where+'.tmp',where);
}
async function offlinePreflight(){
  const out={mode:'offline-preflight',modelCalls:0};let ch;
  try {const env=setup('synthetic-only-coordinator','synthetic-only-reviewer');const a=await admission(env,out);ch=a.child;out.result='PASS';}
  catch(e){out.result='NO_GO';out.error=e.code??e.name;out.diagnostic=String(e.message??'').slice(0,180).replace(/[\r\n]/g,' ');process.exitCode=1;}
  finally{if(ch){ch.kill('SIGTERM');await sleep(1500);}console.log(JSON.stringify(out));}
}
async function live(){
  const expected=process.argv.find(x=>x.startsWith('--expected-sha='))?.slice(15);
  if(!expected||!(/^[a-f0-9]{40}$/).test(expected)||!fs.existsSync(evidenceDir)) throw Error('EXACT_APPROVED_SHA_AND_EVIDENCE_MOUNT_REQUIRED');
  const out={grant,release:expected,stage:'pairing_preparation',issued:false,revoked:false,finished:false,startedAt:new Date().toISOString()};
  let ownsRecord=false,co=null,rv=null,revoke=null,env=null,context=null,releaseSeen=false,published=false;
  const save=()=>safeRecord('mobile-run-status.json',out);
  try{
    safeRecord('mobile-run-status.json',out,true);ownsRecord=true;
    co=crypto.randomBytes(48).toString('base64url');rv=crypto.randomBytes(48).toString('base64url');revoke=crypto.randomBytes(48).toString('base64url');
    const deadline=Date.now()+15*60_000;
    const pairing={UJI10_QA_OPENAI_GRANT_ID:grant,UJI10_QA_VPS_MOBILE_ENABLED:'true',
      UJI10_QA_VPS_APPROVAL_EXPIRES_AT:new Date(deadline).toISOString(),
      UJI10_QA_VPS_COORDINATOR_TOKEN_SHA256:publicHash(co),
      UJI10_QA_VPS_REVIEWER_TOKEN_SHA256:publicHash(rv),
      UJI10_QA_VPS_REVOKE_TOKEN_SHA256:publicHash(revoke)};
    safeRecord('mobile-pairing-commitments.json',pairing,true);published=true;
    out.stage='awaiting_reviewed_dev_release_and_owner_approval';out.approvalExpiresAt=pairing.UJI10_QA_VPS_APPROVAL_EXPIRES_AT;save();
    console.log(JSON.stringify({stage:out.stage,commitmentsFile:'mobile-pairing-commitments.json',release:expected,approvalExpiresAt:out.approvalExpiresAt}));
    while(Date.now()<deadline&&!cancelled){
      try{
        const h=await request('/api/healthz');
        releaseSeen=h.status===200&&h.headers.get('x-cst-commit-sha')===expected;
        if(releaseSeen){
          const results=await Promise.all([co,rv].map(async token=>{
            const response=await request(api+'/health',{bearer:token});
            if(response.status===401||response.status===403)return false;
            if(!response.ok)throw Error('HEALTH_HTTP');
            const j=await response.json();
            return j.upstreamAuthorized===true&&j.providers?.length===1&&j.providers[0].provider==='openai';
          }));
          if(results.every(Boolean)){out.issued=true;out.coordinatorProviderAuthorized=true;out.reviewerProviderAuthorized=true;break;}
        }
      }catch{ /* Polling is read-only; no issuance retry. */ }
      await sleep(10_000);
    }
    if(cancelled||!out.issued)throw Error('OWNER_APPROVAL_NOT_OBSERVED');
    out.stage='native_qa';save();
    env=setup(co,rv);context=await admission(env,out);out.parentSessionId=context.s.sessionId;save();
    if(cancelled)throw Error('OPERATOR_CANCELLED');
    // Exact native schema; the child receives the marker inside its actual task, not an unsupported extra field.
    const spawnArgs={task:'Calculate 19+23. If the sum is 42, output EXACTLY UJI10-13-CHILD-42-PR2022 (plain text only; no explanation). Otherwise output HOLD.',agentId:reviewer,model:model(ra),mode:'run',label:'CST-DEV UJI10 #13 observer retest',runTimeoutSeconds:45,context:'isolated'};
    const msg='CST-DEV synthetic UJI10 #13 observer retest. Your FIRST action must be precisely ONE native sessions_spawn invocation. If your interface uses tool_call, call tool_call with '+JSON.stringify({id:'sessions_spawn',args:spawnArgs})+'. Otherwise pass exactly these arguments to sessions_spawn: '+JSON.stringify(spawnArgs)+'. Do not invent fields (taskName, expectedOutput, etc.). Do not call sessions_yield before a status=accepted result. If spawn is rejected, immediately return HOLD; NEVER retry. After accepted, wait for the child completion via sessions_yield, then return actual child identifier and exact child output or HOLD. Do not solve the task yourself, spawn more children, or make any other assignment.';
    // Distinct one-time grant: never retry the mutation, even if its result is unknown.
    out.stage='chat_send';out.sendAttempted=true;out.strictResult='HOLD';save();
    const sent=rpc(env,'chat.send',{sessionKey:context.key,idempotencyKey:'uji10-13-observer-vps-mobile-retest-one',message:msg,timeoutMs:60000},45000);
    out.runId=typeof sent.runId==='string'?sent.runId:null;out.sent=true;save();
    if(!out.runId)throw Error('SEND_RECEIPT_MISSING');
    out.stage='post_send_observation';save();
    await observeNativeRun({out,parentKey:context.key,sessionId:context.s.sessionId,call:(method,params,timeout)=>rpc(env,method,params,timeout),save,isCancelled:()=>cancelled,isGatewayAlive:()=>!gatewayState(context.child).exited});
    out.stage='verification_pending';save();
  }catch(e){
    const failedStage=out.stage;out.stage='failed';out.strictResult='HOLD';
    const failure=safeFailure(e);out.error=failure.category;out.failure={stage:failedStage,...failure};
    if(out.sendAttempted&&!out.sent)out.sendOutcomeUnknown=true;
    if(ownsRecord)try{save();}catch{}
    process.exitCode=1;
  }
  finally{
    if(context&&env&&out.sent&&(out.active!==false||cancelled||out.spawnCount>1)){
      try{rpc(env,'chat.abort',{sessionKey:context.key,sessionId:context.s.sessionId,runId:out.runId},10000);out.abortRequested=true;out.abortOutcome='ACKNOWLEDGED';}
      catch(e){out.abortOutcome='UNKNOWN';out.abortDiagnostic=safeFailure(e);}
    }
    if(context){
      try{
        out.gatewayBeforeStop=gatewayState(context.child);
        if(!out.gatewayBeforeStop.exited){context.child.kill('SIGTERM');await sleep(1800);}
        if(!gatewayState(context.child).exited){context.child.kill('SIGKILL');await sleep(1000);}
        out.gatewayAfterStop=gatewayState(context.child);out.gatewayStopped=out.gatewayAfterStop.exited;
      }catch(e){out.gatewayStopped=false;out.gatewayStopDiagnostic=safeFailure(e);}
    }
    // A diagnostic failure must not prevent the existing exact-DEV revocation attempt.
    try{out.gatewayDiagnostic=summarizeGatewayLog(root+'/gateway.log');out.quotaSignals=out.gatewayDiagnostic.quotaSignals;}
    catch(e){out.gatewayDiagnostic={present:false,category:'LOG_UNREADABLE',quotaSignals:[]};out.quotaSignals=[];}
    // No raw gateway output persists; only bounded allowlisted counters and exit information.
    if(env){env[ck]='';env[rk]='';env.OPENCLAW_GATEWAY_TOKEN='';env=null;}
    // Only the exact DEV release may receive the narrow cleanup proof.
    if(published&&revoke){
      try{
        const health=await request('/api/healthz');
        if(health.ok&&health.headers.get('x-cst-commit-sha')===expected){
          const res=await request(cleanupPath,{method:'POST',bearer:revoke});
          out.revokeHttp=res.status;if(res.ok){const j=await res.json();out.revoked=true;out.revokedActiveCount=j.revoked;}
        }
      }catch{out.revokeFailed=true;}
    }
    co=null;rv=null;revoke=null;
    out.finished=true;out.finishedAt=new Date().toISOString();
    if(ownsRecord)try{save();}catch{}
    console.log(JSON.stringify({stage:out.stage,issued:out.issued,revoked:out.revoked,finished:out.finished,admission:out.admission??null,spawnCount:out.spawnCount??0,childCount:out.childSessions?.length??0,quotaSignals:out.quotaSignals??[],error:out.error??null}));
  }
}
module.exports={acceptedSpawns,strictResult,safeFailure,observeNativeRun,summarizeGatewayLog};
if(require.main===module){
  if(process.argv.includes('--preflight'))offlinePreflight();
  // This distinct one-time candidate needs an exact officially approved DEV
  // release, reviewed fixed pair, and authenticated Owner mobile approval.
  else if(process.argv.some(x=>x.startsWith('--expected-sha=')))live().catch(()=>{console.error('DEV_QA_RUN_NOT_STARTED');process.exitCode=1;});
  else {console.error('Explicit --preflight or --expected-sha=<approved DEV merge SHA> required');process.exitCode=2;}
}
