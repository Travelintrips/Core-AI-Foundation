import { recoveryDecision, terminalGate, sopDecision, inboxRecord } from './continuity-policy.mjs';
import { acceptWorkerCallback, conversationDeliveryGate, verifiedConversationAck } from './callback-correlation-gate.mjs';
import { createHash } from 'node:crypto';
import { RecoveryInbox } from './recovery-inbox.mjs';
import { evaluateDevFullContinuityAcceptance } from './dev-full-continuity-acceptance.mjs';
// Adapter connects authenticated registry and dispatcher ports. All effects are injected;
// never invents a ChatGPT conversation binding or acknowledges on behalf of ChatGPT.
export class DevContinuityRuntime {
 constructor({registry, dispatcher, checkpoints, inbox, sopSender, j04Callback, j04Conversation}) {
  Object.assign(this,{registry,dispatcher,checkpoints,inbox,sopSender,j04Callback,j04Conversation});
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
 // No dispatch and no historical bridge rows. The server must wire independent
 // authenticated pairing and per-receipt receiver attestation ports before use.
 async offerJ04ConversationReceipt(commandId,transport) {
  const ports=this.j04Conversation;
  try {
   if(!ports) return {offered:false,reason:'j04_conversation_unavailable'};
   const b=await ports.readDeliveryBinding(commandId);
   if(!validJ04DeliveryBinding(b,commandId)) return {offered:false,reason:'delivery_binding_required'};
   const bytes=await ports.readNativeReceipt(b);
   if(!verifyJ04NativeAck(bytes,b.nativeEvidence)) return {offered:false,reason:'native_evidence_invalid'};
   const pairing=await ports.verifyPairing(transport,b);
   if(!validJ04DeliveryBinding(b,commandId)||!pairedJ04(b,pairing)) return {offered:false,reason:'trusted_browser_pairing_required'};
   const delivery=conversationDeliveryGate({accepted:true,commandId:b.commandId},pairing);
   if(!delivery.allowed) return {offered:false,reason:delivery.reason};
   // Ledger atomically requires the exact prior authenticated worker receipt.
   const stored=ports.receipts.offerConversation(b);
   if(!stored.offered) return {offered:false,reason:stored.acknowledged?'already_acknowledged':'receipt_or_delivery_conflict'};
   return {offered:true,purpose:b.purpose,commandId:b.commandId,callbackId:b.callbackId,resultId:b.resultId,
    responseId:b.responseId,offeredAt:stored.offeredAt,statusCode:'UNKNOWN_UNVERIFIED',conversationAckVerified:false,
    historicalDispatchVerified:false,e2eCode:'UNKNOWN_UNVERIFIED'};
  }catch{return {offered:false,reason:'delivery_verification_unavailable'};}
 }
 async acknowledgeJ04ConversationReceipt(commandId,transport) {
  const ports=this.j04Conversation;
  try {
   if(!ports) return {acknowledged:false,reason:'j04_conversation_unavailable'};
   const b=await ports.readDeliveryBinding(commandId);
   if(!validJ04DeliveryBinding(b,commandId)) return {acknowledged:false,reason:'delivery_binding_required'};
   const bytes=await ports.readNativeReceipt(b);
   if(!verifyJ04NativeAck(bytes,b.nativeEvidence)) return {acknowledged:false,reason:'native_evidence_invalid'};
   const pairing=await ports.verifyPairing(transport,b);
   if(!pairedJ04(b,pairing)) return {acknowledged:false,reason:'trusted_browser_pairing_required'};
   const delivery=conversationDeliveryGate({accepted:true,commandId:b.commandId},pairing);
   // Never derive this proof from a prior handshake, payload flags, a browser URL,
   // or the service token used to ingest the worker receipt.
   const stored=ports.receipts.readConversationOffer(b);
   if(!stored||stored.acknowledged) return {acknowledged:false,reason:'not_offered_or_duplicate'};
   const ack=await ports.verifyReceiver(transport,b,{offeredAt:stored.offeredAt});
   if(!validJ04DeliveryBinding(b,commandId)||!ack||ack.receiverAuthenticated!==true||ack.attestationVerified!==true||ack.ownerChannel!==b.ownerChannel||ack.callbackId!==b.callbackId||ack.resultId!==b.resultId||
      !verifiedConversationAck({...delivery,responseId:b.responseId},ack))
    return {acknowledged:false,reason:'receipt_receiver_unverified'};
   if(!pairedJ04(b,await ports.verifyPairing(transport,b))||!validJ04DeliveryBinding(b,commandId))
    return {acknowledged:false,reason:'trusted_browser_pairing_required'};
   if(!ports.receipts.acknowledgeConversation({...b,signatureFingerprint:ack.signatureFingerprint,signedObservation:ack.signedObservation})) return {acknowledged:false,reason:'not_offered_or_duplicate'};
   return {acknowledged:true,conversationAckVerified:true,statusCode:'DELIVERY_CONFIRMED',
    historicalDispatchVerified:false,e2eCode:'UNKNOWN_UNVERIFIED',responseId:b.responseId};
  }catch{return {acknowledged:false,reason:'receiver_verification_unavailable'};}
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

// Operator-provisioned, separately governed delivery binding; no caller input creates it.
function validJ04DeliveryBinding(b,commandId) {
 const uuid=/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
 return b?.purpose==='J04_RECEIPT_CONVERSATION_V1'&&b.environment==='DEV'&&b.workerId==='openclaw-pchp-dev'&&
  b.commandId===commandId&&[b.commandId,b.callbackId,b.responseId,b.conversationId].every(v=>typeof v==='string'&&uuid.test(v))&&
  typeof b.ownerChannel==='string'&&/^ai-engine-oauth:[a-f0-9]{64}$/.test(b.ownerChannel)&&
  typeof b.resultId==='string'&&/^[a-f0-9]{64}$/.test(b.resultId)&&b.nativeEvidence?.sha256===b.resultId&&
  [b.nativeEvidence.sessionId,b.nativeEvidence.executionRunId,b.nativeEvidence.ackRunId].every(v=>typeof v==='string'&&uuid.test(v))&&Number.isSafeInteger(b.expiresAt)&&b.expiresAt>Date.now();
}
function pairedJ04(b,p) {
 return p?.active===true&&p.trustedIssuerVerified===true&&p.browserOwnershipVerified===true&&p.chatSessionIdVerified===true&&p.environment==='DEV'&&p.ownerChannel===b.ownerChannel&&p.conversationId===b.conversationId&&p.workerId===b.workerId;
}
