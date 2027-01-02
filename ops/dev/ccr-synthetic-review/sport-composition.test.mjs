import {test} from 'node:test';
import assert from 'node:assert/strict';
import {PGlite} from '@electric-sql/pglite';
import {readFileSync} from 'node:fs';
import {randomUUID,generateKeyPairSync,sign,createHmac,timingSafeEqual} from 'node:crypto';
import {createCcrSportPilotComposition} from './ccrSportPilotComposition.mjs';
import {summaryDigest} from './ccrRecordingService.mjs';
import {createCcrHubIdentityVerifier} from './test-fixtures/ccr-hub-identity-core.mjs';
import {trustedGoogleDevProfilePin,profileMatchesTrustedGoogleDevPin} from './test-fixtures/google-dev-profile-match.ts';
import {recentGoogleOAuthEvidenceAt} from './test-fixtures/vps-storage-google-session.ts';
const sql=readFileSync(new URL('./exact-staging.sql',import.meta.url),'utf8');
const clock=Date.now, now=clock(),sec=Math.floor(now/1000);
const ownerAuthId=randomUUID(),sessionId=randomUUID(),ownerId='synthetic_owner',email='fixture@example.invalid';
const a=Object.freeze({ownerId,ownerAuthId,companyId:'5',projectId:'CCR_SPORT_CENTER_DEV_PILOT',testDataOnly:true,consentId:'synthetic_consent',
 topic:'SPORT_CENTER',policyVersion:'v1',approvalRef:'synthetic_approval',optIn:true,approvedAt:now-10000,expiresAt:now+600000});
const app={id:ownerId,email,role:'super_admin',companyId:null,authSource:'supabase_google_identity',authSupabaseId:ownerAuthId,authVerifiedAt:now-1000,iat:sec-1,exp:sec+360};
const provider={iss:'https://fixture.example.invalid/auth/v1',aud:'authenticated',role:'authenticated',sub:ownerAuthId,session_id:sessionId,iat:sec-1,exp:sec+360,amr:[{method:'oauth',timestamp:sec-1}]};
const user={id:ownerAuthId,email,email_confirmed_at:new Date(now-2000).toISOString(),app_metadata:{provider:'google',providers:['google'],ai_task_user_id:ownerId,ai_task_role:'super_admin',ai_task_company_id:'@NULL@'},identities:[{provider:'google',last_sign_in_at:new Date(now-1000).toISOString()}]};
const row={id:ownerId,email,role:'super_admin',companyId:null,isActive:true,loginStatus:'active'};
const b64=x=>Buffer.from(JSON.stringify(x)).toString('base64url');
const token=(payload,key)=>{const m=b64({alg:'HS256',typ:'JWT'})+'.'+b64(payload);return m+'.'+createHmac('sha256',key).update(m).digest('base64url')};
function check(raw,key){const [h,p,s]=raw.split('.'),expected=Buffer.from(createHmac('sha256',key).update(h+'.'+p).digest('base64url')),got=Buffer.from(s);if(expected.length!==got.length||!timingSafeEqual(expected,got))throw Error('fixture signature');return JSON.parse(Buffer.from(p,'base64url'))}
const context=Object.freeze({hubToken:token(app,'fixture-app-key'),providerToken:token(provider,'fixture-provider-key')});
let active=true,identityChecks=0;
const verifyIdentity=createCcrHubIdentityVerifier({environment:'CST-DEV',enabled:true,clock,
 verifyHubToken:async t=>check(t,'fixture-app-key'),getVerifiedProviderUser:async t=>{check(t,'fixture-provider-key');return user},
 readPin:m=>trustedGoogleDevProfilePin(m,['super_admin','company_admin']),matchesPin:profileMatchesTrustedGoogleDevPin,recentGoogleEvidence:recentGoogleOAuthEvidenceAt,
 readCurrentOwner:async(id,e)=>{assert.equal(id,ownerId);assert.equal(e,email);return [row]},hasActiveSession:async(id,s)=>{identityChecks++;return active&&id===ownerAuthId&&s===sessionId}});
