import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createCcrOwnerPilot} from './ccrOwnerPilot.mjs';
import {summaryDigest} from './ccrRecordingService.mjs';
import {PGlite} from '@electric-sql/pglite';
import {readFile,readdir} from 'node:fs/promises';
const ownerAuthId='11111111-1111-4111-8111-111111111111';
const scope={ownerId:'hub-owner-7',ownerAuthId,companyId:'co1',projectId:'sport',consentId:'grant-1',policyVersion:'v1'};
const selectors={eventId:'33333333-3333-4333-8333-333333333333',projectId:'sport',taskId:null};
const serverContext=Object.freeze({});
const summary='Synthetic pilot summary.';
const eventIssuedAt=Date.now()-1000, grantedAt=Date.now()-100000, consentExpiry=Date.now()+86400000;
const fresh=()=>({verifiedAt:Date.now(),validUntil:Date.now()+45000});
const identity=()=>({...fresh(),environment:'CST-DEV',purpose:'CCR_OWNER_PILOT',source:'OFFICIAL_HUB_DEV_UI',identityNamespace:'AI_TASK_HUB',
 appVerified:true,providerVerified:true,canonicalMappingVerified:true,currentOwnerVerified:true,active:true,role:'super_admin',hubUserId:'hub-owner-7',providerPinnedHubUserId:'hub-owner-7',ownerId:'hub-owner-7',ownerAuthId});
const scopeEvidence=()=>({...fresh(),...scope,taskId:null,topic:'SPORT_CENTER',verified:true,active:true,scopeVerified:true,identityNamespace:'AI_TASK_HUB',purpose:'CCR_RECORD',
 consentScopeVerified:true,policyEnabled:true,consentRevoked:false,privacyExcluded:false,consentGrantedAt:grantedAt,consentExpiresAt:consentExpiry,
 readGrant:true,recordGrant:true,projectOptIn:true});
const eventEvidence=()=>({...fresh(),...scope,...selectors,verified:true,source:'OFFICIAL_HUB_DEV_UI',identityNamespace:'AI_TASK_HUB',topic:'SPORT_CENTER',issuedAt:eventIssuedAt,
 intentVerified:true,intent:'Q&A',recommendation:'ANSWER_ONLY',summary,explicitGeneral:false});
