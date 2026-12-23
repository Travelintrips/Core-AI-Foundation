import {test} from 'node:test';
import assert from 'node:assert/strict';
import {PGlite} from '@electric-sql/pglite';
import {readFileSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {createCcrScopeAuthority} from './ccrScopeAuthority.mjs';
import {createCcrPrivatePgBroker} from './ccrPrivatePgBroker.mjs';
import {createCcrOwnerPilot} from './ccrOwnerPilot.mjs';
import {consentEvidenceFresh} from './ccrRecordingService.mjs';
const sql=readFileSync(new URL('./exact-staging.sql',import.meta.url),'utf8');
const topics=['GENERAL','AI_TASK','AI_CORE','SPORT_CENTER','BIZPORTAL','TENANT'];
const now=Date.now(), ownerAuthId=randomUUID(), ownerId='fixture_owner';
const entries=topics.map((topic,n)=>({ownerAuthId,ownerId,companyId:'fixture_company',projectId:'fixture_'+topic,
 consentId:'fixture_grant_'+n,topic,policyVersion:'v1',approvalRef:'fixture_approval_'+n,optIn:topic!=='GENERAL',
 approvedAt:now-10000,expiresAt:now+600000}));
const identity=Object.freeze({environment:'CST-DEV',purpose:'CCR_OWNER_PILOT',source:'OFFICIAL_HUB_DEV_UI',identityNamespace:'AI_TASK_HUB',
 appVerified:true,providerVerified:true,canonicalMappingVerified:true,currentOwnerVerified:true,active:true,role:'super_admin',
 ownerId,ownerAuthId,hubUserId:ownerId,providerPinnedHubUserId:ownerId,verifiedAt:now,validUntil:now+55000});
const context=Object.freeze({fixture:true}),clock=Date.now;
const selector=(entry,action='CAPTURE')=>({ownerId,ownerAuthId,identityNamespace:'AI_TASK_HUB',projectId:entry.projectId,taskId:null,action});
let db, broker, authority,pilot;
let calls=[], runtimeContexts=new WeakMap();
const q=async(sql,args=[]) => (await db.query(sql,args)).rows;
async function reset(){await db.exec('RESET ROLE; RESET SESSION AUTHORIZATION; RESET request.jwt.claims;')}
async function role(l){await reset();await db.exec('SET SESSION AUTHORIZATION '+l);}
const pool=login=>({async connect(){await role(login);return {async query(s,p){calls.push(s);return db.query(s,p)},release(d){assert.equal(d,true)}}}});
const verifyIdentity=async c=>{if(c!==context)throw Error('untrusted fixture context');return identity};
const makeAuthority=(approvedScopes=entries,overrides={})=>createCcrScopeAuthority({environment:'CST-DEV',enabled:true,approvedScopes,
 currentPolicyVersion:'v1',verifyIdentity,getLifecycleClient:opaque=>broker(opaque,'lifecycle'),clock,...overrides});
async function lifecycle(action,e,override={}){
 await role('ccr_dev_lifecycle_broker');await db.exec('SET ROLE ccr_dev_lifecycle');
 const ccr={action,ownerId:e.ownerId,companyId:e.companyId,projectId:e.projectId,consentId:e.consentId,
   ...(action==='ISSUE'?{topic:e.topic,policyVersion:e.policyVersion,approvalRef:e.approvalRef,optIn:e.optIn,expiresAt:e.expiresAt}:{})};
 await q("SELECT set_config('request.jwt.claims',$1,false)",[JSON.stringify({sub:e.ownerAuthId,role:'ccr_dev_lifecycle',env:'CST-DEV',purpose:'CCR_SCOPED_V1',iat:now/1000,exp:now/1000+55,ccr,...override})]);
 const end=new Date(now+55000).toISOString();
 const r=action==='ISSUE'?await q('SELECT ai_platform.ccr_issue_grant_candidate($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) AS r',
 [e.consentId,e.ownerId,e.companyId,e.projectId,e.topic,e.policyVersion,e.approvalRef,e.optIn,new Date(e.expiresAt).toISOString(),end]):
 await q('SELECT ai_platform.ccr_lifecycle_candidate($1,$2,$3,$4,$5,$6) AS r',[action,e.consentId,e.ownerId,e.companyId,e.projectId,end]);
 await reset();return r[0].r;
}
test('no approved mapping / disabled / duplicate scope / duplicate consent / invalid opt-in fails closed',async()=>{
 for(const a of [makeAuthority([]),makeAuthority(entries,{enabled:false}),makeAuthority(entries,{environment:'PROD'}),makeAuthority([...entries,entries[0]]),makeAuthority([...entries,{...entries[0],projectId:'other'}]),makeAuthority([{...entries[1],optIn:false}])])await assert.rejects(a.resolveScope(context,selector(entries[0])));
});
test('observation evidence is fresh and never falls back to old timestamp when invalid',()=>{
 assert.equal(consentEvidenceFresh({consentObservedAt:now,consentExpiresAt:now+1},now),true);
 assert.equal(consentEvidenceFresh({consentObservedAt:now-60001,consentGrantedAt:now-1,consentExpiresAt:now+1},now),false);
 assert.equal(consentEvidenceFresh({consentObservedAt:now+1,consentExpiresAt:now+3},now),false);
});
test('exact migrated SQL + scope authority + broker + owner pilot: six categories and negative cases',async()=>{
 db=new PGlite();
 try{
 await db.exec("CREATE ROLE managed_executor NOLOGIN CREATEROLE BYPASSRLS; CREATE ROLE auth_owner NOLOGIN; CREATE ROLE anon NOLOGIN; CREATE ROLE authenticated NOLOGIN; CREATE ROLE service_role NOLOGIN; CREATE ROLE authenticator NOLOGIN; CREATE SCHEMA ai_platform AUTHORIZATION managed_executor; CREATE SCHEMA auth AUTHORIZATION auth_owner; SET ROLE auth_owner; CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$SELECT NULL::uuid$$; RESET ROLE; SET SESSION AUTHORIZATION managed_executor;");
 await db.exec(sql);
 await db.exec('RESET SESSION AUTHORIZATION; CREATE ROLE ccr_dev_capture_broker NOLOGIN; CREATE ROLE ccr_dev_lifecycle_broker NOLOGIN; GRANT ccr_dev_runtime TO ccr_dev_capture_broker WITH ADMIN FALSE, INHERIT FALSE, SET TRUE; GRANT ccr_dev_lifecycle TO ccr_dev_lifecycle_broker WITH ADMIN FALSE, INHERIT FALSE, SET TRUE;');
 authority=makeAuthority();
 broker=createCcrPrivatePgBroker({environment:'CST-DEV',enabled:true,runtimePool:pool('ccr_dev_capture_broker'),lifecyclePool:pool('ccr_dev_lifecycle_broker'),clock,
  verifyScopedRequest:async(opaque,req)=>{
   if(req.lane==='lifecycle')return authority.verifyGrantReadbackRequest(opaque,req);
   const c=runtimeContexts.get(opaque);if(!c||req.action!==c.action)throw Error('fixture runtime claim rejected');
   const {ownerAuthId:sub,role,purpose,validUntil,...fields}=c;
   return {verified:true,identityVerified:true,scopeVerified:true,policyVerified:true,summaryReviewVerified:true,
    claims:{sub,role,env:'CST-DEV',purpose:'CCR_SCOPED_V1',iat:now/1000,exp:validUntil/1000,ccr:fields}};
  }});
 await assert.rejects(authority.resolveScope(context,selector(entries[0]))); // approved manifest alone does not issue a grant
 for(const e of entries)assert.equal((await lifecycle('ISSUE',e)).status,'issued');
 for(const e of entries){
  const a=await authority.resolveScope(context,selector(e));
  assert.equal(a.topic,e.topic);assert.equal(a.consentId,e.consentId);assert.ok(a.consentObservedAt>=now);
  assert.equal(Object.hasOwn(a,'consentGrantedAt'),false);assert.equal(a.projectOptIn,e.optIn);
 }
 // Existing grant must match exact approved scope, policy, topic, approval ref and validity.
 for(const replacement of [{approvalRef:'wrong_approval'},{companyId:'wrong_company'},{expiresAt:entries[1].expiresAt-1000},{topic:'AI_CORE'}]){
  authority=makeAuthority(entries.map((e,n)=>n===1?{...e,...replacement}:e));
  await assert.rejects(authority.resolveScope(context,selector(entries[1])));
 }
 authority=makeAuthority(entries);
 // No raw caller lifecycle request can mint scope proof.
 const wrong=await broker({},'lifecycle').schema('ai_platform').rpc('ccr_lifecycle_readback_candidate',{
   p_consent:entries[0].consentId,p_owner:ownerId,p_company:entries[0].companyId,p_project:entries[0].projectId,p_valid_until:new Date(now+55000).toISOString()});
 assert.ok(wrong.error);
 await assert.rejects(authority.resolveScope(context,{...selector(entries[0]),ownerAuthId:randomUUID()}));
 await assert.rejects(authority.resolveScope(context,{...selector(entries[0]),projectId:'unknown'}));
 await assert.rejects(authority.resolveScope(context,{...selector(entries[0]),taskId:'199'}));
 // Independent event/review are synthetic test fixtures, not production authority.
 const events=new Map();let privacy=false;
 pilot=createCcrOwnerPilot({environment:'CST-DEV',enabled:true,clock,ports:{
   verifyIdentity,resolveScope:authority.resolveScope,
   resolveEvent:async(_,s)=>{const e=events.get(s.eventId);if(!e||e.projectId!==s.projectId)throw Error('fixture event mismatch');
    return {...s,...e,identityNamespace:'AI_TASK_HUB',source:'OFFICIAL_HUB_DEV_UI',verified:true,issuedAt:now-1000,verifiedAt:now,validUntil:now+55000,intentVerified:true,intent:'Q&A',recommendation:'RECORD_CANDIDATE'}},
   reviewSummary:async(_,s)=>({...s,verified:true,independentReview:true,sensitive:privacy,untrusted:false,risk:'BENIGN',verifiedAt:now,validUntil:now+55000}),
   openScopedClient:async(_,c)=>{const opaque=Object.freeze({});runtimeContexts.set(opaque,c);
    return {...c,verified:true,environment:'CST-DEV',verifiedAt:now,client:broker(opaque,'runtime')}}
 }});
 function event(e,explicit=true){const eventId=randomUUID(),s={eventId,projectId:e.projectId,taskId:null};events.set(eventId,{eventId,projectId:e.projectId,taskId:null,topic:e.topic,summary:'Synthetic approved '+e.topic,explicitGeneral:explicit&&e.topic==='GENERAL',projectOptIn:e.optIn});return s}
 const saved=[];
 for(const e of entries){
  const s=event(e);const result=await pilot.capture(context,s);assert.equal(result.code,'RECORDED_VERIFIED',e.topic+': '+JSON.stringify(result));assert.equal(result.automaticTaskCreation,false);assert.equal(result.automaticDispatch,false);assert.equal(result.finalAck,false);
  assert.equal((await pilot.read(context,s)).topic,e.topic);assert.equal((await pilot.capture(context,s)).code,'ALREADY_RECORDED_VERIFIED');saved.push(s);
 }
 assert.notEqual((await pilot.capture(context,event(entries[0],false))).code,'RECORDED_VERIFIED');
 privacy=true;assert.notEqual((await pilot.capture(context,event(entries[1]))).code,'RECORDED_VERIFIED');privacy=false;
 assert.notEqual((await pilot.read(context,{...saved[1],projectId:entries[2].projectId})).code,'READ_VERIFIED');
 assert.equal((await lifecycle('REVOKE',entries[3])).status,'applied');
 await assert.rejects(authority.resolveScope(context,selector(entries[3])));
 assert.notEqual((await pilot.read(context,saved[3])).code,'READ_VERIFIED');
 await reset();await db.exec('SET SESSION AUTHORIZATION managed_executor');const rows=await q('SELECT topic,summary FROM ai_platform.ccr_conversation_records ORDER BY topic');
 assert.equal(rows.length,6);assert.equal(rows.find(x=>x.topic==='SPORT_CENTER').summary,null);
 assert.equal(calls.filter(x=>x==='BEGIN ISOLATION LEVEL READ COMMITTED').length,calls.filter(x=>x==='COMMIT').length);
 console.log('SIX_CATEGORIES_CAPTURE_READ_RETRY_PASS; GENERAL_EXPLICIT, PROJECT_OPT_IN, CROSS_SCOPE, PRIVATE, REVOKE_PASS; EXACT_SQL; NO_TASK_DISPATCH');
 }finally{if(db)await db.close()}
});
