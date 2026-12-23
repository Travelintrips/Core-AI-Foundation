import {test} from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import {setTimeout as sleep} from 'node:timers/promises';
import {readFileSync} from 'node:fs';
import {randomUUID,generateKeyPairSync,sign,createHmac,timingSafeEqual,createHash} from 'node:crypto';
import {createCcrSportPilotComposition} from '../ccrSportPilotComposition.mjs';
import {summaryDigest} from '../ccrRecordingService.mjs';
import {createCcrHubIdentityVerifier} from '../test-fixtures/ccr-hub-identity-core.mjs';
import {trustedGoogleDevProfilePin,profileMatchesTrustedGoogleDevPin} from '../test-fixtures/google-dev-profile-match.ts';
import {recentGoogleOAuthEvidenceAt} from '../test-fixtures/vps-storage-google-session.ts';
const sql=readFileSync(new URL('../exact-staging.sql',import.meta.url),'utf8');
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
// Explicit loopback-only disposable test server, never a configured production URL.
const fixtureId=process.env.CCR_NATIVE_PROBE_ID, password=process.env.CCR_NATIVE_PASSWORD;
const port=Number(process.env.CCR_NATIVE_PORT);
if(!/^ccr_fixture_[a-f0-9]{24}$/.test(fixtureId||'')||!/^[a-f0-9]{64}$/.test(password||'')||
 !Number.isInteger(port)||port<1024||port>65535)throw Error('DISPOSABLE_NATIVE_FIXTURE_REQUIRED');
const local={host:'127.0.0.1',port,password,database:'postgres',connectionTimeoutMillis:3000};
let db, runtimeCheckouts=0,lifecycleCheckouts=0;
const seen=new Set();
const rawRuntime=new pg.Pool({...local,user:'ccr_dev_capture_broker',max:4});
const rawLifecycle=new pg.Pool({...local,user:'ccr_dev_lifecycle_broker',max:4});
const pool=(raw,which)=>({async connect(){
 const c=await raw.connect();
 try{const r=await c.query('select pg_backend_pid() as pid');seen.add(r.rows[0].pid);
 if(which==='runtime')runtimeCheckouts++;else lifecycleCheckouts++;
 return c;}catch(e){c.release(true);throw e}
}});
const runtimePool=pool(rawRuntime,'runtime'),lifecyclePool=pool(rawLifecycle,'lifecycle');
const make=(over={})=>createCcrSportPilotComposition({environment:'CST-DEV',enabled:true,approvedScopes:[a],currentPolicyVersion:'v1',verifyIdentity,
 readSignedEvent:async(_,s)=>events.get(s.eventId),readSignedReview:async(_,s)=>reviews.get(s.eventId),
 eventPublicKey:pub(eventKeys),reviewPublicKey:pub(reviewKeys),runtimePool,lifecyclePool,clock,...over});