const eventKeys=generateKeyPairSync('ed25519'),reviewKeys=generateKeyPairSync('ed25519'),wrongKeys=generateKeyPairSync('ed25519');
const pub=k=>k.publicKey.export({format:'pem',type:'spki'});
const events=new Map(),reviews=new Map();
function envelope(kind,input,k){
 const payload={environment:'CST-DEV',audience:'CCR_SPORT_PILOT_V1',kind,verifiedAt:now,validUntil:now+55000,...input};
 const bytes=Buffer.from(JSON.stringify(payload));
 return Object.freeze({payload:bytes.toString('base64url'),signature:sign(null,Buffer.concat([Buffer.from('CCR_SPORT_PILOT_V1:'+kind+':'),bytes]),k.privateKey).toString('base64url')});
}
const select=(over={},reviewOver={},eventSigner=eventKeys,reviewSigner=reviewKeys)=>{
 const s={projectId:a.projectId,taskId:null,eventId:randomUUID()};
 const common={...s,ownerId:a.ownerId,ownerAuthId:a.ownerAuthId,companyId:a.companyId,consentId:a.consentId,policyVersion:a.policyVersion,topic:a.topic};
 const e={...common,dataClass:'SYNTHETIC',issuedAt:now-1000,summary:'Synthetic question about court schedule.',intent:'Q&A',recommendation:'RECORD_CANDIDATE',explicitGeneral:false,...over};
 const r={...common,dataClass:'SYNTHETIC',reviewDigest:summaryDigest(e.summary),independentReview:true,sensitive:false,untrusted:false,risk:'BENIGN',...reviewOver};
 events.set(s.eventId,envelope('EVENT',e,eventSigner));reviews.set(s.eventId,envelope('REVIEW',r,reviewSigner));
 return s;
};
let db, runtimeCheckouts=0,lifecycleCheckouts=0;
const reset=async()=>db.exec('RESET ROLE; RESET SESSION AUTHORIZATION; RESET request.jwt.claims;');
const pool=login=>({async connect(){await reset();await db.exec('SET SESSION AUTHORIZATION '+login);if(login==='ccr_dev_capture_broker')runtimeCheckouts++;else lifecycleCheckouts++;
 return {query:(s,p)=>db.query(s,p),release(d){assert.equal(d,true)}}}});
const runtimePool=pool('ccr_dev_capture_broker'),lifecyclePool=pool('ccr_dev_lifecycle_broker');
const make=(over={})=>createCcrSportPilotComposition({environment:'CST-DEV',enabled:true,approvedScopes:[a],currentPolicyVersion:'v1',verifyIdentity,
 readSignedEvent:async(_,s)=>events.get(s.eventId),readSignedReview:async(_,s)=>reviews.get(s.eventId),
 eventPublicKey:pub(eventKeys),reviewPublicKey:pub(reviewKeys),runtimePool,lifecyclePool,clock,...over});
