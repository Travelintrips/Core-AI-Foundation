// Native OpenClaw coordinator contract for existing AI Task #198.
// No scheduling, credentials, model invocation, generic dispatch or direct DB writes.
// Default disabled. Both ports MUST be existing authenticated, purpose-scoped
// control-plane operations; the submit port must atomically compare revision,
// clearance, exact action and idempotency key against its own authoritative data.
const policyCommit='ba367396384838cf99d226d2b68236f690011170';
const steps=['consolidate-runtime-entries','official-review','controlled-dev-release','new-runtime-acceptance'];
const deny=reason=>Object.freeze({taskId:198,state:'HOLD',reason,submitted:false});
export async function coordinateSop198({env=process.env,readAuthority,submitNext,now=Date.now}={}){
 if(env.CST_SOP198_NATIVE_COORDINATOR!=='1')return deny('DEFAULT_OFF');
 if(env.APP_ENV!=='development'||env.NODE_ENV==='production'||
    env.AI_DEV_SAFE_WORKERS_ENABLED!=='false'||env.AI_DISPATCHER_ENABLED!=='false'||
    env.AI_PRODUCTION_WORKERS_ENABLED!=='false')return deny('ENV_DENIED');
 if(typeof readAuthority!=='function'||typeof submitNext!=='function')return deny('SCOPED_PORT_UNAVAILABLE');
 const ctx=await readAuthority();
 if(ctx?.taskId!==198||ctx.environment!=='CST-DEV'||ctx.purpose!=='SOP_READ_GLOBAL_COORDINATION'||
    ctx.policyVersion!=='1.2.2'||ctx.policyCommit!==policyCommit||
    ctx.principal!=='openclaw-sop198-coordinator'||typeof ctx.revision!=='string'||!/^[a-f0-9]{64}$/.test(ctx.revision)||
    !Number.isSafeInteger(ctx.observedAtMs)||ctx.observedAtMs>now()||now()-ctx.observedAtMs>30000)
    return deny('AUTHORITATIVE_CONTEXT_DENIED');
 // Mere merge, expired lease, or administrative HOLD cannot establish safety.
 if(ctx.recovery?.job!=='B001-06'||ctx.recovery.state!=='CLEARED_FOR_NONOVERLAP'||
    ctx.recovery.activeLeaseCount!==0||ctx.recovery.activeMigration!==false||
    ctx.recovery.teamLeaderClearanceVerified!==true||ctx.recovery.independentReadbackVerified!==true||
    typeof ctx.recovery.clearanceId!=='string'||!/^[0-9a-f-]{36}$/.test(ctx.recovery.clearanceId))
    return deny('RECOVERY_NONOVERLAP_UNVERIFIED');
 if(ctx.execution?.globalWorkersOff!==true||ctx.execution.prodAuthorized!==false||
    ctx.execution.activeCoordinatorCount!==1||ctx.execution.scopeVerified!==true)
    return deny('EXECUTION_SCOPE_DENIED');
 if(!Array.isArray(ctx.completed)||new Set(ctx.completed).size!==ctx.completed.length||ctx.completed.some(x=>!steps.includes(x)))
    return deny('CHECKPOINT_INVALID');
 const next=steps.find(s=>!ctx.completed.includes(s));
 if(!next)return Object.freeze({taskId:198,state:'COMPLETE_REQUIRES_FINAL_ACK_READBACK',submitted:false});
 if(ctx.completed.some((s,i)=>s!==steps[i]))return deny('CHECKPOINT_OUT_OF_ORDER');
 if(ctx.nextAuthorizedAction!==next||ctx.nextActionAlreadyReserved!==false)return deny('ACTION_NOT_AUTHORIZED_OR_RESERVED');
 const request=Object.freeze({taskId:198,environment:'CST-DEV',purpose:ctx.purpose,action:next,
   expectedRevision:ctx.revision,clearanceId:ctx.recovery.clearanceId,idempotencyKey:'sop198:'+ctx.revision+':'+next});
 // A lost reply is uncertainty, not permission to retry. Caller must reconcile.
 let receipt;try{receipt=await submitNext(request)}catch{return deny('SUBMISSION_UNCERTAIN_RECONCILE_ONLY')}
 if(receipt?.accepted!==true||receipt.taskId!==198||receipt.idempotencyKey!==request.idempotencyKey||
    typeof receipt.receiptId!=='string'||!receipt.receiptId)return deny('SUBMISSION_NOT_VERIFIED');
 return Object.freeze({taskId:198,state:'NEXT_ACTION_RESERVED_NOT_EXECUTION_PASS',action:next,receiptId:receipt.receiptId,submitted:true});
}
