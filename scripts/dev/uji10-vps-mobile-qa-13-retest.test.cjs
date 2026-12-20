const assert=require('node:assert/strict');
const {acceptedSpawns,strictResult}=require('./uji10-vps-mobile-qa-13-retest.cjs');
const detail={status:'accepted',childSessionKey:'agent:uji10-reviewer-dev:subagent:fixture',runId:'fixture-run',context:'isolated',resolvedModel:'ai-core-qa-reviewer/ai-core-agent',resolvedProvider:'ai-core-qa-reviewer',modelApplied:true};
const accepted=acceptedSpawns({messages:[{role:'toolResult',content:[{text:JSON.stringify({tool:{name:'sessions_spawn'},result:{details:detail}})}]}]});
assert.equal(accepted.length,1);
assert.deepEqual(acceptedSpawns({messages:[{role:'assistant',content:[{text:JSON.stringify({tool:{name:'sessions_spawn'},result:{details:detail}})}]}]}),[]);
assert.deepEqual(acceptedSpawns({messages:[{role:'toolResult',content:[{text:JSON.stringify({tool:{name:'sessions_spawn'},result:{details:{...detail,status:'error'}}})}]}]}),[]);
const child={key:detail.childSessionKey,sessionId:'different',active:false,items:[{role:'assistant',type:'text',text:'UJI10-13-CHILD-42-PR2022'}]};
const out={spawnCount:1,acceptedSpawns:accepted,childSessions:[{key:child.key}],childResults:[child],parentSessionId:'parent',active:false};
assert.equal(strictResult(out),'CANDIDATE_PASS');
for(const bad of [{...out,spawnCount:2},{...out,acceptedSpawns:[]},{...out,childSessions:[{},{}]},{...out,parentSessionId:'different'},{...out,active:true},{...out,childResults:[{...child,active:true}]},{...out,childResults:[{...child,items:[{role:'assistant',type:'text',text:'42'}]}]},{...out,acceptedSpawns:[{...accepted[0],modelApplied:false}]}])assert.equal(strictResult(bad),'HOLD');
console.log('PASS: native accepted receipt and exact marker; eight false-pass cases denied');

