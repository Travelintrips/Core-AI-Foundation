import test from 'node:test';
import assert from 'node:assert/strict';
import {gitBlobSha} from './local-first-sop-pilot.mjs';
import {prepareSopReadAtJobEntry} from './local-first-sop-job-entry.mjs';

const canonical='Travelintrips/Core-AI-Foundation';
const policyCommit='ba367396384838cf99d226d2b68236f690011170';
const base='1'.repeat(40), fingerprint='a'.repeat(64), now=1_800_000_000_000;
const doc=Buffer.from('Versi 1.2.2 QA fixture\nREAD FIRST LOCAL FIRST SOP_READ\n');
const guide=Buffer.from('synthetic QA guidance');
const binding={jobId:'entry-qa-1',commandId:'cmd-1',correlationId:'corr-1',eventId:'event-1',
  repository:canonical,branch:'develop',environment:'CST-DEV',policyVersion:'1.2.2',
  policyCommit,baseSha:base,projectGuidancePath:'AGENTS.md',projectGuidanceBlob:gitBlobSha(guide),
  checkpointRef:'qa-checkpoint',executorId:'qa-executor',leaseId:'qa-lease',leaseFence:1};
const assignment={...binding,activeExecutorCount:1,approvedActions:['read'],nowMs:now,
  leaseIssuedAtMs:now-1000,leaseExpiresAtMs:now+60000,
  policyPin:{repo:canonical,commit:policyCommit,path:'CST-GLOBAL-DEVELOPMENT-SOP.md',blob:gitBlobSha(doc)},
  projectPin:{repo:canonical,commit:base,path:'AGENTS.md',blob:gitBlobSha(guide)},runbookPins:[]};
function fixture(phase='start'){
  const calls=[];
  const ctx={scope:'SOP_READ_JOB_START_QA',nonRecoveryScopeVerified:true,phase,binding:{...binding},
    activeExecutorCount:1,leaseExpiresAtMs:assignment.leaseExpiresAtMs};
  const ports={now:()=>now,
    readAuthoritativeEntry:async()=>{calls.push('context');return structuredClone(ctx)},
    producerTransport:{getAssignment:async()=>{calls.push('assignment');return structuredClone(assignment)},
      submitReceipt:async r=>{calls.push('submit');assert.equal(r.documents.length,2);return {matched:true,reason:'SOP_READ_ACK_VERIFIED',fingerprint}}},
    receiverTransport:{readAck:async e=>{calls.push('ack');assert.equal(e,binding.eventId);return {jobId:binding.jobId,fingerprint}}},
    readDocument:async p=>{calls.push('read:'+p.path);return p.path==='AGENTS.md'?guide:doc}};
  return {calls,ctx,ports};
}
for(const phase of ['start','resume','handoff'])test(`${phase}: fresh read before matching independent ACK`,async()=>{
  const {calls,ports}=fixture(phase);const result=await prepareSopReadAtJobEntry(ports);
  assert.equal(result.phase,phase);assert.equal(result.stage,'ENTRY_READBACK_MATCH_NOT_EXECUTION_AUTHORITY');
  assert.deepEqual(calls,['context','assignment','read:CST-GLOBAL-DEVELOPMENT-SOP.md','read:AGENTS.md','submit','ack','context']);
  assert.equal(result.fingerprint,fingerprint);
});
test('non-isolated or recovery scope rejected before producer',async()=>{
  const {ctx,ports,calls}=fixture();ctx.nonRecoveryScopeVerified=false;
  await assert.rejects(prepareSopReadAtJobEntry(ports),/SCOPE_DENIED/);assert.deepEqual(calls,['context']);
});
test('outdated policy blocked before reading',async()=>{
  const {ctx,ports,calls}=fixture();ctx.binding.policyVersion='1.2.0';
  await assert.rejects(prepareSopReadAtJobEntry(ports),/SCOPE_DENIED/);assert.deepEqual(calls,['context']);
});
test('receiver must be distinct port',async()=>{
  const {ports,calls}=fixture();ports.receiverTransport=ports.producerTransport;
  await assert.rejects(prepareSopReadAtJobEntry(ports),/PORTS_DENIED/);assert.deepEqual(calls,[]);
});
test('uncertain submission is not replayed',async()=>{
  const {ports,calls}=fixture();ports.producerTransport.submitReceipt=async()=>{calls.push('submit');throw Error('lost response')};
  await assert.rejects(prepareSopReadAtJobEntry(ports),/UNCERTAIN_RECONCILE_NO_RETRY/);
  assert.equal(calls.filter(x=>x==='submit').length,1);assert.ok(!calls.includes('ack'));
});
test('mismatching independent ACK fails closed',async()=>{
  const {ports}=fixture();ports.receiverTransport.readAck=async()=>({jobId:binding.jobId,fingerprint:'b'.repeat(64)});
  await assert.rejects(prepareSopReadAtJobEntry(ports),/INDEPENDENT_ACK_MISMATCH/);
});
test('lease fence change before entry evidence blocks',async()=>{
  const {ctx,ports}=fixture();ports.receiverTransport.readAck=async()=>{ctx.binding.leaseFence=2;return {jobId:binding.jobId,fingerprint}};
  await assert.rejects(prepareSopReadAtJobEntry(ports),/CONTEXT_CHANGED/);
});
test('lease expiry after ACK blocks',async()=>{
  const {ctx,ports}=fixture();ports.receiverTransport.readAck=async()=>{ctx.leaseExpiresAtMs=now;return {jobId:binding.jobId,fingerprint}};
  await assert.rejects(prepareSopReadAtJobEntry(ports),/SCOPE_DENIED/);
});