async function adminFixture(action){
 await reset();await db.exec('SET SESSION AUTHORIZATION ccr_dev_lifecycle_broker; SET ROLE ccr_dev_lifecycle');
 const ccr={action,ownerId:a.ownerId,companyId:a.companyId,projectId:a.projectId,consentId:a.consentId,
   ...(action==='ISSUE'?{topic:a.topic,policyVersion:a.policyVersion,approvalRef:a.approvalRef,optIn:a.optIn,expiresAt:a.expiresAt}:{})};
 await db.query("SELECT set_config('request.jwt.claims',$1,false)",[JSON.stringify({sub:a.ownerAuthId,role:'ccr_dev_lifecycle',env:'CST-DEV',purpose:'CCR_SCOPED_V1',iat:now/1000,exp:now/1000+55,ccr})]);
 const until=new Date(now+55000).toISOString();
 const r=action==='ISSUE'?await db.query('SELECT ai_platform.ccr_issue_grant_candidate($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) AS r',
 [a.consentId,a.ownerId,a.companyId,a.projectId,a.topic,a.policyVersion,a.approvalRef,a.optIn,new Date(a.expiresAt).toISOString(),until]):
 await db.query('SELECT ai_platform.ccr_lifecycle_candidate($1,$2,$3,$4,$5,$6) AS r',[action,a.consentId,a.ownerId,a.companyId,a.projectId,until]);
 await reset();return r.rows[0].r;
}
test('one-scope composition denies off/PROD/no approval/wrong topic/shared keys/shared pool before any checkout',async()=>{
 for(const over of [{enabled:false},{environment:'PROD'},{approvedScopes:[]},{approvedScopes:[a,a]},{approvedScopes:[{...a,topic:'GENERAL'}]},{approvedScopes:[{...a,companyId:'999'}]},{approvedScopes:[{...a,projectId:'OTHER'}]},{approvedScopes:[{...a,testDataOnly:false}]},{approvedScopes:[{...a,testDataOnly:undefined}]},{eventPublicKey:pub(reviewKeys)},{runtimePool:lifecyclePool}]){
  const p=make(over);assert.equal((await p.capture(context,select())).code,'DISABLED');
 }
 assert.equal(runtimeCheckouts+lifecycleCheckouts,0);
});
test('exact SQL + official identity code + signed evidence + private composition; Sport Center only',async t=>{
 db=new PGlite();
 try{
 await db.exec("CREATE ROLE managed_executor NOLOGIN CREATEROLE BYPASSRLS; CREATE ROLE auth_owner NOLOGIN; CREATE ROLE anon NOLOGIN; CREATE ROLE authenticated NOLOGIN; CREATE ROLE service_role NOLOGIN; CREATE ROLE authenticator NOLOGIN; CREATE SCHEMA ai_platform AUTHORIZATION managed_executor; CREATE SCHEMA auth AUTHORIZATION auth_owner; SET ROLE auth_owner; CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$SELECT NULL::uuid$$; RESET ROLE; SET SESSION AUTHORIZATION managed_executor;");
 await db.exec(sql);
 await db.exec('RESET SESSION AUTHORIZATION; CREATE ROLE ccr_dev_capture_broker NOLOGIN; CREATE ROLE ccr_dev_lifecycle_broker NOLOGIN; GRANT ccr_dev_runtime TO ccr_dev_capture_broker WITH ADMIN FALSE, INHERIT FALSE, SET TRUE; GRANT ccr_dev_lifecycle TO ccr_dev_lifecycle_broker WITH ADMIN FALSE, INHERIT FALSE, SET TRUE;');
 const p=make(),s=select();
 const positive=x=>['RECORDED_VERIFIED','ALREADY_RECORDED_VERIFIED','READ_VERIFIED'].includes(x.code);
 await t.test('approved list alone does not grant; no runtime checkout',async()=>{
  assert.equal(positive(await p.capture(context,s)),false);assert.equal(runtimeCheckouts,0);
 });
 assert.equal((await adminFixture('ISSUE')).status,'issued'); // isolated fixture, not exposed by composition.
 await t.test('wrong project, General and task association denied before runtime',async()=>{
  for(const q of [{...s,projectId:'general'},{...s,projectId:'other'},{...s,taskId:'199'}])assert.equal((await p.capture(context,q)).code,'DENY_SCOPE');
  assert.equal(runtimeCheckouts,0);
 });
 await t.test('unapproved or tampered event/review, stale evidence, private or unsafe summary denied',async()=>{
  const cases=[select({dataClass:'REAL'}),select({dataClass:undefined}),select({}, {dataClass:'REAL'}),select({}, {dataClass:undefined}),select({}, {},wrongKeys),select({}, {},eventKeys,wrongKeys),select({ownerAuthId:randomUUID()}),select({topic:'GENERAL'}),select({recommendation:'DISPATCH'}),select({verifiedAt:now-60001,validUntil:now-1}),select({}, {sensitive:true}),select({}, {untrusted:true}),select({}, {independentReview:false}),select({}, {reviewDigest:'a'.repeat(64)}),select({}, {consentId:'wrong'})];
  const missing=select();reviews.delete(missing.eventId);cases.push(missing);
  for(const q of cases)assert.equal(positive(await p.capture(context,q)),false);
  assert.equal(runtimeCheckouts,0);
 });
 await t.test('verified capture, readback and dedupe; no job dispatch or ACK',async()=>{
  const result=await p.capture(context,s);
  assert.equal(result.code,'RECORDED_VERIFIED',JSON.stringify(result));
  assert.equal(result.automaticTaskCreation,false);assert.equal(result.automaticDispatch,false);assert.equal(result.finalAck,false);
  const read=await p.read(context,s);assert.equal(read.code,'READ_VERIFIED',JSON.stringify(read));assert.equal(read.topic,'SPORT_CENTER');
  assert.equal((await p.capture(context,s)).code,'ALREADY_RECORDED_VERIFIED');
 });
 await t.test('current identity revoked and forged Hub token denied',async()=>{
  const c=runtimeCheckouts;active=false;assert.equal(positive(await p.read(context,s)),false);active=true;
  assert.equal(positive(await p.capture({...context,hubToken:token(app,'wrong-key')},select())),false);assert.equal(runtimeCheckouts,c);
 });
 await t.test('grant revoke scrubs row, later read/capture denied',async()=>{
  const c=runtimeCheckouts;assert.equal((await adminFixture('REVOKE')).status,'applied');
  assert.equal(positive(await p.read(context,s)),false);assert.equal(positive(await p.capture(context,select())),false);assert.equal(runtimeCheckouts,c);
  await reset();await db.exec('SET SESSION AUTHORIZATION managed_executor');
  const rows=(await db.query('SELECT topic,summary FROM ai_platform.ccr_conversation_records')).rows;
  assert.deepEqual(rows,[{topic:'SPORT_CENTER',summary:null}]);
  assert.ok(identityChecks>6);console.log('SPORT_COMPOSITION_PASS',JSON.stringify({runtimeCheckouts,lifecycleCheckouts,identityChecks,records:rows.length,summaryScrubbed:true}));
 });
 }finally{if(db)await db.close()}
});
