import assert from 'node:assert/strict';
import {test} from 'node:test';
import {readFile,readdir} from 'node:fs/promises';
import {PGlite} from '@electric-sql/pglite';
import {createHash} from 'node:crypto';
import {summaryDigest} from './ccrRecordingService.mjs';
const db=new PGlite();
const owner='11111111-1111-4111-8111-111111111111', other='22222222-2222-4222-8222-222222222222';
const runtime='ccr_dev_runtime',life='ccr_dev_lifecycle';
const now=()=>Date.now(), issuedAt=now()-1000, expiry=now()+3600000;
const iso=t=>new Date(t).toISOString(), deadline=()=>iso(now()+30000);
const hash=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
const scope={ownerId:'u1',companyId:'co1',projectId:'general',consentId:'g1'};
const eventId='33333333-3333-4333-8333-333333333333';
const record={...scope,policyVersion:'v1',eventId,taskId:null,topic:'GENERAL',intent:'Q&A',summary:'Synthetic QA only.',expiresAt:expiry};
record.key=hash(['CCR_EVENT_V1',record.companyId,record.ownerId,record.projectId,record.eventId]);
record.fingerprint=hash(['CCR_RECORD_V1',record.ownerId,record.companyId,record.projectId,record.topic,record.taskId,record.eventId,record.intent,record.summary,record.policyVersion,record.consentId]);
const captureClaim={...scope,policyVersion:record.policyVersion,eventId,taskId:null,topic:record.topic,intent:record.intent,reviewDigest:summaryDigest(record.summary),explicitGeneral:true,eventIssuedAt:issuedAt,key:record.key,fingerprint:record.fingerprint,expiresAt:record.expiresAt};
const readClaim={...scope,policyVersion:'v1',eventId,taskId:null};
const issueClaim={...scope,topic:'GENERAL',policyVersion:'v1',approvalRef:'synthetic-approval',optIn:false,expiresAt:expiry};
async function act(role,action,fields={},over={}){
 await db.exec('RESET ROLE');
 const sub=over.sub??owner, sec=Math.floor(now()/1000);
 const claims={sub,role,env:'CST-DEV',purpose:'CCR_SCOPED_V1',iat:sec,exp:sec+45,ccr:{action,...fields},...over};
 await db.query("select set_config('request.jwt.claim.sub',$1,false),set_config('request.jwt.claims',$2,false)",[sub,JSON.stringify(claims)]);
 await db.exec('SET ROLE '+role);
}
const issue=(s=issueClaim)=>db.query('select ai_platform.ccr_issue_grant_candidate($1,$2,$3,$4,$5,$6,$7,$8,$9::timestamptz,$10::timestamptz) v',[s.consentId,s.ownerId,s.companyId,s.projectId,s.topic,s.policyVersion,s.approvalRef,s.optIn,iso(s.expiresAt),deadline()]).then(x=>x.rows[0].v);
const capture=(r=record,explicit=true,digest=summaryDigest(r.summary),time=issuedAt)=>db.query('select ai_platform.ccr_capture_candidate($1::jsonb,$2::timestamptz,$3,$4,$5::timestamptz) v',[JSON.stringify(r),iso(time),explicit,digest,deadline()]).then(x=>x.rows[0].v);
const read=(s=readClaim)=>db.query('select ai_platform.ccr_read_candidate($1,$2,$3,$4,$5,$6,$7,$8::timestamptz) v',[s.eventId,s.ownerId,s.companyId,s.projectId,s.taskId,s.consentId,s.policyVersion,deadline()]).then(x=>x.rows[0].v);
const revoke=(s=scope)=>db.query("select ai_platform.ccr_lifecycle_candidate('REVOKE',$1,$2,$3,$4,$5::timestamptz) v",[s.consentId,s.ownerId,s.companyId,s.projectId,deadline()]).then(x=>x.rows[0].v);
try{
 await db.exec(`CREATE ROLE anon NOLOGIN; CREATE ROLE authenticated NOLOGIN; CREATE ROLE service_role NOLOGIN;
 CREATE ROLE ccr_dev_runtime NOLOGIN NOINHERIT NOBYPASSRLS NOSUPERUSER; CREATE ROLE ccr_dev_lifecycle NOLOGIN NOINHERIT NOBYPASSRLS NOSUPERUSER;
 CREATE SCHEMA ai_platform; CREATE SCHEMA auth;
 CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$SELECT NULLIF(current_setting('request.jwt.claim.sub',true),'')::uuid$$;
 GRANT USAGE ON SCHEMA auth,ai_platform TO ccr_dev_runtime,ccr_dev_lifecycle,anon,authenticated,service_role;
 GRANT EXECUTE ON FUNCTION auth.uid() TO ccr_dev_runtime,ccr_dev_lifecycle;`);
 for(const f of (await readdir('sql-fixtures')).sort())await db.exec(await readFile('sql-fixtures/'+f,'utf8'));
 // Test-only instrumentation: delay AFTER advisory lock to simulate queued operation crossing claim expiry.
 await db.exec('RESET ROLE');
 for(const f of (await db.query("select pg_get_functiondef(p.oid) d from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname='ai_platform' and p.prosecdef and p.proname like 'ccr_%_candidate'")).rows){
  const instrumented=f.d.replace(/(PERFORM pg_catalog.pg_advisory_xact_lock[^;]+;)/, "$1 IF current_setting('ccr.probe_delay',true)='on' THEN PERFORM pg_catalog.pg_sleep(2.2); END IF;");
  assert.notEqual(instrumented,f.d);await db.exec(instrumented);
 }
 await db.query("select set_config('ccr.probe_delay','off',false)");
 await act(life,'ISSUE',issueClaim);assert.equal((await issue()).status,'issued');
 await act(runtime,'CAPTURE',captureClaim);assert.equal((await capture()).status,'inserted');
 async function probe(role,action,fields,fn,expected){
  await db.exec('RESET ROLE');await db.query("select set_config('ccr.probe_delay','on',false)");
  const exp=Math.floor(Date.now()/1000)+2;await act(role,action,fields,{exp});
  const before=Date.now();const result=await fn();const after=Date.now();
  const outcome=result===null?'null':result.status??'record_returned';
  assert(before<exp*1000,'fixture must start before claim expiry');
  assert(after>exp*1000,'fixture must finish after claim expiry');
  assert(after-before>=2100,'test must traverse the simulated lock wait');
  assert.equal(outcome,expected);
 }
 const cases=[
  [runtime,'READ',readClaim,read,'null'],
  [runtime,'CAPTURE',captureClaim,capture,'denied'],
  [life,'ISSUE',issueClaim,issue,'denied'],
  [life,'LIFECYCLE_READ',scope,()=>db.query('select ai_platform.ccr_lifecycle_readback_candidate($1,$2,$3,$4,$5::timestamptz) v',[scope.consentId,scope.ownerId,scope.companyId,scope.projectId,deadline()]).then(x=>x.rows[0].v),'null'],
  [life,'PURGE_EXPIRED',scope,()=>db.query("select ai_platform.ccr_lifecycle_candidate('PURGE_EXPIRED',$1,$2,$3,$4,$5::timestamptz) v",[scope.consentId,scope.ownerId,scope.companyId,scope.projectId,deadline()]).then(x=>x.rows[0].v),'denied'],
  [life,'REVOKE',scope,revoke,'denied'],
 ];
 for(const args of cases) await test('signed claim expires during simulated lock wait: '+args[1],()=>probe(...args));
 await test('expired lifecycle operation did not revoke or scrub the record',async()=>{
   await db.exec('RESET ROLE');await db.query("select set_config('ccr.probe_delay','off',false)");
   const grant=(await db.query("select revoked_at from ai_platform.ccr_capture_grants where consent_id='g1'")).rows[0];assert.equal(grant.revoked_at,null);
   await act(runtime,'READ',readClaim);const row=await read();assert.equal(row.summary,record.summary);
 });
}finally{await db.close()}
