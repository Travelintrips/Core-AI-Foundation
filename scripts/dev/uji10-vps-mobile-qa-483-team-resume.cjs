// One-time DEV #483 team coordination pilot. Not a worker or operational executor.
// Approved exact release + Owner mobile consent required. No retry of mutations.
const fs=require('node:fs'), cp=require('node:child_process'), util=require('node:util'), crypto=require('node:crypto'), path=require('node:path'), assert=require('node:assert/strict');
const execFile=util.promisify(cp.execFile);
const grant="uji10-483-team-resume-20261221", api='/api/ai/agent-runtime', base='https://dev.cstlogistic.co.id', root='/tmp/oc-483-team-resume', evidence='/evidence', oc='/usr/local/bin/openclaw', port=18989;
const roles=[
  {
    "role": "leader",
    "id": "c4285a9c-9958-4af6-a233-c0f0c0d31596",
    "name": "openclaw-483-resume-leader-dev",
    "limit": 1
  },
  {
    "role": "team_a",
    "id": "41cd1800-c68f-4f52-9fcd-a780ae1923b2",
    "name": "openclaw-483-resume-team-a-dev",
    "limit": 1
  },
  {
    "role": "team_b",
    "id": "f129afba-de6f-4cc7-be54-30a7a0d098c4",
    "name": "openclaw-483-resume-team-b-dev",
    "limit": 1
  },
  {
    "role": "team_c",
    "id": "91c15e8f-c82e-4e67-b0ba-3cbbb9d324d2",
    "name": "openclaw-483-resume-team-c-dev",
    "limit": 1
  },
  {
    "role": "team_d",
    "id": "4f6bd9ac-e4a1-471d-aaed-8c0a7379ae39",
    "name": "openclaw-483-resume-team-d-dev",
    "limit": 1
  }
];
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const hash=s=>crypto.createHash('sha256').update(s,'utf8').digest('hex');
const model=r=>'qa-'+r.role.replaceAll('_','-')+'/ai-core-agent';
const agent=r=>'483-'+r.role.replaceAll('_','-');
const alias=r=>r.role.toUpperCase()+'_QA_API_KEY';
const plan='PLAN A:JOB-01/02 B:JOB-03 C:JOB-05-HOLD D:JOB-08';
const tasks=[
  {prompt:'Given audit evidence: B001-01–05 PASS, B001-07–12 PENDING, B001-06 HOLD. Classify registry scope, never claim full acceptance. Reply exactly A-REGISTRY-PARTIAL.',marker:'A-REGISTRY-PARTIAL'},
  {prompt:'Coordinator receipt #2667 grants no execution/lease/dispatch. Classify scope as coordination-only. Reply exactly B-COORDINATION-ONLY.',marker:'B-COORDINATION-ONLY'},
  {prompt:'B001-06 is HOLD, original 07–12 PENDING. Do not execute anything. Reply exactly C-ORIGINAL-HOLD.',marker:'C-ORIGINAL-HOLD'},
  {prompt:'Task #195 final ACK verified; no autonomous team acceptance yet. Reply exactly D-ACK-SCOPE-ONLY.',marker:'D-ACK-SCOPE-ONLY'}
];
const allow=['session_status'], deny=['exec','process','read','ls','write','edit','apply_patch','message','browser','gateway','openclaw','github_publish','sessions_send','sessions_create','sessions_history','sessions_list','sessions_search','sessions_spawn','sessions_yield','subagents','tool_search','tool_describe','dispatch_action','skills_read','uji10local__*','ai-core-dev__*'];
let cancelled=false;process.on('SIGINT',()=>{cancelled=true;});process.on('SIGTERM',()=>{cancelled=true;});
function setup(tokens){
  fs.mkdirSync(root,{mode:0o700});
  const token=crypto.randomBytes(32).toString('hex'), cf=root+'/openclaw.json';
  const providers={},entries={},env={PATH:process.env.PATH,HOME:root,OPENCLAW_STATE_DIR:root+'/state',OPENCLAW_CONFIG_PATH:cf,OPENCLAW_GATEWAY_TOKEN:token};
  for(const r of roles){
    fs.mkdirSync(root+'/'+agent(r),{mode:0o700});
    env[alias(r)]=tokens[r.role];
    providers[model(r).split('/')[0]]={baseUrl:base+api+'/v1',api:'openai-completions',apiKey:{source:'env',provider:'default',id:alias(r)},models:[{id:'ai-core-agent',name:'AI Core QA',reasoning:false,input:['text'],cost:{input:0,output:0,cacheRead:0,cacheWrite:0},contextWindow:128000,maxTokens:8192,api:'openai-completions'}]};
    entries[agent(r)]={name:agent(r),workspace:root+'/'+agent(r),model:{primary:model(r),fallbacks:[]},subagents:{allowAgents:[],requireAgentId:true},skills:[],tools:{allow,deny}};
  }
  fs.writeFileSync(cf,JSON.stringify({gateway:{port,bind:'loopback',mode:'local',auth:{mode:'token',token}},agents:{ownership:'explicit',defaults:{model:{primary:model(roles[0]),fallbacks:[]}},entries},models:{mode:'replace',providers},tools:{allow,deny,agentToAgent:{enabled:false},elevated:{enabled:false}},plugins:{enabled:false}}),{mode:0o600});
  return {env,cf};
}
async function cli(ctx,args,timeout=25000){return (await execFile(oc,args,{env:ctx.env,cwd:root,encoding:'utf8',timeout,maxBuffer:2*1024*1024})).stdout;}
// Running multiple native CLI processes at once can exhaust a bounded runner.
 // Queue only the RPC transport; accepted model runs remain independent.
