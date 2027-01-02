import assert from 'node:assert/strict';
import {test} from 'node:test';
import {readFile,readdir} from 'node:fs/promises';
import {PGlite} from '@electric-sql/pglite';
import {createHash} from 'node:crypto';
import {summaryDigest} from './ccrRecordingService.mjs';
import {createCcrLifecycleAdapter} from './ccrLifecycleAdapter.mjs';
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
 await test('exactly two tables with forced RLS; executor roles non-login and no members',async()=>{
  const x=await db.query("select relname,relforcerowsecurity from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname='ai_platform' and relkind='r'");
  assert.equal(x.rows.length,2);assert(x.rows.every(r=>r.relforcerowsecurity));
  const r=await db.query("select rolcanlogin,rolsuper,rolbypassrls,rolinherit from pg_roles where rolname in ('ccr_runtime_exec_candidate','ccr_lifecycle_exec_candidate')");
  assert.equal(r.rows.length,2);assert(r.rows.every(x=>!x.rolcanlogin&&!x.rolsuper&&!x.rolbypassrls&&!x.rolinherit));
 });
 await test('catalog verifies restricted RPC ownership, search path, effective privileges and role membership',async()=>{
  const roles=['ccr_dev_runtime','ccr_dev_lifecycle','anon','authenticated','service_role'];
  const funcs=(await db.query("select p.oid,p.proname,p.prosecdef,p.proconfig,r.rolname from pg_proc p join pg_namespace n on n.oid=p.pronamespace join pg_roles r on r.oid=p.proowner where n.nspname='ai_platform' and p.proname like 'ccr_%_candidate'")).rows;
  assert.equal(funcs.length,6);
  for(const f of funcs){
   assert(f.proconfig.includes('search_path=""'));
   const helper=f.proname==='ccr_claim_candidate';
   assert.equal(f.prosecdef,!helper);
   const runtimeFn=['ccr_capture_candidate','ccr_read_candidate'].includes(f.proname);
   if(!helper)assert.equal(f.rolname,runtimeFn?'ccr_runtime_exec_candidate':'ccr_lifecycle_exec_candidate');
   for(const role of roles){const x=(await db.query("select has_function_privilege($1,$2::oid,'EXECUTE') as allowed",[role,f.oid])).rows[0];assert.equal(x.allowed,!helper&&role===(runtimeFn?runtime:life));}
  }
  for(const role of roles)for(const table of ['ccr_capture_grants','ccr_conversation_records'])for(const mode of ['SELECT','INSERT','UPDATE','REFERENCES','DELETE','TRUNCATE','TRIGGER']){
   const x=(await db.query('select has_table_privilege($1,$2,$3) as allowed',[role,'ai_platform.'+table,mode])).rows[0];assert.equal(x.allowed,false);
   if(['SELECT','INSERT','UPDATE','REFERENCES'].includes(mode)){const col=(await db.query('select has_any_column_privilege($1,$2,$3) as allowed',[role,'ai_platform.'+table,mode])).rows[0];assert.equal(col.allowed,false);}
  }
  const m=(await db.query("select count(*)::int n from pg_auth_members m join pg_roles r on r.oid=m.roleid or r.oid=m.member where r.rolname in ('ccr_runtime_exec_candidate','ccr_lifecycle_exec_candidate')")).rows[0];assert.equal(m.n,0);
  for(const role of ['ccr_runtime_exec_candidate','ccr_lifecycle_exec_candidate'])assert.equal((await db.query("select has_schema_privilege($1,'ai_platform','CREATE') as allowed",[role])).rows[0].allowed,false);
 });
 await test('no raw runtime grant or record access, even with valid scope claim',async()=>{
  await act(runtime,'CAPTURE',captureClaim);
  await assert.rejects(db.query('select * from ai_platform.ccr_capture_grants'),/permission denied/);
  await assert.rejects(db.query('select * from ai_platform.ccr_conversation_records'),/permission denied/);
  await assert.rejects(db.query('insert into ai_platform.ccr_conversation_records(event_id) values ($1)',[eventId]),/permission denied/);
 });
 await test('no raw lifecycle issue, revoke or summary access',async()=>{
  await act(life,'ISSUE',issueClaim);
  await assert.rejects(db.query("insert into ai_platform.ccr_capture_grants(consent_id) values ('raw')"),/permission denied/);
  await assert.rejects(db.query("update ai_platform.ccr_capture_grants set revoked_at=now()"),/permission denied/);
  await assert.rejects(db.query('select summary from ai_platform.ccr_conversation_records'),/permission denied/);
  await assert.rejects(db.query("update ai_platform.ccr_conversation_records set summary=null"),/permission denied/);
 });
 await test('no approval, wrong action, scope, expiration, environment or missing claims denied',async()=>{
  for(const [action,fields,over] of [['ISSUE',{},{}],['REVOKE',issueClaim,{}],['ISSUE',{...issueClaim,approvalRef:'different'},{}],['ISSUE',{...issueClaim,companyId:'co2'},{}],['ISSUE',issueClaim,{exp:1}],['ISSUE',issueClaim,{env:'PROD'}],['ISSUE',issueClaim,{role:runtime}]]){
   await act(life,action,fields,over);assert.equal((await issue()).status,'denied');
  }
 });
 await test('proper scoped approval issues once, retry stays immutable',async()=>{
  await act(life,'ISSUE',issueClaim);assert.equal((await issue()).status,'issued');assert.equal((await issue()).status,'existing');
  const second={...issueClaim,consentId:'g2',companyId:'co2',projectId:'sport',topic:'SPORT_CENTER',optIn:true,approvalRef:'another-approval'};
  await act(life,'ISSUE',second);assert.equal((await issue(second)).status,'issued');
 });
 await test('capture cannot use read claim or bypass explicit event and digest',async()=>{
  await act(runtime,'READ',readClaim);assert.equal((await capture()).status,'denied');
  await act(runtime,'CAPTURE',{});assert.equal((await capture()).status,'denied');
  await act(runtime,'CAPTURE',captureClaim);assert.equal((await capture(record,false)).status,'denied');
  assert.equal((await capture({...record,summary:'Changed synthetic'},true,captureClaim.reviewDigest)).status,'denied');
  assert.equal((await capture({...record,projectId:'sport'})).status,'denied');
  assert.equal((await capture({...record,eventId:'44444444-4444-4444-8444-444444444444'})).status,'denied');
  assert.equal((await capture({...record,key:'a'.repeat(64)})).status,'denied');
 });
 await test('signed retention cannot be changed on raw capture RPC',async()=>{
  await act(runtime,'CAPTURE',{...captureClaim,expiresAt:expiry-60000});
  assert.equal((await capture()).status,'denied');
  await act(runtime,'CAPTURE',captureClaim);
  assert.equal((await capture({...record,expiresAt:expiry-60000})).status,'denied');
  const missing={...captureClaim};delete missing.expiresAt;
  await act(runtime,'CAPTURE',missing);assert.equal((await capture()).status,'denied');
 });
 await test('valid capture deduplicates, exact independent read succeeds; cross-scope read denied',async()=>{
  await act(runtime,'CAPTURE',captureClaim);const a=await capture();assert.equal(a.status,'inserted');const b=await capture();assert.equal(b.status,'existing');assert.equal(a.record.record_id,b.record.record_id);assert.equal(a.record.expires_at,b.record.expires_at);
  assert.equal(await read(),null);
  await act(runtime,'READ',readClaim);const r=await read();assert.equal(r.summary,record.summary);
  assert.equal(await read({...readClaim,companyId:'co2',projectId:'sport',consentId:'g2'}),null);
  await act(runtime,'READ',readClaim,{sub:other});assert.equal(await read(),null);
 });
 await test('lifecycle revoke requires scoped proof and atomically removes content',async()=>{
  await act(life,'ISSUE',issueClaim);assert.equal((await revoke()).status,'denied');
  await act(life,'REVOKE',{...scope,companyId:'co2'});assert.equal((await revoke()).status,'denied');
  await act(life,'REVOKE',scope);const r=await revoke();assert.equal(r.status,'applied');assert.equal(r.scrubbed,1);
  await db.exec('RESET ROLE');
  const row=(await db.query("select summary,review_digest,fingerprint,deleted_at from ai_platform.ccr_conversation_records where consent_id='g1'")).rows[0];
  assert.equal(row.summary,null);assert.equal(row.review_digest,null);assert.equal(row.fingerprint,null);assert(row.deleted_at);
  await act(runtime,'READ',readClaim);assert.equal(await read(),null);
  await act(runtime,'CAPTURE',captureClaim);assert.equal((await capture()).status,'denied');
 });
 await test('lifecycle adapter reauthorizes metadata-only readback for ISSUE and REVOKE',async()=>{
  const target={...scope,consentId:'g-adapter',projectId:'tenant'};
  const approved={...target,topic:'TENANT',policyVersion:'v1',approvalRef:'approval-adapter',optIn:true,expiresAt:expiry};
  let operationLog=[];
  const fn=createCcrLifecycleAdapter({environment:'CST-DEV',enabled:true,
   verifyApproval:async(_c,s)=>({...approved,...s,verified:true,active:true,lifecycleGrant:true,scopeVerified:true,policyVerified:true,ownerApprovalVerified:true,lifecycleApprovalVerified:true,validUntil:now()+30000}),
   clientForVerifiedContext:async(_c,a)=>({schema:()=>({rpc:async(name,p)=>{
    operationLog.push(a.operation);
    const fields=a.operation==='ISSUE'?approved:target;
    await act(life,a.operation,fields);
    const queries={
     ccr_issue_grant_candidate:'select ai_platform.ccr_issue_grant_candidate($1,$2,$3,$4,$5,$6,$7,$8,$9::timestamptz,$10::timestamptz) v',
     ccr_lifecycle_candidate:'select ai_platform.ccr_lifecycle_candidate($1,$2,$3,$4,$5,$6::timestamptz) v',
     ccr_lifecycle_readback_candidate:'select ai_platform.ccr_lifecycle_readback_candidate($1,$2,$3,$4,$5::timestamptz) v'};
    try{return {data:(await db.query(queries[name],Object.values(p))).rows[0].v,error:null}}catch(error){return {data:null,error}}
   }})})});
  assert.equal((await fn({}, {action:'ISSUE',projectId:target.projectId,consentId:target.consentId})).status,'verified_local_contract');
  assert.equal((await fn({}, {action:'REVOKE',projectId:target.projectId,consentId:target.consentId})).status,'verified_local_contract');
  assert.deepEqual(operationLog,['ISSUE','LIFECYCLE_READ','REVOKE','LIFECYCLE_READ']);
 });
 await test('public roles denied RPC even with constructed fixture claims',async()=>{
  for(const role of ['anon','authenticated','service_role']){
   await act(role,'CAPTURE',captureClaim);await assert.rejects(capture(),/permission denied/);
  }
 });
}finally{await db.close()}