const reviewEvidence=()=>({...fresh(),...scope,eventId:selectors.eventId,verified:true,independentReview:true,sensitive:false,untrusted:false,risk:'BENIGN',reviewDigest:summaryDigest(summary)});
function fixture(over={}){
 let sql=0,brokers=0,identities=0;
 const ports={
 verifyIdentity:async c=>{identities++;assert.equal(c,serverContext);return identity()},
 resolveScope:async()=>scopeEvidence(),resolveEvent:async()=>eventEvidence(),reviewSummary:async()=>reviewEvidence(),
 openScopedClient:async(_c,g)=>{brokers++;return {...fresh(),...g,verified:true,environment:'CST-DEV',client:{schema:()=>({rpc:async()=>{sql++;return {data:null,error:'fixture'}}})}}},
 ...over};
 return {ports,counts:()=>({sql,brokers,identities}),make:(opts={})=>createCcrOwnerPilot({environment:'CST-DEV',enabled:true,ports,...opts})}
}
await test('default OFF, PROD, missing port never authenticate',async()=>{
 const f=fixture();for(const o of [{enabled:false},{environment:'PROD'},{ports:{}}])assert.equal((await f.make(o).capture(serverContext,selectors)).code,'DISABLED');assert.equal(f.counts().identities,0)
});
await test('request cannot supply identities, GPT binding, credentials or summary',async()=>{
 const f=fixture();for(const k of ['ownerId','ownerAuthId','companyId','conversationId','gptId','token','summary'])assert.equal((await f.make().capture(serverContext,{...selectors,[k]:'forged'})).code,'DENY_INPUT');assert.equal(f.counts().identities,0)
});
for(const [name,patch] of Object.entries({inactive:{active:false},nonowner:{role:'operator'},unverified:{providerVerified:false},emailOnly:{canonicalMappingVerified:false},mismatch:{providerPinnedHubUserId:'hub-owner-8'},fakeUuid:{ownerAuthId:'7'},wrongPurpose:{purpose:'B00106_RECOVERY'},stale:{validUntil:1},otherUi:{source:'CHATGPT'},coreNamespace:{identityNamespace:'AI_CORE'},coreRole:{role:'owner'},numericHubId:{hubUserId:7,providerPinnedHubUserId:7},legacyInternalId:{hubUserId:undefined,internalUserId:7}})){
 await test('identity deny '+name,async()=>{const f=fixture({verifyIdentity:async()=>({...identity(),...patch})});assert.equal((await f.make().capture(serverContext,selectors)).code,'DENY_AUTHORITY');assert.equal(f.counts().sql,0)})
}
for(const [name,patch] of Object.entries({crossProject:{projectId:'tenant'},crossOwner:{ownerId:'8'},crossSubject:{ownerAuthId:'22222222-2222-4222-8222-222222222222'},revoked:{consentRevoked:true},disabledPolicy:{policyEnabled:false},private:{privacyExcluded:true},noWrite:{recordGrant:false},noRead:{readGrant:false},noOptIn:{projectOptIn:false},unverifiedScope:{scopeVerified:false},crossNamespace:{identityNamespace:'AI_CORE'},wrongTask:{taskId:'199'}})){
 await test('scope deny '+name,async()=>{const f=fixture({resolveScope:async()=>({...scopeEvidence(),...patch})});assert.notEqual((await f.make().capture(serverContext,selectors)).code,'RECORDED_VERIFIED');assert.equal(f.counts().brokers,0)})
}
for(const [name,patch] of Object.entries({job:{intent:'INSTRUKSI_JOB'},unsafe:{recommendation:'EXECUTE'},unreviewed:{intentVerified:false},stale:{issuedAt:1},crossNamespace:{identityNamespace:'AI_CORE'},wrongEvent:{eventId:'44444444-4444-4444-8444-444444444444'},wrongProject:{projectId:'tenant'},oversized:{summary:'x'.repeat(501)}})){
 await test('event deny '+name,async()=>{const f=fixture({resolveEvent:async()=>({...eventEvidence(),...patch})});await f.make().capture(serverContext,selectors);assert.equal(f.counts().brokers,0)})
}
for(const [name,patch] of Object.entries({sensitive:{sensitive:true},untrusted:{untrusted:true},noIndependent:{independentReview:false},wrongDigest:{reviewDigest:'0'.repeat(64)},wrongScope:{companyId:'co2'}})){
 await test('review deny '+name,async()=>{const f=fixture({reviewSummary:async()=>({...reviewEvidence(),...patch})});await f.make().capture(serverContext,selectors);assert.equal(f.counts().brokers,0)})
}
await test('general requires explicit record request independently',async()=>{const f=fixture({resolveScope:async()=>({...scopeEvidence(),topic:'GENERAL'}),resolveEvent:async()=>({...eventEvidence(),topic:'GENERAL',explicitGeneral:false})});await f.make().capture(serverContext,selectors);assert.equal(f.counts().brokers,0)});
for(const [name,patch] of Object.entries({admin:{role:'service_role'},wrongIssuerEnv:{environment:'PROD'},wrongSubject:{ownerAuthId:'22222222-2222-4222-8222-222222222222'},wrongScope:{companyId:'co2'},overlong:{validUntil:Date.now()+120000}})){
 await test('broker deny '+name,async()=>{let sql=0;const f=fixture({openScopedClient:async(_c,g)=>({...fresh(),...g,verified:true,environment:'CST-DEV',...patch,client:{schema:()=>({rpc:async()=>{sql++}})}})});await f.make().capture(serverContext,selectors);assert.equal(sql,0)})
}
await test('identity change midflight and event mutation deny before SQL',async()=>{
 let n=0;const f=fixture({verifyIdentity:async()=>({...identity(),...(++n>1?{active:false}:{})})});await f.make().capture(serverContext,selectors);assert.equal(f.counts().brokers,0);
 let m=0;const g=fixture({resolveEvent:async()=>({...eventEvidence(),summary:++m>1?'Changed summary.':summary})});await g.make().capture(serverContext,selectors);assert.equal(g.counts().sql,0)
});
await test('real isolated PG17: verified pilot fixture -> authority -> adapter -> capture/read/retry with no job',async()=>{
 const db=new PGlite();try{
 await db.exec(`CREATE ROLE anon NOLOGIN; CREATE ROLE authenticated NOLOGIN; CREATE ROLE service_role NOLOGIN;
 CREATE ROLE ccr_dev_runtime NOLOGIN NOINHERIT NOBYPASSRLS; CREATE ROLE ccr_dev_lifecycle NOLOGIN NOINHERIT NOBYPASSRLS;
 CREATE SCHEMA ai_platform; CREATE SCHEMA auth;
 CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$SELECT NULLIF(current_setting('request.jwt.claim.sub',true),'')::uuid$$;
 GRANT USAGE ON SCHEMA auth,ai_platform TO ccr_dev_runtime,ccr_dev_lifecycle;
 GRANT EXECUTE ON FUNCTION auth.uid() TO ccr_dev_runtime,ccr_dev_lifecycle;`);
 for(const f of (await readdir(new URL('sql-fixtures/',import.meta.url))).sort())await db.exec(await readFile(new URL('sql-fixtures/'+f,import.meta.url),'utf8'));
 await db.query(`INSERT INTO ai_platform.ccr_capture_grants(consent_id,owner_auth_id,owner_id,company_id,project_id,topic,policy_version,record_allowed,read_allowed,project_opt_in,approval_ref,granted_at,expires_at)
 VALUES ('grant-1',$1,'hub-owner-7','co1','sport','SPORT_CENTER','v1',true,true,true,'synthetic-pilot',now()-interval '1 minute',now()+interval '2 days')`,[ownerAuthId]);
 await db.query(`INSERT INTO ai_platform.ccr_capture_grants(consent_id,owner_auth_id,owner_id,company_id,project_id,topic,policy_version,record_allowed,read_allowed,project_opt_in,approval_ref,granted_at,expires_at)
 VALUES ('grant-general',$1,'hub-owner-7','co1','general','GENERAL','v1',true,true,false,'synthetic-general',now()-interval '1 minute',now()+interval '2 days')`,[ownerAuthId]);
 await db.query("select set_config('request.jwt.claim.sub',$1,false)",[ownerAuthId]);await db.exec('SET ROLE ccr_dev_runtime');
 let calls=[];const f=fixture({openScopedClient:async(_c,g)=>({...fresh(),...g,verified:true,environment:'CST-DEV',client:{schema:()=>({rpc:async(name,p)=>{
 calls.push(name);try{
 const t=Math.floor(Date.now()/1000);const {ownerAuthId,validUntil,purpose,role,...fields}=g;
 await db.query("select set_config('request.jwt.claims',$1,false)",[JSON.stringify({sub:ownerAuthId,role,env:'CST-DEV',purpose:'CCR_SCOPED_V1',iat:t,exp:Math.floor(validUntil/1000),ccr:fields})]);
 const args=name==='ccr_capture_candidate'?[JSON.stringify(p.p_record),p.p_event_issued_at,p.p_explicit_general,p.p_review_digest,p.p_valid_until]:[p.p_event_id,p.p_owner_id,p.p_company_id,p.p_project_id,p.p_task_id,p.p_consent_id,p.p_policy_version,p.p_valid_until];
 const q=name==='ccr_capture_candidate'?'select ai_platform.ccr_capture_candidate($1::jsonb,$2::timestamptz,$3,$4,$5::timestamptz) v':'select ai_platform.ccr_read_candidate($1,$2,$3,$4,$5,$6,$7,$8::timestamptz) v';
 return {data:(await db.query(q,args)).rows[0].v,error:null}}catch(error){return {data:null,error}}}})}})});
 const svc=f.make();const a=await svc.capture(serverContext,selectors);assert.equal(a.code,'RECORDED_VERIFIED');assert.equal(a.finalAck,false);assert.equal(a.automaticTaskCreation,false);assert.equal(a.automaticDispatch,false);
 const b=await svc.capture(serverContext,selectors);assert.equal(b.code,'ALREADY_RECORDED_VERIFIED');assert.deepEqual(b.receipt,a.receipt);
 const c=await svc.read(serverContext,selectors);assert.equal(c.code,'READ_VERIFIED');assert.equal(c.summary,summary);
 assert.deepEqual(calls,['ccr_capture_candidate','ccr_read_candidate','ccr_capture_candidate','ccr_read_candidate','ccr_read_candidate']);
 const gs={eventId:'44444444-4444-4444-8444-444444444444',projectId:'general',taskId:null};
 const gp={...scope,projectId:'general',consentId:'grant-general'};
 let explicit=false;
 const general=fixture({openScopedClient:f.ports.openScopedClient,
   resolveScope:async()=>({...scopeEvidence(),...gp,topic:'GENERAL',projectOptIn:false}),
   resolveEvent:async()=>({...eventEvidence(),...gp,...gs,topic:'GENERAL',explicitGeneral:explicit}),
   reviewSummary:async()=>({...reviewEvidence(),...gp,eventId:gs.eventId})}).make();
 const denied=await general.capture(serverContext,gs);assert.notEqual(denied.code,'RECORDED_VERIFIED');assert.equal(calls.length,5);
 explicit=true;const generalReceipt=await general.capture(serverContext,gs);assert.equal(generalReceipt.code,'RECORDED_VERIFIED');assert.equal(generalReceipt.finalAck,false);
 assert.equal((await general.read(serverContext,gs)).code,'READ_VERIFIED');
 await db.exec('RESET ROLE');assert.equal((await db.query('select count(*)::int n from ai_platform.ccr_conversation_records')).rows[0].n,2);
 }finally{await db.close()}
});
