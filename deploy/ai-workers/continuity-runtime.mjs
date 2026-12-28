import { recoveryDecision, terminalGate, sopDecision, inboxRecord } from './continuity-policy.mjs';
import { acceptWorkerCallback } from './callback-correlation-gate.mjs';
import { createHash } from 'node:crypto';
import { RecoveryInbox } from './recovery-inbox.mjs';
import { evaluateDevFullContinuityAcceptance } from './dev-full-continuity-acceptance.mjs';
// Adapter connects authenticated registry and dispatcher ports. All effects are injected;
// never invents a ChatGPT conversation binding or acknowledges on behalf of ChatGPT.
export class DevContinuityRuntime {
 constructor({registry, dispatcher, checkpoints, inbox, sopSender, j04Callback}) {
  Object.assign(this,{registry,dispatcher,checkpoints,inbox,sopSender,j04Callback});
 }
 // The trusted ports must authenticate the transport (not payload flags), resolve
 // an existing durable command, and read the original receipt from custody.
 // This is a receipt-only path: no dispatch, replay, browser delivery or release.
 async acceptJ04Callback(event, transport) {
  const ports=this.j04Callback;
  if(!ports || event?.environment!=='DEV') return {accepted:false,reason:'j04_dev_callback_unavailable'};
  try {
   const principal=await ports.authenticateWorker(transport);
   if(!principal?.workerId || principal.environment!=='DEV') return {accepted:false,reason:'unauthenticated_worker'};
   const command=await ports.findCommand(event.commandId);
   if(!command || command.kind!=='J04_NATIVE_ACK' || command.workerId!==principal.workerId ||
      command.state!=='DISPATCHED') return {accepted:false,reason:'command_binding_required'};
   const receipt=acceptWorkerCallback(command,event,{isAuthenticatedWorker:true});
   if(!receipt.accepted) return receipt;
   const binding=command.nativeEvidence;
   if(!binding || event.executionRunId!==binding.executionRunId ||
      event.sessionId!==binding.sessionId || event.ackRunId!==binding.ackRunId ||
      event.resultId!==binding.sha256) return {accepted:false,reason:'native_binding_mismatch'};
   const bytes=await ports.readNativeReceipt(command);
   if(!verifyJ04NativeAck(bytes,binding)) return {accepted:false,reason:'native_evidence_invalid'};
   const persisted=ports.receipts.claim({environment:'DEV',commandId:receipt.commandId,
    callbackId:receipt.callbackId,resultId:receipt.resultId,authenticated:true,correlationVerified:true,uniqueResult:true});
   if(!persisted.accepted) return persisted;
   return {...receipt,nativeAckVerified:true,statusCode:'CALLBACK_RECEIVED',
    e2eCode:'UNKNOWN_UNVERIFIED',conversationAckVerified:false};
  } catch {
   return {accepted:false,reason:'callback_verification_unavailable'};
  }
 }
 async recover({sourceWorkerId,job,now=Date.now()}) {
  if(job?.environment!=='DEV') return {action:'BLOCKED',reason:'environment'};
  const source=await this.registry.get(sourceWorkerId);
  const candidates=await this.registry.list();
  const decision=recoveryDecision({worker:source,candidates,job,now});
  if(decision.action!=='RECOVER') return decision;
  const lease=this.checkpoints.claimResume(job.jobId,decision.targetWorkerId);
  if(!lease || lease.checkpointSha!==job.commitSha) return {action:'WAIT',reason:'checkpoint_lease'};
  // Dispatcher must authenticate the target and return an auditable command reference.
  const dispatched=await this.dispatcher.dispatch({jobId:job.jobId,targetWorkerId:decision.targetWorkerId,checkpointSha:job.commitSha,leaseOwner:decision.targetWorkerId});
  return {action:'DISPATCHED',jobId:job.jobId,commandId:dispatched.commandId,targetWorkerId:decision.targetWorkerId};
 }
 async blocker(event) {
  const decision=sopDecision(event);
  if(!decision.send) return {sent:false};
  const receipt=await this.sopSender.send({...decision,event});
  return {sent:Boolean(receipt?.deliveryId),deliveryId:receipt?.deliveryId??null,ackVerified:receipt?.ackVerified===true};
 }
 terminal(job,event) {
  if(event?.environment!=='DEV'||event.jobId!==job.jobId) return {accepted:false,reason:'environment_or_job_mismatch'};
  if(event.status==='COMPLETED') {
   const gate=terminalGate(job);
   if(!gate.allowed)return {accepted:false,reason:gate.reason};
   if(job.acceptanceContract==='DEV_FULL_CONTINUITY_V1') {
    const full=evaluateDevFullContinuityAcceptance(job);
    if(!full.allowed)return {accepted:false,reason:full.reason,missing:full.missing,status:'RUNNING'};
   }
  }
  const item=inboxRecord(event);
  if(!item)return {accepted:false,reason:'invalid_terminal_event'};
  const stored=this.inbox.enqueue(event);
  return {accepted:true,key:stored.dedupe_key,deliveryVerified:Boolean(stored.delivered_at),ackVerified:Boolean(stored.acked_at)};
 }
 acknowledge(key,binding) {
  if(!binding?.verified || !binding?.attestationVerified || binding?.environment!=='DEV' || !binding.conversationId) return false;
  return this.inbox.ack(key,binding.conversationId);
 }
}

// Verify the native terminal receipt against a trusted binding, never against
// client-chosen hashes or IDs. The execution run is separately bound in the
// durable command; the native ACK document alone does not attest that link.
export function verifyJ04NativeAck(bytes,binding) {
 if(!Buffer.isBuffer(bytes) || bytes.length>65536 ||
    !/^[a-f0-9]{64}$/.test(binding?.sha256??'') ||
    createHash('sha256').update(bytes).digest('hex')!==binding.sha256 ||
    !binding.sessionId || !binding.executionRunId || !binding.ackRunId ||
    binding.executionRunId===binding.ackRunId) return false;
 try {
  const x=JSON.parse(bytes.toString('utf8')), m=x.result?.meta, a=m?.agentMeta, t=a?.terminalReceipt;
  const expected='J04_FINAL_ACK hostname=pchp exitCode=0';
  return x.status==='ok' && x.summary==='completed' && x.runId===binding.ackRunId &&
   a?.sessionId===binding.sessionId && a.provider==='j04-local' && a.model==='qwen3:4b' &&
   t?.runId===binding.ackRunId && t.sessionId===binding.sessionId &&
   t.requested?.provider==='j04-local' && t.requested?.model==='qwen3:4b' &&
   t.effective?.provider==='j04-local' && t.effective?.model==='qwen3:4b' &&
   t.effective?.responseModel==='qwen3:4b' && t.rerouted===false &&
   Array.isArray(t.successfulToolNames) && t.successfulToolNames.length===0 &&
   t.terminalDisposition==='visible' && m.aborted===false && m.replayInvalid===false &&
   m.executionTrace?.fallbackUsed===false && m.terminalReply?.disposition==='visible' &&
   m.terminalReply?.text===expected && m.finalAssistantVisibleText===expected;
 } catch {return false;}
}