const test=require('node:test');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {observeNativeRun,safeFailure,summarizeGatewayLog}=require('./uji10-vps-mobile-qa-13-retest.cjs');
const marker='UJI10-13-CHILD-42-PR2022',parentKey='agent:uji10-coordinator-dev:fixture',parentId='parent-session',childKey=detail.childSessionKey,childId='child-session';
const toolCall={role:'assistant',content:[{type:'toolCall',name:'sessions_spawn',arguments:{task:'synthetic fixture'}}]};
const toolReceipt={role:'toolResult',content:[{type:'text',text:JSON.stringify({tool:{name:'sessions_spawn'},result:{details:detail}})}]};
const message=text=>({role:'assistant',content:[{type:'text',text}]});
const parentHistory=(active=false,sessionId=parentId,messages=[toolCall,toolReceipt,message('synthetic done')])=>({sessionId,sessionInfo:{hasActiveRun:active},messages});
const list=(sessions=[{key:childKey,sessionId:childId,model:'ai-core-agent',modelProvider:'ai-core-qa-reviewer'}])=>({sessions});
const childHistory=(active=false,sessionId=childId,text=marker)=>({sessionId,sessionInfo:{hasActiveRun:active},messages:[message(text)]});
function scripted(rows,options={}){
  const out={parentSessionId:parentId,sent:true},calls=[],snapshots=[];let clock=0;
  const inputs=[...rows];
  const run=()=>observeNativeRun({out,parentKey,sessionId:parentId,now:()=>clock,pause:async ms=>{clock+=ms;},save:()=>snapshots.push(JSON.parse(JSON.stringify(out))),
    call:async(method,params,timeout)=>{calls.push({method,params,timeout});assert(['chat.history','sessions.list'].includes(method));const row=inputs.shift();assert(row,'unexpected extra call');assert.equal(method,row[0]);if(row[2])clock+=row[2];if(row[1] instanceof Error)throw row[1];return row[1];},...options});
  return {out,calls,snapshots,run,remaining:()=>inputs.length,clock:()=>clock};
}
function transport(){
  const e=Error('secret-message-do-not-persist');
  e.code='ECONNRESET';e.stderr='gateway disconnected bearer SECRET_FIXTURE';return e;
}
test('transient parent history retries only read, preserves error, then verifies native receipt',async()=>{
  const x=scripted([['chat.history',transport()],['chat.history',parentHistory()],['sessions.list',list()],['chat.history',childHistory()]]);
  assert.equal(await x.run(),'CANDIDATE_PASS');assert.equal(x.remaining(),0);assert.equal(x.out.observer.readAttempts,4);
  assert.equal(x.out.observer.transientFailures,1);assert.equal(x.out.observer.lastError.category,'RPC_TRANSPORT_ECONNRESET');
  assert(x.snapshots.some(s=>s.observer?.last?.state==='READ_FAILED'&&s.observer.last.step==='parent_history'));
  assert(!JSON.stringify(x.out.observer).includes('SECRET_FIXTURE'));assert(!JSON.stringify(x.out.observer).includes('secret-message'));
  assert.deepEqual(x.calls.map(c=>c.method),['chat.history','chat.history','sessions.list','chat.history']);
});
test('accepted receipt precedes list and child history; delayed list allowed without another send',async()=>{
  const x=scripted([['chat.history',parentHistory(true)],['sessions.list',list([])],['chat.history',parentHistory()],['sessions.list',list()],['chat.history',childHistory()]]);
  assert.equal(await x.run(),'CANDIDATE_PASS');
  assert.equal(x.calls.filter(c=>c.params.sessionKey===childKey).length,1);
  assert(x.snapshots.some(s=>s.acceptedSpawns?.length===1&&s.childSessions?.length===0));
});
test('child-list checkpoint retained before retrying child history and success',async()=>{
  const x=scripted([['chat.history',parentHistory()],['sessions.list',list()],['chat.history',transport()],['chat.history',childHistory()]]);
  assert.equal(await x.run(),'CANDIDATE_PASS');
  assert(x.snapshots.some(s=>s.childSessions?.[0]?.key===childKey&&s.observer?.last.step==='child_history'&&s.observer.last.state==='READ_FAILED'));
});
test('three temporary failures fail closed; no mutation retry or fabricated receipt',async()=>{
  const x=scripted([['chat.history',transport()],['chat.history',transport()],['chat.history',transport()]]);
  await assert.rejects(x.run(),/secret-message/);assert.equal(x.out.strictResult,'HOLD');assert.equal(x.calls.length,3);assert(!x.out.acceptedSpawns);
});
test('permission or quota signal is terminal and never retried',async()=>{
  for(const [err,category] of [[Error('HTTP 403 forbidden SECRET_FIXTURE'),'AUTH_OR_PERMISSION_DENIED'],[Error('HTTP 429 insufficient_quota SECRET_FIXTURE'),'QUOTA_OR_RATE_LIMIT_SIGNAL']]){
    const x=scripted([['chat.history',err]]);await assert.rejects(x.run());assert.equal(x.calls.length,1);assert.equal(x.out.observer.lastError.category,category);assert.equal(x.out.strictResult,'HOLD');
    assert(!JSON.stringify(x.out.observer).includes('SECRET_FIXTURE'));
  }
});
test('missing JSON/message schema and wrong parent session fail closed',async()=>{
  for(const [response,error] of [[null,'RPC_RESPONSE_SCHEMA'],[{sessionId:parentId},'RPC_RESPONSE_SCHEMA'],[parentHistory(false,'other'),'PARENT_SESSION_MISMATCH']]){
    const x=scripted([['chat.history',response]]);await assert.rejects(x.run(),new RegExp(error));assert.equal(x.calls.length,1);assert.equal(x.out.strictResult,'HOLD');
  }
});
test('unmatched child or wrong provider fails before child history',async()=>{
  for(const rows of [
    list([{key:'agent:uji10-reviewer-dev:subagent:wrong',sessionId:childId}]),
    list([{key:childKey,sessionId:parentId}]),
    list([{key:childKey,sessionId:childId,modelProvider:'wrong'}])
  ]){
    const x=scripted([['chat.history',parentHistory()],['sessions.list',rows]]);await assert.rejects(x.run(),/CHILD_SESSION_MISMATCH|REVIEWER_MODEL_MISMATCH/);assert.equal(x.calls.length,2);assert.equal(x.out.strictResult,'HOLD');
  }
});
test('child history identity must equal list identity; cannot use another session',async()=>{
  const x=scripted([['chat.history',parentHistory()],['sessions.list',list()],['chat.history',childHistory(false,'other')]]);
  await assert.rejects(x.run(),/CHILD_SESSION_MISMATCH/);assert.equal(x.out.strictResult,'HOLD');assert(!x.out.childResults);
});
test('child session identity cannot drift across observations',async()=>{
  const x=scripted([['chat.history',parentHistory(true)],['sessions.list',list()],['chat.history',childHistory(true)],['chat.history',parentHistory()],['sessions.list',list([{key:childKey,sessionId:'different'}])]]);
  await assert.rejects(x.run(),/CHILD_SESSION_MISMATCH/);assert.equal(x.calls.length,5);assert.equal(x.out.strictResult,'HOLD');
});
test('duplicate child stops without reading either child; missing marker remains HOLD',async()=>{
  const many=scripted([['chat.history',parentHistory()],['sessions.list',list([{key:childKey,sessionId:childId},{key:'agent:uji10-reviewer-dev:subagent:another',sessionId:'another'}])]]);
  assert.equal(await many.run(),'HOLD');assert.equal(many.calls.length,2);
  const wrong=scripted([['chat.history',parentHistory()],['sessions.list',list()],['chat.history',childHistory(false,childId,'42')]]);
  assert.equal(await wrong.run(),'HOLD');
});
test('no accepted receipt: no reviewer history and no candidate pass',async()=>{
  const x=scripted([['chat.history',parentHistory(false,parentId,[message('claimed assignment')])]]);
  assert.equal(await x.run(),'HOLD');assert.equal(x.calls.length,1);
});
test('cancelled or dead gateway terminates without retry',async()=>{
  for(const [opts,error] of [[{isGatewayAlive:()=>false},'GATEWAY_EXITED_AFTER_SEND'],[{isCancelled:()=>true},'OBSERVATION_CANCELLED']]){
    const x=scripted([],opts);await assert.rejects(x.run(),new RegExp(error));assert.equal(x.calls.length,0);assert.equal(x.out.strictResult,'HOLD');
  }
});
test('deadline includes 12s CLI overhead and stops late response',async()=>{
  const short=scripted([],{budgetMs:15000});await assert.rejects(short.run(),/OBSERVATION_DEADLINE/);assert.equal(short.calls.length,0);
  const late=scripted([['chat.history',parentHistory(),14500]],{budgetMs:17000});await assert.rejects(late.run(),/OBSERVATION_DEADLINE/);
  assert.equal(late.calls[0].timeout,2000);assert.equal(late.out.strictResult,'HOLD');
});
test('diagnostic metadata is allowlisted, no raw message, stack, stderr or stdout',()=>{
  const err=Error('raw secret X');err.status=1;err.stderr='raw private Y';err.stdout='sensitive Z';err.stack='stack token';
  assert.deepEqual(safeFailure(err),{category:'RPC_EXEC_EXIT_NONZERO',retryable:false,exitCode:1,signal:null});
  assert.equal(safeFailure(new SyntaxError('private JSON')).category,'RPC_INVALID_JSON');
  assert.equal(safeFailure(Error('PARENT_SESSION_MISMATCH')).category,'PARENT_SESSION_MISMATCH');
});
test('gateway log summary bounded and redacted; raw quota signal not a verified provider incident',()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'uji10-offline-'));
  try{const f=path.join(dir,'gateway.log');fs.writeFileSync(f,'secret-prefix'.repeat(20000)+'\nECONNRESET\nHTTP 429\nSECRET_FIXTURE\n');
    const s=summarizeGatewayLog(f);assert(s.present&&s.truncated);assert.equal(s.bytesScanned,131072);
    assert(s.signals.connection>=1);assert.deepEqual(s.quotaSignals,['http 429']);assert(!JSON.stringify(s).includes('SECRET_FIXTURE'));
    assert.equal(summarizeGatewayLog(path.join(dir,'absent')).category,'LOG_NOT_FOUND');
  }finally{fs.rmSync(dir,{recursive:true,force:true});}
});

