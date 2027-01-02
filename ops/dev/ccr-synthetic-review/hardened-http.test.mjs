// Disposable integration harness ONLY. Loopback HTTP; ephemeral synthetic issuers, no external credentials.
// Real token signing/verification and role-checked in-memory PostgreSQL. Not Supabase/PostgREST.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {generateKeyPairSync,sign,verify,randomUUID} from 'node:crypto';
import {PGlite} from '@electric-sql/pglite';
import {readFile,readdir} from 'node:fs/promises';
import {createCcrOwnerPilot} from './ccrOwnerPilot.mjs';
import {summaryDigest} from './ccrRecordingService.mjs';

const encode=x=>Buffer.from(JSON.stringify(x)).toString('base64url');
const decode=x=>JSON.parse(Buffer.from(x,'base64url').toString('utf8'));
const now=()=>Math.floor(Date.now()/1000);
function ephemeralIssuer(iss,aud){
 const {privateKey,publicKey}=generateKeyPairSync('ed25519');
 const issue=(claims={},over={})=>{
  const data=encode({alg:'EdDSA',typ:'JWT'})+'.'+encode({...claims,iss,aud,iat:now(),nbf:now()-1,exp:now()+45,...over});
  return data+'.'+sign(null,Buffer.from(data),privateKey).toString('base64url');
 };
 const check=token=>{
  if(typeof token!=='string'||token.length>4096)throw Error('TOKEN');
  const parts=token.split('.');if(parts.length!==3||parts.some(p=>!/^[A-Za-z0-9_-]+$/.test(p)))throw Error('TOKEN');
  const [h,p,s]=parts,header=decode(h);
  if(header.alg!=='EdDSA'||header.typ!=='JWT'||Object.keys(header).length!==2||
     !verify(null,Buffer.from(h+'.'+p),publicKey,Buffer.from(s,'base64url')))throw Error('SIGNATURE');
  const c=decode(p),t=now();
  if(c.iss!==iss||c.aud!==aud||!Number.isSafeInteger(c.exp)||!Number.isSafeInteger(c.iat)||!Number.isSafeInteger(c.nbf)||
     c.iat>t||c.nbf>t||c.exp<=t||c.exp-c.iat>60)throw Error('CLAIM');
  return c;
 };
 return {issue,check};
}
const app=ephemeralIssuer('sandbox:hub','sandbox:ccr-ui');
const provider=ephemeralIssuer('sandbox:provider','sandbox:hub');
const issuer=ephemeralIssuer('sandbox:ccr-broker','sandbox:postgres');
const adminIssuer=ephemeralIssuer('sandbox:ccr-admin','sandbox:postgres-lifecycle');
const identities=new Map([
 ['hub-a',{sub:'hub-a',uuid:'11111111-1111-4111-8111-111111111111',active:true,role:'super_admin',company:'co-a'}],
 ['hub-b',{sub:'hub-b',uuid:'22222222-2222-4222-8222-222222222222',active:true,role:'super_admin',company:'co-b'}],
]);
const A=identities.get('hub-a'),B=identities.get('hub-b');
const credential=(u=A,appOver={},providerOver={})=>({
 authorization:'Bearer '+app.issue({sub:u.sub,providerSub:u.uuid,purpose:'CCR_OWNER_PILOT',env:'SANDBOX'},appOver),
 'x-sandbox-provider':'Bearer '+provider.issue({sub:u.uuid,pinnedHubUserId:u.sub,purpose:'CCR_OWNER_PILOT',env:'SANDBOX'},providerOver)
});
function bearer(v){if(typeof v!=='string'||!v.startsWith('Bearer '))throw Error('AUTH');return v.slice(7)}
function verifyIdentity(ctx){
 const a=app.check(bearer(ctx.authorization)),p=provider.check(bearer(ctx.provider));
 const u=identities.get(a.sub);
 if(!u||!u.active||u.role!=='super_admin'||a.providerSub!==u.uuid||p.sub!==u.uuid||p.pinnedHubUserId!==u.sub||
    a.purpose!=='CCR_OWNER_PILOT'||p.purpose!==a.purpose||a.env!=='SANDBOX'||p.env!==a.env)throw Error('IDENTITY');
 return {u,deadline:Math.min(a.exp,p.exp)*1000};
}
const fresh=deadline=>({verifiedAt:Date.now(),validUntil:Math.min(deadline,Date.now()+45000)});
const db=new PGlite();
const scopedGrants=new Map();
await db.exec(`CREATE ROLE anon NOLOGIN; CREATE ROLE authenticated NOLOGIN; CREATE ROLE service_role NOLOGIN;
 CREATE ROLE ccr_dev_runtime NOLOGIN NOINHERIT NOBYPASSRLS NOSUPERUSER; CREATE ROLE ccr_dev_lifecycle NOLOGIN NOINHERIT NOBYPASSRLS NOSUPERUSER;
 CREATE SCHEMA ai_platform; CREATE SCHEMA auth;
 CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$SELECT NULLIF(current_setting('request.jwt.claim.sub',true),'')::uuid$$;
 GRANT USAGE ON SCHEMA auth,ai_platform TO ccr_dev_runtime,ccr_dev_lifecycle,anon,authenticated,service_role;
 GRANT EXECUTE ON FUNCTION auth.uid() TO ccr_dev_runtime,ccr_dev_lifecycle;`);
