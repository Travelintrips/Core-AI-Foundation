/** Core-owned, exact-purpose CST-DEV worker. Source candidate only.
 * Executes only one already-admitted master483-job08-v1 through reviewed
 * job08_dev functions; no generic claim, task creation, receiver or model API.
 * The dedicated worker LOGIN and evidence directory are separately provisioned.
 * No automatic retry after unknown outcome; retain receipts and report HOLD.
 */
import { createHash,createPrivateKey,createPublicKey,sign } from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { fork } from 'node:child_process';
import { constants, closeSync, fstatSync, fsyncSync, lstatSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const PROJECT='xssrfshdrtdfupgqwfdw', GROUP='job08_dev_worker', LOGIN='job08_dev_worker_login';
const PURPOSE='master483-job08-v1', WORKER_A='job08-v1-worker-a', WORKER_B='job08-v1-worker-b';
const A_LEASE=20, B_LEASE=20, MAX_MS=90_000, SQL_TIMEOUT=5_000;
const CA_FILE='/etc/job08-dev-supervisor/dev-ca.pem', EVIDENCE='/var/lib/job08-dev-supervisor/receipts';
const HERE=fileURLToPath(import.meta.url), require=createRequire(new URL('../../lib/db/package.json',import.meta.url));
const PRELOAD='/opt/job08-dev-supervisor/custody/libjob08-nondump.so';
const MIN_ENV={LD_PRELOAD:PRELOAD,PATH:'/usr/bin:/bin',LANG:'C.UTF-8',LC_ALL:'C.UTF-8',TZ:'UTC',APP_ENV:'development',NODE_ENV:'development'};
const UUID=/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const SHA=/^[a-f0-9]{40}$/, DIGEST=/^[a-f0-9]{64}$/;
const SEQ=['CORE_ADMITTED','A_CLAIMED','A_CHECKPOINTED','B_RECOVERED','B_COMPLETED'];
class Hold extends Error { constructor(code){super(code);this.code=code;} }
const need=(ok,code)=>{if(!ok)throw new Hold(code);};
const hash=(bytes)=>createHash('sha256').update(bytes).digest('hex');
const exactKeys=(o,keys)=>o&&typeof o==='object'&&Object.keys(o).sort().join(',')===keys.slice().sort().join(',');
const millis=(v)=>{const n=Date.parse(v instanceof Date?v.toISOString():v);need(Number.isFinite(n),'INVALID_DB_TIME');return n;};
const number=(v)=>typeof v==='number'?v:typeof v==='string'&&/^\d+$/.test(v)?Number(v):NaN;
const left=(deadline)=>{const n=deadline-performance.now();need(n>0,'SUPERVISOR_DEADLINE');return n;};

export function parseWorkerDsn(raw){
  try{
    const u=new URL(raw), username=decodeURIComponent(u.username),password=decodeURIComponent(u.password);
    need(['postgres:','postgresql:'].includes(u.protocol)&&u.pathname==='/postgres'&&!u.search&&!u.hash&&!!password,'DSN_SCOPE_DENIED');
    const direct=u.hostname===`db.${PROJECT}.supabase.co`&&u.port==='5432'&&username===LOGIN;
    const pool=u.hostname==='aws-1-ap-southeast-2.pooler.supabase.com'&&u.port==='6543'&&username===`${LOGIN}.${PROJECT}`;
    need(direct||pool,'DSN_SCOPE_DENIED');
    return {host:u.hostname,port:Number(u.port),database:'postgres',user:username,password};
  }catch{throw new Hold('DSN_SCOPE_DENIED');}
}

export function validateManifest(m){
  need(exactKeys(m,['jobId','hubTaskId','coreTaskId','commandId','coreSha','hubSha','sourceSha256','caSha256','supervisorKeySha256'])&&UUID.test(m.jobId)&&UUID.test(m.coreTaskId)&&UUID.test(m.commandId)&&
    Number.isSafeInteger(m.hubTaskId)&&m.hubTaskId>195&&SHA.test(m.coreSha)&&SHA.test(m.hubSha)&&DIGEST.test(m.sourceSha256)&&DIGEST.test(m.caSha256)&&DIGEST.test(m.supervisorKeySha256),'MANIFEST_SCOPE_DENIED');
  need(new Set([m.jobId,m.coreTaskId,m.commandId]).size===3,'IDENTITIES_NOT_DISTINCT');return m;
}
export function manifestFromEnv(e){
  need(e.APP_ENV==='development'&&e.NODE_ENV==='development'&&e.JOB08_LIVE_SUPERVISOR_ENABLED==='true'&&
    e.AI_DISPATCHER_ENABLED==='false'&&e.AI_DEV_SAFE_WORKERS_ENABLED==='false'&&e.AI_PRODUCTION_WORKERS_ALLOWED==='false'&&e.B00106_REVIEWER_ISSUANCE_ENABLED==='false','RUNTIME_GUARDS_DENIED');
  return validateManifest({jobId:e.JOB08_JOB_ID,hubTaskId:number(e.JOB08_HUB_TASK_ID),coreTaskId:e.JOB08_CORE_TASK_ID,commandId:e.JOB08_CORE_COMMAND_ID,
    coreSha:e.JOB08_CORE_RELEASE_SHA,hubSha:e.JOB08_HUB_RELEASE_SHA,sourceSha256:e.JOB08_SUPERVISOR_SOURCE_SHA256,caSha256:e.JOB08_WORKER_CA_SHA256,supervisorKeySha256:e.JOB08_SUPERVISOR_PUBKEY_SHA256});
}

// A process ID binds Linux boot ID (hashed, not emitted), PID and start ticks.
// The parent derives it independently from /proc before sending an assignment.
export function processIdentity(pid=process.pid){
  need(Number.isInteger(pid)&&pid>1,'PID_DENIED');
  const stat=readFileSync(`/proc/${pid}/stat`,'utf8');
  const tail=stat.slice(stat.lastIndexOf(')')+2).split(' '),start=tail[19];
  need(/^\d+$/.test(start)&&stat.startsWith(`${pid} (`),'PROCESS_PROVENANCE_DENIED');
  const boot=readFileSync('/proc/sys/kernel/random/boot_id','utf8').trim();
  need(UUID.test(boot),'PROCESS_PROVENANCE_DENIED');
  return {pid,processId:hash(`job08-process-v1:${boot}:${pid}:${start}`)};
}
const sameProc=(a,b)=>a&&b&&a.pid===b.pid&&a.processId===b.processId;
function proveGone(pr){try{need(!sameProc(processIdentity(pr.pid),pr),'OLD_PROCESS_STILL_ALIVE');}catch(e){if(e?.code!=='ENOENT'&&e?.code!=='ESRCH')throw e;}}

function loadCa(m){
  const fd=openSync(CA_FILE,constants.O_RDONLY|constants.O_NOFOLLOW);
  try{const st=fstatSync(fd);need(st.isFile()&&st.uid===0&&(st.mode&0o022)===0&&st.size>0&&st.size<200_000,'CA_SCOPE_DENIED');
    const bytes=readFileSync(fd);need(hash(bytes)===m.caSha256,'CA_HASH_MISMATCH');return bytes;
  }finally{closeSync(fd);}
}
function canonical(v){if(v===null||typeof v!=='object')return JSON.stringify(v);if(Array.isArray(v))return '['+v.map(canonical).join(',')+']';return '{'+Object.keys(v).sort().map(k=>JSON.stringify(k)+':'+canonical(v[k])).join(',')+'}';}
function loadSigner(m){
  // fd 3 must be opened by the independently reviewed custodian launcher.
  // No key file readable by worker UID, no signer material in child env/IPC.
  // The process closes fd 3 before any spawn. Same-UID anti-debug isolation
  // is a separate host custody requirement, not supplied by this code.
  need(process.env.JOB08_SUPERVISOR_SIGNER_FD==='3','SIGNER_FD_SCOPE_DENIED');
  const fd=3;let b;
  try{const st=fstatSync(fd);need(st.isFile()&&st.uid===0&&(st.mode&0o077)===0&&st.size>0&&st.size<=16384,'SIGNER_FD_SCOPE_DENIED');
    b=readFileSync(fd);const key=createPrivateKey(b);need(key.asymmetricKeyType==='ed25519','SIGNER_KEY_TYPE_DENIED');
    need(hash(createPublicKey(key).export({format:'der',type:'spki'}))===m.supervisorKeySha256,'SIGNER_KEY_PIN_MISMATCH');return key;
  }finally{b?.fill(0);closeSync(fd);}
}
export function makeExitAttestation(m,key,supervisor,old,next,exit,checkpointEventId,oldLeaseUntil,dbLeaseObservedAt){
  need(exit.signal==='SIGKILL'&&exit.exitCode===null&&old.pid!==next.pid&&old.processId!==next.processId&&UUID.test(checkpointEventId)&&
    millis(exit.exitedAt)>=millis(exit.killRequestedAt)&&millis(dbLeaseObservedAt)>=millis(oldLeaseUntil),'EXIT_EVIDENCE_SCOPE_DENIED');
  const payload={purpose:PURPOSE,jobId:m.jobId,hubTaskId:m.hubTaskId,coreTaskId:m.coreTaskId,commandId:m.commandId,
    coreReleaseSha:m.coreSha,hubReleaseSha:m.hubSha,supervisorPid:supervisor.pid,supervisorProcessId:supervisor.processId,
    oldRunnerId:WORKER_A,oldPid:old.pid,oldProcessId:old.processId,newRunnerId:WORKER_B,newPid:next.pid,newProcessId:next.processId,
    signal:9,exitCode:null,killRequestedAt:exit.killRequestedAt,exitedAt:exit.exitedAt,oldLeaseUntil:new Date(millis(oldLeaseUntil)).toISOString(),
    dbLeaseObservedAt:new Date(millis(dbLeaseObservedAt)).toISOString(),checkpoint:53,checkpointEventId,fenceFrom:1,fenceTo:2};
  need(key?.asymmetricKeyType==='ed25519'&&hash(createPublicKey(key).export({format:'der',type:'spki'}))===m.supervisorKeySha256,'SIGNER_KEY_PIN_MISMATCH');
  const signature=sign(null,Buffer.from(canonical(payload)),key).toString('base64url');
  const envelope=canonical({payload,signature});return {envelope,ref:hash(envelope)};
}
export function verifyCustodyKernelState(status, limits, scope, procOwners){
  const lines=status.split('\n');
  const field=name=>lines.find(x=>x.startsWith(name+':'))?.slice(name.length+1).trim();
  // Real kernel evidence, not a caller-asserted environment marker. Root-only
  // signer descriptor still binds an authorized custodian; this guard alone
  // cannot identify every BPF instruction or authenticate arbitrary launchers.
  need(field('NoNewPrivs')==='1'&&field('Seccomp')==='2'&&Number(field('Seccomp_filters'))>=1&&
    ['CapInh','CapPrm','CapEff','CapBnd','CapAmb'].every(x=>/^0+$/.test(field(x)??''))&&
    /^[123]$/.test(scope.trim())&&Array.isArray(procOwners)&&procOwners.length===2&&procOwners.every(x=>x.uid===0&&x.gid===0)&&
    /^Max core file size\s+0\s+0\s+bytes\s*$/m.test(limits),'CUSTODY_KERNEL_STATE_DENIED');
}
function requireCustody(){
  verifyCustodyKernelState(readFileSync('/proc/self/status','utf8'),readFileSync('/proc/self/limits','utf8'),
    readFileSync('/proc/sys/kernel/yama/ptrace_scope','utf8'),[lstatSync('/proc/self/environ'),lstatSync('/proc/self/mem')]);
  const p=lstatSync(PRELOAD);need(process.env.LD_PRELOAD===PRELOAD&&p.isFile()&&p.uid===0&&(p.mode&0o022)===0&&process.versions.node.startsWith('22.'),'PINNED_RUNTIME_DENIED');
}
function loadWorkerDsn(){
  need(process.env.JOB08_SUPERVISOR_DSN_FD==='4','DSN_FD_SCOPE_DENIED');
  const fd=4;let b;
  try{const st=fstatSync(fd);need(st.isFile()&&st.uid===0&&(st.mode&0o077)===0&&st.size>0&&st.size<=4096,'DSN_FD_SCOPE_DENIED');
    b=readFileSync(fd);const raw=b.toString('utf8').replace(/\n$/,'');need(!/[\r\n\t ]/.test(raw),'DSN_FD_SCOPE_DENIED');parseWorkerDsn(raw);return raw;
  }finally{b?.fill(0);closeSync(fd);}
}
function checkExecutable(m){need(hash(readFileSync(HERE))===m.sourceSha256,'SUPERVISOR_SOURCE_HASH_MISMATCH');}
function evidenceDirectory(){const s=lstatSync(EVIDENCE);need(s.isDirectory()&&!s.isSymbolicLink()&&s.uid===process.getuid()&&(s.mode&0o077)===0,'EVIDENCE_DIRECTORY_DENIED');}
function persistBytes(m,kind,bytes){
  evidenceDirectory();const path=join(EVIDENCE,`${m.jobId}-${kind}.json`);
  const fd=openSync(path,constants.O_CREAT|constants.O_EXCL|constants.O_WRONLY|constants.O_NOFOLLOW,0o600);
  try{writeFileSync(fd,bytes);fsyncSync(fd);}finally{closeSync(fd);}
  const dir=openSync(EVIDENCE,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);try{fsyncSync(dir);}finally{closeSync(dir);}
  return hash(bytes);
}
function writeReceipt(m,kind,body){return persistBytes(m,kind,Buffer.from(JSON.stringify({purpose:PURPOSE,manifest:m,kind,...body})+'\n'));}

export function checkSnapshot(s,m,state,proc,old,exitRef,exitAttestation){
  need(s&&s.purpose===PURPOSE&&s.job_id===m.jobId&&number(s.hub_task_id)===m.hubTaskId&&s.task_id===m.coreTaskId&&s.command_id===m.commandId&&
    s.core_release_sha===m.coreSha&&s.hub_release_sha===m.hubSha&&s.release_sha===m.coreSha&&s.manifest_a===53&&s.manifest_b===14&&s.manifest_result===67&&DIGEST.test(s.source_snapshot_sha256),'SOURCE_SCOPE_MISMATCH');
  const count={ADMITTED:1,A_RUNNING:2,A_CHECKPOINTED:3,B_RUNNING:4,COMPLETED:5}[state];
  need(count&&s.source_state===state&&Number(s.fence)===({ADMITTED:0,A_RUNNING:1,A_CHECKPOINTED:1,B_RUNNING:2,COMPLETED:2}[state]),'SOURCE_STATE_MISMATCH');
  const ev=s.source_events;need(Array.isArray(ev)&&ev.length===count&&ev.every((x,i)=>x.ordinal===i+1&&x.kind===SEQ[i]&&UUID.test(x.event_id)&&Number.isFinite(Date.parse(x.recorded_at)))&&new Set(ev.map(x=>x.event_id)).size===count,'SOURCE_EVENT_CHAIN_MISMATCH');
  need(ev[0].payload?.task_id===m.coreTaskId&&ev[0].payload?.core_release_sha===m.coreSha,'ADMISSION_EVENT_MISMATCH');
  millis(s.approval_deadline);
  if(count===1){need(s.runner_a===null&&s.runner_b===null&&s.checkpoint_a===null&&s.result_id===null&&s.lease_until===null,'ADMITTED_NOT_PRISTINE');return s;}
  const a= count<=3?proc:old;
  need(a&&s.runner_a===WORKER_A&&s.process_a===a.processId&&s.pid_a===a.pid&&ev[1].payload?.runner_id===WORKER_A&&ev[1].payload?.process_id===a.processId&&ev[1].payload?.pid===a.pid&&ev[1].payload?.fence===1,'A_PROCESS_SCOPE_MISMATCH');
  millis(s.lease_until);
  if(count<=3)need(millis(s.lease_until)===millis(ev[1].payload.lease_until),'A_LEASE_MISMATCH');
  if(count>=3)need(s.checkpoint_a===53&&Number.isFinite(Date.parse(s.checkpoint_at))&&ev[2].payload?.value===53&&ev[2].payload?.fence===1&&ev[2].payload?.runner_id===WORKER_A,'CHECKPOINT_MISMATCH');
  if(count>=4){const p=ev[3].payload;need(proc&&!sameProc(proc,a)&&proc.pid!==a.pid&&s.runner_b===WORKER_B&&s.process_b===proc.processId&&s.pid_b===proc.pid&&
      s.exit_signal===9&&s.exit_evidence_ref===exitRef&&s.exit_attestation===exitAttestation&&p?.runner_id===WORKER_B&&p?.process_id===proc.processId&&p?.pid===proc.pid&&p?.fence===2&&p?.old_process_id===a.processId&&p?.old_pid===a.pid&&p?.exit_signal===9&&p?.exit_evidence_ref===exitRef&&p?.exit_attestation===exitAttestation&&millis(p.old_lease_until)===millis(ev[1].payload.lease_until)&&millis(s.recovery_at)>=millis(p.old_lease_until)&&millis(s.lease_until)===millis(p.lease_until),'RECOVERY_PROVENANCE_MISMATCH');}
  if(count===5)need(s.result_value===67&&UUID.test(s.result_id)&&Number.isFinite(Date.parse(s.result_at))&&ev[4].payload?.value===67&&ev[4].payload?.result_id===s.result_id&&ev[4].payload?.fence===2&&ev[4].payload?.runner_id===WORKER_B,'RESULT_PROVENANCE_MISMATCH');
  else need(s.result_id===null&&s.result_value===null,'PREMATURE_RESULT');
  return s;
}

const QUERY={
  snapshot:'SELECT job08_dev.source_snapshot($1::uuid) AS value,clock_timestamp() AS db_now',
  claimA:'SELECT job08_dev.claim_a($1::uuid,$2::text,$3::text,$4::integer,$5::integer) AS value',
  checkpointA:'SELECT job08_dev.checkpoint_a($1::uuid,$2::bigint,$3::text,$4::integer) AS value',
  recoverB:'SELECT job08_dev.recover_b($1::uuid,$2::text,$3::text,$4::integer,$5::integer,$6::text,$7::integer,$8::integer,$9::text,$10::text) AS value',
  completeB:'SELECT job08_dev.complete_b($1::uuid,$2::bigint,$3::text,$4::integer) AS value',
};
async function connect(raw,m){
  const cfg=parseWorkerDsn(raw), ca=loadCa(m);
  const {Client}=require('pg'); // exact existing Core dependency, no package install
  const client=new Client({...cfg,ssl:{ca,rejectUnauthorized:true,servername:cfg.host},connectionTimeoutMillis:SQL_TIMEOUT,query_timeout:SQL_TIMEOUT,application_name:'job08-dev-supervisor'});
  try{
    await client.connect();need(client.connection?.stream?.encrypted===true&&client.connection.stream.authorized===true,'TLS_VERIFICATION_FAILED');
    const {rows}=await client.query(`SELECT current_database() AS db,current_user::text AS role,session_user::text AS session_role,
      pg_has_role(session_user,'job08_dev_worker','USAGE') AS worker_member,
      (SELECT NOT (rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls) FROM pg_roles WHERE rolname=session_user) AS least_role,
      (SELECT array_agg(rolname ORDER BY rolname) FROM pg_roles r WHERE r.rolname<>session_user AND pg_has_role(session_user,r.oid,'MEMBER') AND r.rolname NOT IN ('job08_dev_worker')) AS extra_roles`);
    const r=rows[0];need(rows.length===1&&r.db==='postgres'&&r.role===LOGIN&&r.session_role===LOGIN&&r.worker_member===true&&r.least_role===true&&(r.extra_roles===null||r.extra_roles.length===0),'DB_ROLE_SCOPE_DENIED');
    return {async call(op,args){need(Object.hasOwn(QUERY,op)&&args[0]===m.jobId,'QUERY_SCOPE_DENIED');const r=await client.query(QUERY[op],args);need(r.rows.length===1&&r.rows[0].value,'DB_RESPONSE_MISSING');return r.rows[0];},close:()=>client.end()};
  }catch(e){try{await client.end();}catch{}throw e instanceof Hold?e:new Hold('DATABASE_CONNECTION_DENIED');}
}

export async function runWorkerA(db,m,proc){
  const claim=await db.call('claimA',[m.jobId,WORKER_A,proc.processId,proc.pid,A_LEASE]);checkSnapshot(claim.value,m,'A_RUNNING',proc);
  const a=[13,11,10,8,6,5].reduce((x,y)=>x+y,0);need(a===53,'A_COMPUTATION_MISMATCH');
  const checkpoint=await db.call('checkpointA',[m.jobId,1,WORKER_A,a]);return checkSnapshot(checkpoint.value,m,'A_CHECKPOINTED',proc);
}
export async function runWorkerB(db,m,proc,old,exitRef,exitAttestation){
  need(DIGEST.test(exitRef)&&typeof exitAttestation==='string'&&hash(exitAttestation)===exitRef&&old.pid!==proc.pid,'RECOVERY_INPUT_DENIED');
  const recovered=await db.call('recoverB',[m.jobId,WORKER_B,proc.processId,proc.pid,B_LEASE,old.processId,old.pid,9,exitRef,exitAttestation]);
  const state=checkSnapshot(recovered.value,m,'B_RUNNING',proc,old,exitRef,exitAttestation);
  // Read persisted A, never invoke the A computation again.
  const b=[6,8].reduce((x,y)=>x+y,0);need(b===14&&state.checkpoint_a===53,'B_COMPUTATION_MISMATCH');
  const complete=await db.call('completeB',[m.jobId,2,WORKER_B,state.checkpoint_a+b]);return checkSnapshot(complete.value,m,'COMPLETED',proc,old,exitRef,exitAttestation);
}

function cleanSnapshot(s){ // no Owner identity, consent ref or raw credential in IPC/receipt
 return {state:s.source_state,fence:s.fence,checkpoint:s.checkpoint_a,checkpointAt:s.checkpoint_at,leaseUntil:s.lease_until,result:s.result_value,resultId:s.result_id,sourceSnapshotSha256:s.source_snapshot_sha256,
   eventIds:s.source_events.map(e=>({ordinal:e.ordinal,kind:e.kind,id:e.event_id}))};
}
function awaitEvent(child,event,deadline){return new Promise((resolve,reject)=>{let timer;
  const done=(...args)=>{clean();resolve(args);}, failed=()=>{clean();reject(new Hold('CHILD_PROCESS_ERROR'));};
  const gone=()=>{clean();reject(new Hold('CHILD_EXIT_BEFORE_RECEIPT'));};
  const clean=()=>{clearTimeout(timer);child.off(event,done);child.off('error',failed);if(event!=='exit')child.off('exit',gone);};
  child.once(event,done);child.once('error',failed);if(event!=='exit')child.once('exit',gone);
  timer=setTimeout(()=>{clean();reject(new Hold('CHILD_TIMEOUT'));},left(deadline));
});}
async function workerMain(mode){
  need(process.connected&&typeof process.send==='function','IPC_REQUIRED');requireCustody();
  process.on('disconnect',()=>process.exit(1));
  const assignment=new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(new Hold('PARENT_ASSIGNMENT_TIMEOUT')),SQL_TIMEOUT);process.once('message',x=>{clearTimeout(timer);resolve(x);});});
  await new Promise((resolve,reject)=>process.send({ready:true,mode,process:processIdentity()},err=>err?reject(new Hold('IPC_READY_FAILED')):resolve()));
  const request=await assignment;
  need(exactKeys(request,['manifest','dsn','process','old','exitRef','exitAttestation']),'IPC_SCOPE_DENIED');
  const m=validateManifest(request.manifest);checkExecutable(m);
  const proc=processIdentity();need(sameProc(proc,request.process),'IPC_PROCESS_SCOPE_DENIED');
  const db=await connect(request.dsn,m);
  let s;try{s=mode==='a'?await runWorkerA(db,m,proc):await runWorkerB(db,m,proc,request.old,request.exitRef,request.exitAttestation);}finally{await db.close();}
  await new Promise((resolve,reject)=>process.send({ok:true,mode,process:proc,receipt:cleanSnapshot(s)},err=>err?reject(new Hold('IPC_SEND_FAILED')):resolve()));
  if(mode==='b'){process.exit(0);}
  // Await the supervisor's actual SIGKILL. Disconnect causes fail-closed exit.
  setInterval(()=>{},1000);
}
function startChild(mode,deadline){
  const child=fork(HERE,[`--worker-${mode}`],{env:MIN_ENV,execArgv:[],stdio:['ignore','ignore','ignore','ipc']});
  const ready=awaitEvent(child,'message',deadline);ready.catch(()=>{}); // attach immediately
  const exit=awaitEvent(child,'exit',deadline);exit.catch(()=>{});
  try{const proc=processIdentity(child.pid);return {child,proc,exit,async assign(m,dsn,old=null,exitRef=null,exitAttestation=null){const [r]=await ready;need(r?.ready===true&&r.mode===mode&&sameProc(r.process,proc),'CHILD_CUSTODY_READY_DENIED');const receipt=awaitEvent(child,'message',deadline);receipt.catch(()=>{});child.send({manifest:m,dsn,process:proc,old,exitRef,exitAttestation});return receipt;}};}
  catch(e){if(child.pid)child.kill('SIGKILL');throw e;}
}
async function reap(c){if(!c||c.child.exitCode!==null||c.child.signalCode!==null)return;const exit=new Promise(resolve=>c.child.once('exit',resolve));c.child.kill('SIGKILL');await Promise.race([exit,delay(1000)]);}
function checkChildMessage(message,mode,proc){need(message?.ok===true&&message.mode===mode&&sameProc(message.process,proc),'CHILD_RECEIPT_DENIED');return message.receipt;}