async function adminFixture(action){
 const c=await rawLifecycle.connect();
 try{await c.query('BEGIN; SET LOCAL ROLE ccr_dev_lifecycle');
 const ccr={action,ownerId:a.ownerId,companyId:a.companyId,projectId:a.projectId,consentId:a.consentId,
   ...(action==='ISSUE'?{topic:a.topic,policyVersion:a.policyVersion,approvalRef:a.approvalRef,optIn:a.optIn,expiresAt:a.expiresAt}:{})};
 await c.query("SELECT set_config('request.jwt.claims',$1,true)",[JSON.stringify({sub:ownerAuthId,role:'ccr_dev_lifecycle',env:'CST-DEV',purpose:'CCR_SCOPED_V1',iat:now/1000,exp:now/1000+55,ccr})]);
 const until=new Date(now+55000).toISOString();
 const r=action==='ISSUE'?await c.query('SELECT ai_platform.ccr_issue_grant_candidate($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) AS r',
 [a.consentId,a.ownerId,a.companyId,a.projectId,a.topic,a.policyVersion,a.approvalRef,a.optIn,new Date(a.expiresAt).toISOString(),until]):
 await c.query('SELECT ai_platform.ccr_lifecycle_candidate($1,$2,$3,$4,$5,$6) AS r',[action,a.consentId,a.ownerId,a.companyId,a.projectId,until]);
 await c.query('COMMIT');return r.rows[0].r;
 }catch(e){await c.query('ROLLBACK');throw e}finally{c.release(true)}
}
test('one-scope composition denies off/PROD/no approval/wrong topic/shared keys/shared pool before any checkout',async()=>{
 for(const over of [{enabled:false},{environment:'PROD'},{approvedScopes:[]},{approvedScopes:[a,a]},{approvedScopes:[{...a,topic:'GENERAL'}]},{approvedScopes:[{...a,companyId:'999'}]},{approvedScopes:[{...a,projectId:'OTHER'}]},{approvedScopes:[{...a,testDataOnly:false}]},{approvedScopes:[{...a,testDataOnly:undefined}]},{eventPublicKey:pub(reviewKeys)},{runtimePool:lifecyclePool}]){
  const p=make(over);assert.equal((await p.capture(context,select())).code,'DISABLED');
 }
 assert.equal(runtimeCheckouts+lifecycleCheckouts,0);
});
test('exact SQL + official identity code + signed evidence + private composition; Sport Center only',async t=>{
 db=new pg.Client({...local,user:"postgres"});await db.connect();
 try{
 const guard=await db.query("select current_setting('cluster_name') as name, current_user as role");
 assert.deepEqual(guard.rows,[{name:fixtureId,role:'postgres'}]);
 await db.query("CREATE ROLE managed_executor NOLOGIN CREATEROLE BYPASSRLS; CREATE ROLE auth_owner NOLOGIN; CREATE ROLE anon NOLOGIN; CREATE ROLE authenticated NOLOGIN; CREATE ROLE service_role NOLOGIN; CREATE ROLE authenticator NOLOGIN; CREATE SCHEMA ai_platform AUTHORIZATION managed_executor; CREATE SCHEMA auth AUTHORIZATION auth_owner; SET ROLE auth_owner; CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$SELECT NULL::uuid$$; RESET ROLE; SET SESSION AUTHORIZATION managed_executor;");
 await db.query(sql);
 await db.query(`RESET SESSION AUTHORIZATION; CREATE ROLE ccr_dev_capture_broker LOGIN NOINHERIT PASSWORD '${password}'; CREATE ROLE ccr_dev_lifecycle_broker LOGIN NOINHERIT PASSWORD '${password}'; GRANT ccr_dev_runtime TO ccr_dev_capture_broker WITH ADMIN FALSE, INHERIT FALSE, SET TRUE; GRANT ccr_dev_lifecycle TO ccr_dev_lifecycle_broker WITH ADMIN FALSE, INHERIT FALSE, SET TRUE;`);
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
 await t.test('simultaneous distinct native sessions deduplicate a fresh event',async()=>{
  const q=select();
  const res=await Promise.all([p.capture(context,q),p.capture(context,q)]);
  assert.deepEqual(res.map(x=>x.code).sort(),['ALREADY_RECORDED_VERIFIED','RECORDED_VERIFIED']);
  assert.ok(seen.size>1);
 });
 await t.test('current identity revoked and forged Hub token denied',async()=>{
  const c=runtimeCheckouts;active=false;assert.equal(positive(await p.read(context,s)),false);active=true;
  assert.equal(positive(await p.capture({...context,hubToken:token(app,'wrong-key')},select())),false);assert.equal(runtimeCheckouts,c);
 });
 // Native lock-wait probes: deliberately invoke exact SQL from isolated
 // dedicated test logins using synthetic scoped claims, never an external broker.
 const baseScope={ownerId:a.ownerId,companyId:a.companyId,projectId:a.projectId,consentId:a.consentId};
 const readFields={...baseScope,policyVersion:a.policyVersion,eventId:s.eventId,taskId:null};
 const newEvent=select();
 const issuedAt=Date.now()-1000;
 const record={...baseScope,policyVersion:a.policyVersion,eventId:newEvent.eventId,taskId:null,
   topic:'SPORT_CENTER',intent:'Q&A',summary:'Synthetic lock-expiry probe.',expiresAt:a.expiresAt};
 const hash=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
 record.key=hash(['CCR_EVENT_V1',record.companyId,record.ownerId,record.projectId,record.eventId]);
 record.fingerprint=hash(['CCR_RECORD_V1',record.ownerId,record.companyId,record.projectId,record.topic,record.taskId,record.eventId,record.intent,record.summary,record.policyVersion,record.consentId]);
 const captureFields={...record,reviewDigest:summaryDigest(record.summary),explicitGeneral:false,eventIssuedAt:issuedAt};
 delete captureFields.summary;
 const issueFields={...baseScope,topic:a.topic,policyVersion:a.policyVersion,approvalRef:a.approvalRef,optIn:true,expiresAt:a.expiresAt};
 async function expiryProbe(role,action,fields,statement,args,expected){
  const raw=role==='ccr_dev_runtime'?rawRuntime:rawLifecycle;
  const c=await raw.connect();
  let query;
  try{
   await db.query('BEGIN');
   await db.query('select pg_advisory_xact_lock(hashtextextended($1,0))',[a.consentId]);
   await c.query('BEGIN');
   await c.query('SET LOCAL ROLE '+role);
   await c.query("SET LOCAL statement_timeout='7s'");
   const pid=(await c.query('select pg_backend_pid() as pid')).rows[0].pid;
   const start=Date.now(),expiry=start+1500;
   const claims={sub:ownerAuthId,role,env:'CST-DEV',purpose:'CCR_SCOPED_V1',
     iat:start/1000,exp:expiry/1000,ccr:{action,...fields}};
   await c.query("select set_config('request.jwt.claims',$1,true)",[JSON.stringify(claims)]);
   // Long independent RPC deadline: require the JWT expiry, not just p_valid_until, to deny.
   const deadline=new Date(start+20000).toISOString();
   query=c.query(statement,[...args,deadline]);
   query.catch(()=>{}); // ensure cleanup can handle an early RPC error
   let waiting=false;
   while(Date.now()<expiry-100){
    const r=await db.query("select exists(select 1 from pg_locks where pid=$1 and locktype='advisory' and not granted) as waiting",[pid]);
    if(r.rows[0].waiting){waiting=true;break}
    await sleep(30);
   }
   assert.equal(waiting,true,action+' must demonstrably wait on the native advisory lock before claim expiry');
   await sleep(Math.max(0,expiry-Date.now())+100);
   await db.query('COMMIT');
   const out=(await query).rows[0].v;
   assert.ok(Date.now()>expiry);
   assert.equal(out===null?'null':out.status??'record_returned',expected);
   await c.query('COMMIT');
   console.log('NATIVE_LOCK_EXPIRY_PASS',JSON.stringify({action,observedWaiting:true,expired:true,expected}));
  }finally{
   await db.query('ROLLBACK').catch(()=>{});
   if(query)await query.catch(()=>{});
   await c.query('ROLLBACK').catch(()=>{});
   c.release(true);
  }
 }
 const rt='ccr_dev_runtime',lf='ccr_dev_lifecycle';
 const six=[
  [rt,'READ',readFields,'select ai_platform.ccr_read_candidate($1,$2,$3,$4,$5,$6,$7,$8::timestamptz) v',
   [s.eventId,a.ownerId,a.companyId,a.projectId,null,a.consentId,a.policyVersion],'null'],
  [rt,'CAPTURE',captureFields,'select ai_platform.ccr_capture_candidate($1::jsonb,$2::timestamptz,$3,$4,$5::timestamptz) v',
   [JSON.stringify(record),new Date(issuedAt).toISOString(),false,summaryDigest(record.summary)],'denied'],
  [lf,'ISSUE',issueFields,'select ai_platform.ccr_issue_grant_candidate($1,$2,$3,$4,$5,$6,$7,$8,$9::timestamptz,$10::timestamptz) v',
   [a.consentId,a.ownerId,a.companyId,a.projectId,a.topic,a.policyVersion,a.approvalRef,true,new Date(a.expiresAt).toISOString()],'denied'],
  [lf,'LIFECYCLE_READ',baseScope,'select ai_platform.ccr_lifecycle_readback_candidate($1,$2,$3,$4,$5::timestamptz) v',
   [a.consentId,a.ownerId,a.companyId,a.projectId],'null'],
  [lf,'PURGE_EXPIRED',baseScope,"select ai_platform.ccr_lifecycle_candidate('PURGE_EXPIRED',$1,$2,$3,$4,$5::timestamptz) v",
   [a.consentId,a.ownerId,a.companyId,a.projectId],'denied'],
  [lf,'REVOKE',baseScope,"select ai_platform.ccr_lifecycle_candidate('REVOKE',$1,$2,$3,$4,$5::timestamptz) v",
   [a.consentId,a.ownerId,a.companyId,a.projectId],'denied']
 ];
 for(const args of six)await t.test('native advisory lock wait expires claim: '+args[1],()=>expiryProbe(...args));
 await t.test('expired operations did not create, revoke, purge or scrub',async()=>{
  const g=(await db.query('select count(*)::int as total,count(*) filter(where revoked_at is not null)::int as revoked from ai_platform.ccr_capture_grants')).rows[0];
  const r=(await db.query('select count(*)::int as total,count(*) filter(where summary is null)::int as scrubbed from ai_platform.ccr_conversation_records')).rows[0];
  assert.deepEqual(g,{total:1,revoked:0});assert.deepEqual(r,{total:2,scrubbed:0});
  assert.equal((await p.read(context,s)).code,'READ_VERIFIED');
 });
 await t.test('grant revoke scrubs row, later read/capture denied',async()=>{
  const c=runtimeCheckouts;assert.equal((await adminFixture('REVOKE')).status,'applied');
  assert.equal(positive(await p.read(context,s)),false);assert.equal(positive(await p.capture(context,select())),false);assert.equal(runtimeCheckouts,c);
  await db.query('SET SESSION AUTHORIZATION managed_executor');
  const rows=(await db.query('SELECT topic,summary FROM ai_platform.ccr_conversation_records')).rows;
  assert.deepEqual(rows,[{topic:'SPORT_CENTER',summary:null},{topic:'SPORT_CENTER',summary:null}]);
  assert.ok(identityChecks>6);console.log('NATIVE_SPORT_COMPOSITION_PASS',JSON.stringify({runtimeCheckouts,lifecycleCheckouts,identityChecks,distinctBackends:seen.size,records:rows.length,summaryScrubbed:true}));
 });
 }finally{await rawRuntime.end();await rawLifecycle.end();if(db)await db.end()}
});