for(const f of (await readdir(new URL('sql-fixtures/',import.meta.url))).sort())await db.exec(await readFile(new URL('sql-fixtures/'+f,import.meta.url),'utf8'));
console.log((await db.query('select version()')).rows[0].version);
// One embedded connection; serialize transactions explicitly. Concurrent HTTP requests are real,
// but not multiple PostgreSQL backend connections. Scoped role and subject are transaction-local.
let queue=Promise.resolve(),roleChecks=0,sqlCalls=0;
function txAs(role,sub,fn,verifiedClaim=null){
 const run=queue.then(()=>db.transaction(async tx=>{
  if(!['ccr_dev_runtime','ccr_dev_lifecycle','anon','authenticated','service_role'].includes(role))throw Error('ROLE');
  await tx.exec('SET LOCAL ROLE '+role);
  await tx.query("select set_config('request.jwt.claim.sub',$1,true)",[sub]);
  await tx.query("select set_config('request.jwt.claims',$1,true)",[JSON.stringify(verifiedClaim??{})]);
  const who=(await tx.query('select current_user as r, auth.uid() as u')).rows[0];
  assert.equal(who.r,role);assert.equal(who.u,sub);roleChecks++;
  return fn(tx);
 }));
 queue=run.catch(()=>{});return run;
}
const expiry=new Date(Date.now()+3600000).toISOString();
function databaseClaim(b,role,fields,action){
 return {sub:b.sub??b.ownerAuthId,role,env:'CST-DEV',purpose:'CCR_SCOPED_V1',iat:b.iat,exp:b.exp,ccr:{action,...fields}};
}
async function issueGrant(project,topic,consent,opt){
 const fields={ownerId:A.sub,companyId:A.company,projectId:project,consentId:consent,topic,policyVersion:'v1',approvalRef:'approval-'+consent,optIn:opt,expiresAt:Date.parse(expiry)};
 const a=adminIssuer.check(adminIssuer.issue({sub:A.uuid,purpose:'CCR_LIFECYCLE',env:'SANDBOX',action:'ISSUE',fields}));
 const result=await txAs('ccr_dev_lifecycle',a.sub,async tx=>(await tx.query(
 'select ai_platform.ccr_issue_grant_candidate($1,$2,$3,$4,$5,$6,$7,$8,$9::timestamptz,$10::timestamptz) v',
 [consent,A.sub,A.company,project,topic,'v1','approval-'+consent,opt,expiry,new Date(Date.now()+30000).toISOString()])).rows[0].v,databaseClaim(a,'ccr_dev_lifecycle',a.fields,a.action));
 if(result.status==='issued')scopedGrants.set(project,{owner_id:A.sub,owner_auth_id:A.uuid,company_id:A.company,project_id:project,consent_id:consent,policy_version:'v1',topic,
 revoked_at:null,granted_at:new Date(Date.now()-1000).toISOString(),expires_at:expiry,record_allowed:true,read_allowed:true,project_opt_in:opt});
 return result;
}
for(const [project,topic,consent,opt] of [['general','GENERAL','g-general',false],['sport','SPORT_CENTER','g-sport',true]])assert.equal((await issueGrant(project,topic,consent,opt)).status,'issued');
const evidence=new Map(), reviews=new Map();
function fixtureEvent(project='sport',over={}){
 const general=project==='general',e=Object.freeze({eventId:randomUUID(),ownerId:A.sub,ownerAuthId:A.uuid,companyId:A.company,projectId:project,taskId:null,consentId:general?'g-general':'g-sport',policyVersion:'v1',topic:general?'GENERAL':'SPORT_CENTER',
  issuedAt:Date.now()-1000,intent:'Q&A',intentVerified:true,recommendation:'ANSWER_ONLY',explicitGeneral:general,summary:'Synthetic sandbox question and answer.',...over});
 evidence.set(e.eventId,e);
 reviews.set(e.eventId,Object.freeze({eventId:e.eventId,ownerAuthId:e.ownerAuthId,companyId:e.companyId,projectId:e.projectId,policyVersion:e.policyVersion,
  reviewDigest:summaryDigest(e.summary),sensitive:false,untrusted:false,risk:'BENIGN'}));
 return {eventId:e.eventId,projectId:e.projectId,taskId:e.taskId};
}
function verifyBroker(token,g){
 const b=issuer.check(token);
 if(b.env!=='SANDBOX'||b.role!=='ccr_dev_runtime'||b.purpose!=='CCR_RECORD'||
  ['ownerId','ownerAuthId','companyId','projectId','consentId','policyVersion'].some(k=>b[k]!==g[k]))throw Error('BROKER');
 if(b.exp*1000>g.validUntil)throw Error('EXPIRY');
 return b;
}
const ports={
 verifyIdentity:async ctx=>{const {u,deadline}=verifyIdentity(ctx);return {...fresh(deadline),environment:'CST-DEV',purpose:'CCR_OWNER_PILOT',source:'OFFICIAL_HUB_DEV_UI',identityNamespace:'AI_TASK_HUB',
  appVerified:true,providerVerified:true,canonicalMappingVerified:true,currentOwnerVerified:true,active:u.active,role:u.role,hubUserId:u.sub,providerPinnedHubUserId:u.sub,ownerId:u.sub,ownerAuthId:u.uuid}},
 resolveScope:async(ctx,s)=>{
  const {u,deadline}=verifyIdentity(ctx);if(s.ownerId!==u.sub||s.ownerAuthId!==u.uuid||s.taskId!==null)throw Error('SCOPE');
  const r=scopedGrants.get(s.projectId);if(!r||r.owner_id!==u.sub||r.owner_auth_id!==u.uuid||r.company_id!==u.company)throw Error('GRANT');
  return {...fresh(deadline),identityNamespace:'AI_TASK_HUB',verified:true,active:true,scopeVerified:true,purpose:'CCR_RECORD',ownerId:r.owner_id,ownerAuthId:r.owner_auth_id,
   companyId:r.company_id,projectId:r.project_id,taskId:null,consentId:r.consent_id,policyVersion:r.policy_version,topic:r.topic,consentScopeVerified:true,
   policyEnabled:true,consentRevoked:r.revoked_at!==null,privacyExcluded:false,consentGrantedAt:Date.parse(r.granted_at),consentExpiresAt:Date.parse(r.expires_at),
   recordGrant:r.record_allowed,readGrant:r.read_allowed,projectOptIn:r.project_opt_in};
 },
 resolveEvent:async(ctx,s)=>{const {u,deadline}=verifyIdentity(ctx),e=evidence.get(s.eventId);if(!e||e.ownerId!==u.sub||e.ownerAuthId!==u.uuid)throw Error('EVENT');return {...e,...fresh(deadline),verified:true,source:'OFFICIAL_HUB_DEV_UI',identityNamespace:'AI_TASK_HUB'}},
 reviewSummary:async(ctx,s)=>{const {u,deadline}=verifyIdentity(ctx),r=reviews.get(s.eventId);if(!r||r.ownerAuthId!==u.uuid||r.reviewDigest!==s.reviewDigest||summaryDigest(s.summary)!==r.reviewDigest)throw Error('REVIEW');return {...r,...fresh(deadline),verified:true,independentReview:true}},
 openScopedClient:async(ctx,g)=>{
  const {u,deadline}=verifyIdentity(ctx);if(g.ownerAuthId!==u.uuid||g.ownerId!==u.sub||g.companyId!==u.company)throw Error('CLIENT');
  const exp=Math.floor(Math.min(deadline,g.validUntil)/1000);
  const fields={ownerId:g.ownerId,companyId:g.companyId,projectId:g.projectId,consentId:g.consentId,policyVersion:g.policyVersion,eventId:g.eventId,taskId:g.taskId};
  if(g.action==='CAPTURE'){
   const e=evidence.get(g.eventId),r=reviews.get(g.eventId);
   const grant=scopedGrants.get(g.projectId);
   if(!grant||!Number.isSafeInteger(g.expiresAt)||g.expiresAt<=Date.now()||g.expiresAt>Date.parse(grant.expires_at)||g.expiresAt>Date.now()+30*86400000)throw Error('BROKER_RETENTION');
   if(!e||!r||e.ownerAuthId!==u.uuid||e.projectId!==g.projectId||e.taskId!==g.taskId||r.reviewDigest!==g.reviewDigest||r.sensitive||r.untrusted||
      e.intent!==g.intent||e.issuedAt!==g.eventIssuedAt||e.topic!==g.topic||e.explicitGeneral!==g.explicitGeneral)throw Error('BROKER_EVENT');
   Object.assign(fields,{topic:g.topic,intent:g.intent,reviewDigest:g.reviewDigest,explicitGeneral:g.explicitGeneral,eventIssuedAt:g.eventIssuedAt,key:g.key,fingerprint:g.fingerprint,expiresAt:g.expiresAt});
  }else if(g.action!=='READ')throw Error('BROKER_ACTION');
  const token=issuer.issue({...fields,ownerAuthId:g.ownerAuthId,role:'ccr_dev_runtime',purpose:'CCR_RECORD',env:'SANDBOX',action:g.action,fields},{exp});
  const b=verifyBroker(token,g);
  return {...g,...fresh(b.exp*1000),verified:true,environment:'CST-DEV',client:{schema(name){if(name!=='ai_platform')throw Error('SCHEMA');return {rpc:async(name,p)=>{
   try{const b=verifyBroker(token,g);
    if(name==='ccr_capture_candidate'){if(b.action!=='CAPTURE')throw Error('RPC_ACTION');
     const r=p.p_record;if(['ownerId','companyId','projectId','consentId','policyVersion'].some(k=>r[k]!==b[k]))throw Error('RPC_SCOPE');
     return {data:await txAs('ccr_dev_runtime',b.ownerAuthId,async tx=>{sqlCalls++;return (await tx.query('select ai_platform.ccr_capture_candidate($1::jsonb,$2::timestamptz,$3,$4,$5::timestamptz) v',[JSON.stringify(r),p.p_event_issued_at,p.p_explicit_general,p.p_review_digest,p.p_valid_until])).rows[0].v},databaseClaim(b,'ccr_dev_runtime',b.fields,b.action)),error:null};
    }else if(name==='ccr_read_candidate'){if(b.action!=='READ')throw Error('RPC_ACTION');
     if(p.p_owner_id!==b.ownerId||p.p_company_id!==b.companyId||p.p_project_id!==b.projectId||p.p_consent_id!==b.consentId||p.p_policy_version!==b.policyVersion)throw Error('RPC_SCOPE');
     return {data:await txAs('ccr_dev_runtime',b.ownerAuthId,async tx=>{sqlCalls++;return (await tx.query('select ai_platform.ccr_read_candidate($1,$2,$3,$4,$5,$6,$7,$8::timestamptz) v',[p.p_event_id,p.p_owner_id,p.p_company_id,p.p_project_id,p.p_task_id,p.p_consent_id,p.p_policy_version,p.p_valid_until])).rows[0].v},databaseClaim(b,'ccr_dev_runtime',b.fields,b.action)),error:null};
    }throw Error('RPC_DENY');
   }catch{return {data:null,error:'SANDBOX_RPC_DENIED'}}
  }}}}};
 }
};
const pilot=createCcrOwnerPilot({environment:'CST-DEV',enabled:true,ports});
const server=createServer(async(req,res)=>{
 const respond=(status,body)=>{res.writeHead(status,{'content-type':'application/json','cache-control':'no-store'});res.end(JSON.stringify(body))};
 if(req.method!=='POST'||!['/capture','/read'].includes(req.url))return respond(404,{code:'NOT_FOUND'});
 try{
  const ctx=Object.freeze({authorization:req.headers.authorization,provider:req.headers['x-sandbox-provider']});
  try{verifyIdentity(ctx)}catch{return respond(401,{code:'DENIED'})}
  let body='',bytes=0;for await(const chunk of req){bytes+=chunk.length;if(bytes>4096)return respond(413,{code:'LIMIT'});body+=chunk}
  let s;try{s=JSON.parse(body)}catch{return respond(400,{code:'INVALID'})}
  const result=await pilot[req.url.slice(1)](ctx,s);
  return respond(['RECORDED_VERIFIED','ALREADY_RECORDED_VERIFIED','READ_VERIFIED'].includes(result.code)?200:403,result);
 }catch{return respond(403,{code:'DENIED'})}
});
await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve)});
const base='http://127.0.0.1:'+server.address().port;
async function call(route,s,headers=credential()){const r=await fetch(base+route,{method:'POST',headers:{'content-type':'application/json',...headers},body:JSON.stringify(s)});return {status:r.status,...await r.json()}}
try{
 const sport=fixtureEvent(),general=fixtureEvent('general'),noExplicit=fixtureEvent('general',{explicitGeneral:false});
 await test('HTTP authentication rejects missing, wrong issuer, wrong audience, expired and mismatched provider tokens',async()=>{
  const invalid=[{},credential(A,{iss:'other'}),credential(A,{aud:'other'}),credential(A,{exp:now()-1}),credential(A,{}, {sub:B.uuid}),credential(A,{}, {pinnedHubUserId:B.sub})];
  const tampered=credential();tampered.authorization=tampered.authorization.replace(/\.[^.]+$/,'.AAAA');invalid.push(tampered);
  for(const h of invalid)assert.equal((await call('/capture',sport,h)).status,401);
  assert.equal(sqlCalls,0);
 });
 await test('inactive owner, untrusted body claims and another owner denied over HTTP',async()=>{
  A.active=false;try{assert.equal((await call('/capture',sport)).status,401)}finally{A.active=true}
  assert.equal((await call('/capture',{...sport,ownerId:A.sub})).status,403);
  assert.equal((await call('/capture',sport,credential(B))).status,403);
  assert.equal(sqlCalls,0)
 });
 await test('GENERAL explicit only; reviewed synthetic event required',async()=>{
  assert.equal((await call('/capture',noExplicit)).status,403);
  const e=fixtureEvent('general');reviews.delete(e.eventId);assert.equal((await call('/capture',e)).status,403);
  const p=fixtureEvent('general');reviews.set(p.eventId,Object.freeze({...reviews.get(p.eventId),sensitive:true}));assert.equal((await call('/capture',p)).status,403);
  const r=await call('/capture',general);assert.equal(r.code,'RECORDED_VERIFIED');assert.equal(r.finalAck,false);
  assert.equal((await call('/read',general)).code,'READ_VERIFIED')
 });
 await test('project capture, simultaneous clients dedupe, no automatic job or ACK',async()=>{
  const out=await Promise.all(Array.from({length:8},()=>call('/capture',sport,credential())));
  assert.equal(out.filter(x=>x.code==='RECORDED_VERIFIED').length,1);
  assert.equal(out.filter(x=>x.code==='ALREADY_RECORDED_VERIFIED').length,7);
  assert(out.every(x=>x.receipt.recordId===out[0].receipt.recordId&&!x.automaticTaskCreation&&!x.automaticDispatch&&!x.finalAck));
  assert.equal((await call('/read',sport)).summary,'Synthetic sandbox question and answer.');
 });
 await test('other project, other owner, unknown event, job and stale event denied',async()=>{
  for(const s of [{...sport,projectId:'general'},{...sport,eventId:randomUUID()},fixtureEvent('sport',{intent:'INSTRUKSI_JOB'}),fixtureEvent('sport',{issuedAt:Date.now()-86401000})])assert.equal((await call('/capture',s)).status,403);
  assert.equal((await call('/read',sport,credential(B))).status,403);
 });
 await test('direct public roles cannot access CCR tables; no cross-owner readback',async()=>{
  for(const role of ['anon','authenticated','service_role'])await assert.rejects(txAs(role,A.uuid,tx=>tx.query('select * from ai_platform.ccr_conversation_records')),/permission denied/);
  await assert.rejects(txAs('ccr_dev_runtime',B.uuid,tx=>tx.query('select * from ai_platform.ccr_conversation_records')),/permission denied/);
 });
 await test('runtime broker cryptographically rejects wrong issuer, role, scope, expiry and audience',async()=>{
  const g={ownerId:A.sub,ownerAuthId:A.uuid,companyId:A.company,projectId:'sport',consentId:'g-sport',policyVersion:'v1',validUntil:Date.now()+45000};
  const claims={...g,role:'ccr_dev_runtime',purpose:'CCR_RECORD',env:'SANDBOX'};
  const exp=Math.floor(g.validUntil/1000);const before=sqlCalls;
  assert.equal(verifyBroker(issuer.issue(claims,{exp}),g).ownerAuthId,A.uuid);
  for(const t of [app.issue(claims,{exp}),issuer.issue({...claims,role:'service_role'},{exp}),issuer.issue({...claims,projectId:'general'},{exp}),issuer.issue(claims,{exp:now()-1}),issuer.issue(claims,{exp,aud:'wrong'}),issuer.issue({...claims,env:'PROD'},{exp})])assert.throws(()=>verifyBroker(t,g));
  assert.equal(sqlCalls,before);
 });
 await test('scoped lifecycle revoke hides record and blocks HTTP replay',async()=>{
  const fields={ownerId:A.sub,companyId:A.company,projectId:'sport',consentId:'g-sport'};
  const t=adminIssuer.check(adminIssuer.issue({sub:A.uuid,action:'REVOKE',fields,purpose:'CCR_LIFECYCLE',env:'SANDBOX'}));
  const result=await txAs('ccr_dev_lifecycle',t.sub,async tx=>(await tx.query('select ai_platform.ccr_lifecycle_candidate($1,$2,$3,$4,$5,$6::timestamptz) v',['REVOKE','g-sport',A.sub,A.company,'sport',new Date(Date.now()+30000).toISOString()])).rows[0].v,databaseClaim(t,'ccr_dev_lifecycle',t.fields,t.action));
  if(result.status==='applied')scopedGrants.get('sport').revoked_at=new Date().toISOString();
  assert.equal(result.status,'applied');assert.equal(result.scrubbed,1);
  assert.equal((await call('/read',sport)).status,403);assert.equal((await call('/capture',sport)).status,403);
 });
 await test('independent metadata and DB readback: 2 tables, 2 rows, revoked content erased',async()=>{
  await queue;
  const rows=(await db.query('select topic,summary,deleted_at from ai_platform.ccr_conversation_records order by topic')).rows;
  assert.equal(rows.length,2);assert.equal(rows[0].topic,'GENERAL');assert(rows[0].summary);assert.equal(rows[1].topic,'SPORT_CENTER');assert.equal(rows[1].summary,null);assert(rows[1].deleted_at);
  const tables=(await db.query("select table_name from information_schema.tables where table_schema='ai_platform' order by table_name")).rows;
  assert.deepEqual(tables.map(x=>x.table_name),['ccr_capture_grants','ccr_conversation_records']);
  assert(roleChecks>10);console.log('scoped role checks',roleChecks,'allowed capture/read RPC calls',sqlCalls);
 });
}finally{await new Promise(resolve=>server.close(resolve));await queue;await db.close()}