async function supervisorMain(){
  need(process.platform==='linux'&&process.argv.length===2&&process.getuid()>0,'DEDICATED_UNPRIVILEGED_LINUX_REQUIRED');
  requireCustody();const m=manifestFromEnv(process.env);checkExecutable(m);evidenceDirectory();const key=loadSigner(m);
  need(!process.env.JOB08_WORKER_DATABASE_URL,'DSN_ENV_DENIED');const raw=loadWorkerDsn();
  const deadline=performance.now()+MAX_MS, supervisor=processIdentity();let db,a,b;
  try{
    db=await connect(raw,m);
    const initial=await db.call('snapshot',[m.jobId]);checkSnapshot(initial.value,m,'ADMITTED');
    need(millis(initial.value.approval_deadline)-millis(initial.db_now)>MAX_MS,'OWNER_WINDOW_TOO_SHORT');
    writeReceipt(m,'start',{supervisor,observedAt:new Date().toISOString(),source:cleanSnapshot(initial.value)});
    a=startChild('a',deadline);const [aMessage]=await a.assign(m,raw);
    const aReceipt=checkChildMessage(aMessage,'a',a.proc);
    const checkpoint=await db.call('snapshot',[m.jobId]);const before=checkSnapshot(checkpoint.value,m,'A_CHECKPOINTED',a.proc);
    need(JSON.stringify(aReceipt)===JSON.stringify(cleanSnapshot(before))&&sameProc(processIdentity(a.proc.pid),a.proc)&&millis(before.lease_until)>millis(checkpoint.db_now),'A_CHECKPOINT_NOT_CONFIRMED');
    const killRequestedAt=new Date().toISOString();need(a.child.kill('SIGKILL'),'SIGKILL_NOT_SENT');
    const [exitCode,signal]=await a.exit;need(exitCode===null&&signal==='SIGKILL','SIGKILL_NOT_OBSERVED');proveGone(a.proc);
    const exitedAt=new Date().toISOString();
    const after=await db.call('snapshot',[m.jobId]);checkSnapshot(after.value,m,'A_CHECKPOINTED',a.proc);
    need(JSON.stringify(cleanSnapshot(after.value))===JSON.stringify(aReceipt),'CHECKPOINT_CHANGED_AFTER_KILL');
    writeReceipt(m,'exit-observation',{supervisor,workerA:a.proc,killRequestedAt,exitedAt,signal,exitCode,source:cleanSnapshot(after.value)});
    // Only the database clock decides when recovery may proceed. Read-only polls
    // are bounded. No failed mutation is retried and there is no force-reclaim.
    let dbLeaseObservedAt;while(true){left(deadline);const check=await db.call('snapshot',[m.jobId]);const s=checkSnapshot(check.value,m,'A_CHECKPOINTED',a.proc);
      need(JSON.stringify(cleanSnapshot(s))===JSON.stringify(aReceipt),'CHECKPOINT_CHANGED_DURING_WAIT');
      if(millis(check.db_now)>=millis(s.lease_until)){dbLeaseObservedAt=new Date(millis(check.db_now)).toISOString();break;}await delay(Math.min(500,left(deadline)));}
    proveGone(a.proc);b=startChild('b',deadline);const att=makeExitAttestation(m,key,supervisor,a.proc,b.proc,{signal,exitCode,killRequestedAt,exitedAt},before.source_events[2].event_id,before.lease_until,dbLeaseObservedAt);
    const exitRef=persistBytes(m,'exit-attestation',Buffer.from(att.envelope));need(exitRef===att.ref,'EXIT_ATTESTATION_HASH_MISMATCH');
    const [bMessage]=await b.assign(m,raw,a.proc,exitRef,att.envelope);
    const bReceipt=checkChildMessage(bMessage,'b',b.proc);const [bExit,bSig]=await b.exit;
    need(bExit===0&&bSig===null,'B_PROCESS_EXIT_MISMATCH');
    const final=await db.call('snapshot',[m.jobId]);const s=checkSnapshot(final.value,m,'COMPLETED',b.proc,a.proc,exitRef,att.envelope);
    need(JSON.stringify(bReceipt)===JSON.stringify(cleanSnapshot(s)),'FINAL_READBACK_MISMATCH');
    const finalRef=writeReceipt(m,'source-completion',{supervisor,workerA:a.proc,workerB:b.proc,actualSigkill:true,leaseExpiredByDbClock:true,exitEvidenceRef:exitRef,source:cleanSnapshot(s),checkpointCount:1,resultCount:1,ackClaimed:false});
    return {status:'SOURCE_COMPLETED_AWAITING_HUB_ACK',jobId:m.jobId,hubTaskId:m.hubTaskId,resultId:s.result_id,checkpoint:53,result:67,fences:[1,2],actualSigkill:true,exitEvidenceRef:exitRef,sourceCompletionRef:finalRef,checkpointCount:1,resultCount:1,ackClaimed:false};
  }finally{await reap(a);await reap(b);if(db)await db.close();}
}

if(process.argv[1]&&fileURLToPath(import.meta.url)===process.argv[1]){
  const mode=process.argv[2];
  if(mode==='--worker-a'||mode==='--worker-b'){
    workerMain(mode.at(-1)).catch(()=>{try{process.send?.({ok:false});}catch{}process.exit(1);});
  }else{
    supervisorMain().then(x=>console.log(JSON.stringify(x))).catch(e=>{console.log(JSON.stringify({status:'HOLD_NO_RETRY',reason:e instanceof Hold?e.code:'UNKNOWN_OUTCOME'}));process.exitCode=1;});
  }
}