test('real child-process timeout/exit metadata is classified without persisting raw process output',()=>{
  const cp=require('node:child_process');
  let caught;
  try{cp.execFileSync(process.execPath,['-e',"process.stderr.write('SECRET_FIXTURE');process.exit(7)"],{encoding:'utf8',stdio:['ignore','pipe','pipe']});}catch(e){caught=e;}
  assert(caught);assert.deepEqual(safeFailure(caught),{category:'RPC_EXEC_EXIT_NONZERO',retryable:false,exitCode:7,signal:null});
  try{cp.execFileSync(process.execPath,['-e','setTimeout(()=>{},5000)'],{encoding:'utf8',stdio:['ignore','pipe','pipe'],timeout:80});}catch(e){caught=e;}
  assert.equal(safeFailure(caught).category,'RPC_TRANSPORT_ETIMEDOUT');assert.equal(safeFailure(caught).retryable,true);
});

test('consumed one-time grant CLI refuses a live invocation before pairing or network',()=>{
  const cp=require('node:child_process');
  const result=cp.spawnSync(process.execPath,[path.join(__dirname,'uji10-vps-mobile-qa-13-retest.cjs'),'--expected-sha='+'a'.repeat(40)],{encoding:'utf8',timeout:3000});
  assert.equal(result.status,2);assert.equal(result.stdout,'');assert.equal(result.stderr.trim(),'CONSUMED_GRANT_LIVE_DISABLED');
});