function makeRpcLane(call){
  let tail=Promise.resolve();
  return (...args)=>{
    const operation=tail.then(()=>call(...args));
    tail=operation.then(()=>undefined,()=>undefined);
    return operation;
  };
}
function safeRpcError(e){
  if(e?.signal==='SIGKILL')return 'CLI_SIGKILL';
  if(e?.killed===true||e?.code==='ETIMEDOUT')return 'RPC_TIMEOUT';
  if(e?.signal==='SIGTERM')return 'CLI_SIGTERM';
  if(e?.code==='ERR_ASSERTION')return 'ASSERTION_FAILED';
  if(e instanceof SyntaxError)return 'INVALID_RPC_JSON';
  if(e?.code==='ENOENT')return 'CLI_NOT_FOUND';
  if(Number.isInteger(e?.code))return 'CLI_EXIT_NONZERO';
  if(e?.message==='OBSERVATION_TIMEOUT')return 'OBSERVATION_TIMEOUT';
  return 'RPC_FAILED';
}
async function rpc(ctx,m,p,timeout=20000){
  ctx.rpcLane??=makeRpcLane((method,params,ms)=>{if(cancelled||ctx.child?.exitCode!==null||ctx.child?.signalCode!==null||Date.now()>=ctx.deadline)throw Error('RPC_ADMISSION_CLOSED');return cli(ctx,['gateway','call',method,'--params',JSON.stringify(params),'--json','--timeout',String(ms),'--expect-url','ws://127.0.0.1:'+port],ms+10000).then(JSON.parse);});
  return ctx.rpcLane(m,p,timeout);
}
function tools(o){let a=[];function walk(v){if(Array.isArray(v))v.forEach(walk);else if(v&&typeof v==='object'){if(v.id&&v.status==='available')a.push(v.id);Object.values(v).forEach(walk)}}walk(o.toolAccess??o);return [...new Set(a)];}
function record(file,value,initial=false){const p=path.join(evidence,file);if(initial){fs.writeFileSync(p,JSON.stringify(value,null,2),{flag:'wx',mode:0o600});return;}fs.writeFileSync(p+'.tmp',JSON.stringify(value,null,2),{mode:0o600});fs.renameSync(p+'.tmp',p);}
async function request(route,token,method='GET'){const headers={Accept:'application/json'};if(token)headers.Authorization='Bearer '+token;if(method==='POST')headers['Content-Type']='application/json';return fetch(base+route,{headers,method,body:method==='POST'?'{}':undefined,redirect:'error',signal:AbortSignal.timeout(10000)});}
async function admission(ctx,out,save){
  assert.equal(JSON.parse(await cli(ctx,['config','validate','--json'])).valid,true);
  const fd=fs.openSync(root+'/gateway.log','w',0o600);
  ctx.child=cp.spawn(oc,['gateway','run','--port',String(port),'--bind','loopback'],{env:ctx.env,cwd:root,stdio:['ignore',fd,fd]});fs.closeSync(fd);
  let cfg;for(let i=0;i<10&&!cancelled;i++){await sleep(2000);if(ctx.child.exitCode!==null)throw Error('GATEWAY_EXIT');try{const v=await rpc(ctx,'config.get',{},8000);if(v.valid&&path.resolve(v.path)===ctx.cf){cfg=v;break;}}catch{}}
  assert(cfg,'GATEWAY_NOT_READY');
  const roster=(await rpc(ctx,'agents.list',{})).agents.map(v=>v.id).sort();
  assert.deepEqual(roster,roles.map(agent).sort());
  for(const r of roles){
    const key='agent:'+agent(r)+':master-483-team-pilot';
    const s=await rpc(ctx,'sessions.create',{key,agentId:agent(r),label:'CST-DEV #483 one-time audit pilot',model:model(r)});
    assert.equal(s.key,key);assert.equal(typeof s.sessionId,'string');
    assert(tools(await rpc(ctx,'tools.effective',{agentId:agent(r),sessionKey:key})).every(x=>allow.includes(x)),'TOOLS_NOT_ISOLATED');
    out.sessions[r.role]={key,sessionId:s.sessionId,model:model(r)};save();
  }
  assert.equal(new Set(Object.values(out.sessions).map(s=>s.sessionId)).size,5);
  out.admission='PASS';save();
}
function assistantTexts(h){return (h.messages??[]).filter(m=>m.role==='assistant').flatMap(m=>(Array.isArray(m.content)?m.content:[]).filter(v=>v.type==='text'&&typeof v.text==='string').map(v=>v.text.trim()));}
async function round(ctx,out,save,role,step,message,expected,index){
  const session=out.sessions[role], id=grant+':'+step;
  assert(!cancelled&&!out.rounds[id]&&ctx.child.exitCode===null);
  out.rounds[id]={role,sessionId:session.sessionId,state:'SEND_ATTEMPTED',startedAt:new Date().toISOString()};save();
  const entry=out.rounds[id];
  try {
  const sent=await rpc(ctx,'chat.send',{sessionKey:session.key,idempotencyKey:id,message,timeoutMs:60000},35000);
  assert.equal(typeof sent.runId,'string');entry.runId=sent.runId;entry.state='SEND_ACCEPTED';entry.acceptedAt=new Date().toISOString();save();
  const deadline=Date.now()+90000;
  while(Date.now()<deadline&&!cancelled&&ctx.child.exitCode===null){
    await sleep(1500);
    const h=await rpc(ctx,'chat.history',{sessionKey:session.key,limit:20});
    assert.equal(h.sessionId,session.sessionId);
    const texts=assistantTexts(h);
    if(h.sessionInfo?.hasActiveRun===false&&texts.length>=index){
      assert.equal(texts.length,index,'UNEXPECTED_ASSISTANT_MESSAGES');
      assert.equal(texts.at(-1),expected,'MARKER_MISMATCH');
      entry.marker=expected;entry.state='RESULT_OBSERVED';entry.finishedAt=new Date().toISOString();save();return;
    }
  }
  throw Error('OBSERVATION_TIMEOUT');
  }catch(e){
    entry.failedPhase=entry.state;
    entry.error=safeRpcError(e);
    entry.finishedAt=new Date().toISOString();
    // SEND_ATTEMPTED is intentionally preserved when the outcome is unknown.
    save();throw e;
  }
}
const checkpointSha='e4cef97485e3b6805681ea38a2c2f651d6e770a0d40b7b996eac078eef86f969';
function validateCheckpoint(bytes){
  assert.equal(crypto.createHash('sha256').update(bytes).digest('hex'),checkpointSha,'CHECKPOINT_HASH_MISMATCH');
  const j=JSON.parse(bytes);
  const prefix='uji10-483-team-pilot-20261221:';
  assert.equal(j.grant,prefix.slice(0,-1));assert.equal(j.release,'5733a98065765d667cb1f1e9882b1331f1acec32');
  assert(j.finished&&j.revoked&&j.gatewayStopped&&j.admission==='PASS');
  assert.equal(j.rounds[prefix+'plan'].state,'RESULT_OBSERVED');
  assert.equal(j.rounds[prefix+'plan'].marker,plan);
  for(const role of roles.slice(1))assert.equal(j.rounds[prefix+role.role].state,'SEND_ATTEMPTED');
  return plan;
}
async function run(){
  const preflight=process.argv.includes('--preflight'), sha=process.argv.find(x=>x.startsWith('--expected-sha='))?.slice(15);
  if(!preflight&&(!/^[a-f0-9]{40}$/.test(sha??'')||!fs.existsSync(evidence)))throw Error('EXACT_RELEASE_REQUIRED');
  const out={grant,release:sha??null,mode:preflight?'offline-preflight':'live',sessions:{},rounds:{},stage:'START',result:'HOLD',issued:false,revoked:false};
  let ctx, tokens, revoke, owns=false,published=false;
  const save=()=>{if(owns)record('team-resume-status.json',out);};
  try{
    if(!preflight){out.retainedPlan=validateCheckpoint(fs.readFileSync('/checkpoint/team-pilot-status.json'));out.checkpointSha=checkpointSha;record('team-resume-status.json',out,true);owns=true;}
    tokens=Object.fromEntries(roles.map(r=>[r.role,preflight?'offline-fixture-'+r.role:crypto.randomBytes(48).toString('base64url')]));
    if(!preflight){
      revoke=crypto.randomBytes(48).toString('base64url');
      const deadline=Date.now()+900000;
      const commitments={UJI10_QA_OPENAI_GRANT_ID:grant,UJI10_QA_VPS_MOBILE_ENABLED:'true',UJI10_QA_VPS_APPROVAL_EXPIRES_AT:new Date(deadline).toISOString(),UJI10_QA_VPS_REVOKE_TOKEN_SHA256:hash(revoke)};
      for(const r of roles)commitments['UJI10_QA_VPS_'+r.role.toUpperCase()+'_TOKEN_SHA256']=hash(tokens[r.role]);
      record('team-resume-commitments.json',commitments,true);published=true;out.stage='AWAIT_OWNER';save();
      console.log(JSON.stringify({stage:out.stage,release:sha,commitmentsFile:'team-resume-commitments.json'}));
      while(Date.now()<deadline&&!cancelled){
        try{
          const h=await request('/api/healthz');
          if(h.ok&&h.headers.get('x-cst-commit-sha')===sha){
            const ready=await Promise.all(roles.map(async r=>{const x=await request(api+'/health',tokens[r.role]);if(!x.ok)return false;const j=await x.json();return j.upstreamAuthorized===true&&j.providers?.length===1&&j.providers[0].provider==='openai';}));
            if(ready.every(Boolean)){out.issued=true;save();break;}
          }
        }catch{}
        await sleep(8000);
      }
      assert(out.issued&&!cancelled,'OWNER_APPROVAL_NOT_OBSERVED');
    }
    ctx=setup(tokens);ctx.deadline=preflight?Date.now()+120000:Date.now()+600000;out.stage='ADMISSION';await admission(ctx,out,save);
    if(preflight){out.result='OFFLINE_ADMISSION_PASS';return;}
    // Leader plan retained from the pinned previous checkpoint, never recomputed.
    out.stage='LEADER_PLAN_RETAINED';save();
    out.stage='TEAM_PARALLEL';save();
    // Gate on the actual leader response. No mutation retry even if outcome unknown.
    const all=await Promise.allSettled(roles.slice(1).map((r,i)=>round(ctx,out,save,r.role,r.role,'From retained verified plan '+out.retainedPlan+'. '+tasks[i].prompt,tasks[i].marker,1)));
    assert(all.every(r=>r.status==='fulfilled'),'TEAM_RESULT_MISSING');
    out.stage='LEADER_REVIEW';save();
    const markers=tasks.map(t=>t.marker).join(' ');
    const final='LEADER-REVIEWED-483-FOUR-RESULTS-NOT-FINAL-ACK';
    await round(ctx,out,save,'leader','review','Retained verified plan: '+out.retainedPlan+'. Existing independently observed team markers: '+markers+'. These are limited QA results, not original batch acceptance or final ACK. Reply exactly '+final,final,1);
    out.result='CANDIDATE_PASS';out.stage='VERIFY_PROVIDER_AUDIT_AND_CLEANUP';save();
  }catch(e){out.stage='FAILED';out.result='HOLD';out.error=e.code==='ERR_ASSERTION'?'ASSERTION_FAILED':e.code==='ETIMEDOUT'?'RPC_TIMEOUT':'RUN_FAILED';process.exitCode=1;}
  finally{
    if(ctx?.child){try{ctx.child.kill('SIGTERM');await sleep(1500);if(ctx.child.exitCode===null&&ctx.child.signalCode===null){ctx.child.kill('SIGKILL');await sleep(600);}out.gatewayStopped=ctx.child.exitCode!==null||ctx.child.signalCode!==null;}catch{out.gatewayStopped=false;}}
    if(ctx)for(const r of roles)ctx.env[alias(r)]='';
    if(published&&revoke){try{const h=await request('/api/healthz');if(h.ok&&h.headers.get('x-cst-commit-sha')===sha){const x=await request(api+'/credentials/uji10-qa/vps/revoke',revoke,'POST');out.revokeHttp=x.status;if(x.ok){out.revoked=true;out.revokedActiveCount=(await x.json()).revoked;}}}catch{out.revoked=false;}}
    if(!preflight&&(!out.revoked||!out.gatewayStopped)){out.result='HOLD';process.exitCode=1;}
    out.finished=true;save();
    console.log(JSON.stringify({mode:out.mode,stage:out.stage,result:out.result,admission:out.admission??null,sessions:Object.keys(out.sessions).length,observed:Object.values(out.rounds).filter(r=>r.state==='RESULT_OBSERVED').length,revoked:out.revoked,gatewayStopped:out.gatewayStopped??null,error:out.error??null}));
  }
}
module.exports={makeRpcLane,safeRpcError,validateCheckpoint};
if(require.main===module)run().catch(()=>{console.error('TEAM_PILOT_NOT_STARTED');process.exitCode=1;});
