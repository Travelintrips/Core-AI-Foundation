// CST-DEV QA only. Reuses the reviewed native client; no dispatch, claim,
// credential issuance, persistent writes outside the existing receipt port,
// or registration in an active runtime. A matching result is evidence only.
import {runNativeSopProducer,runNativeSopReceiver} from './local-first-sop-native-client.mjs';

const POLICY_COMMIT='ba367396384838cf99d226d2b68236f690011170';
const fields=['jobId','commandId','correlationId','eventId','repository','branch',
  'environment','policyVersion','policyCommit','baseSha','projectGuidancePath',
  'projectGuidanceBlob','checkpointRef','executorId','leaseId','leaseFence'];
const phases=new Set(['start','resume','handoff']);
function current(ctx,now){
  if(!ctx||ctx.scope!=='SOP_READ_JOB_START_QA'||ctx.nonRecoveryScopeVerified!==true||
     !phases.has(ctx.phase)||ctx.binding?.environment!=='CST-DEV'||
     ctx.binding.policyVersion!=='1.2.2'||ctx.binding.policyCommit!==POLICY_COMMIT||
     !Number.isSafeInteger(ctx.leaseExpiresAtMs)||ctx.leaseExpiresAtMs<=now||
     ctx.activeExecutorCount!==1||
     typeof ctx.binding.jobId!=='string'||/B001[-_ ]?06/i.test(ctx.binding.jobId))
    throw Error('JOB_ENTRY_SOP_SCOPE_DENIED');
  return structuredClone(ctx);
}

// The supervisor, not the job payload, supplies the current binding and
// distinct authenticated transport ports. Native authority still validates
// credential roles and receipt CAS; never treat these callbacks as authority.
export async function prepareSopReadAtJobEntry({readAuthoritativeEntry,
  producerTransport,receiverTransport,readDocument,now=Date.now}){
  if(typeof readAuthoritativeEntry!=='function'||typeof readDocument!=='function'||
     !producerTransport||!receiverTransport||producerTransport===receiverTransport)
    throw Error('JOB_ENTRY_SOP_PORTS_DENIED');
  const initial=current(await readAuthoritativeEntry(),now());
  const producer=await runNativeSopProducer({binding:initial.binding,transport:producerTransport,readDocument,now});
  // No automatic retry of uncertain POST. The independent receiver must be
  // authenticated by the existing authority using its own scoped credential.
  const ack=await runNativeSopReceiver({binding:initial.binding,transport:receiverTransport,
    expectedFingerprint:producer.fingerprint});
  const final=current(await readAuthoritativeEntry(),now());
  if(final.phase!==initial.phase||final.leaseExpiresAtMs!==initial.leaseExpiresAtMs||
     fields.some(k=>final.binding[k]!==initial.binding[k]))
    throw Error('JOB_ENTRY_SOP_CONTEXT_CHANGED');
  // The actual job boundary must still atomically check current job authority,
  // policy, lease/fence and the independently persisted receipt against this
  // exact evidence. This adapter has no job start or execute capability.
  return Object.freeze({stage:'ENTRY_READBACK_MATCH_NOT_EXECUTION_AUTHORITY',
    jobId:ack.jobId,eventId:ack.eventId,fingerprint:ack.fingerprint,
    phase:initial.phase,policyCommit:POLICY_COMMIT,leaseFence:initial.binding.leaseFence});
}
