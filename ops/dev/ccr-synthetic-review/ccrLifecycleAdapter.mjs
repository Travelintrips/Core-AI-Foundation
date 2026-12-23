// Source-only, unmounted. Security-critical authority and client factory remain unbound.
const safeId=x=>typeof x==='string'&&/^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/.test(x);
const actions=new Set(['ISSUE','REVOKE','PURGE_EXPIRED']);
const topics=new Set(['GENERAL','AI_TASK','AI_CORE','SPORT_CENTER','BIZPORTAL','TENANT']);
const iso=t=>new Date(t).toISOString();
export function createCcrLifecycleAdapter({environment,enabled=false,verifyApproval,clientForVerifiedContext,clock=Date.now}={}){
 const ready=environment==='CST-DEV'&&enabled===true&&typeof verifyApproval==='function'&&typeof clientForVerifiedContext==='function';
 return async(context,request)=>{
  if(!ready)return {status:'disabled'};
  if(!request||!actions.has(request.action)||!safeId(request.consentId)||!safeId(request.projectId)||
   Object.keys(request).some(k=>!['action','consentId','projectId'].includes(k)))return {status:'denied'};
  try{
   const s=Object.freeze({...request});
   const a=Object.freeze({...await verifyApproval(context,s)});
   const t=clock();
   if(a.verified!==true||a.active!==true||a.lifecycleGrant!==true||a.action!==s.action||
    a.consentId!==s.consentId||a.projectId!==s.projectId||!safeId(a.ownerId)||!safeId(a.companyId)||
    !Number.isSafeInteger(a.validUntil)||a.validUntil<=t||a.validUntil>t+60000)return {status:'denied'};
   let name,p;
   if(s.action==='ISSUE'){
    if(a.scopeVerified!==true||a.policyVerified!==true||a.ownerApprovalVerified!==true||
      !topics.has(a.topic)||!safeId(a.policyVersion)||!safeId(a.approvalRef)||
      typeof a.optIn!=='boolean'||(a.topic!=='GENERAL'&&!a.optIn)||!Number.isSafeInteger(a.expiresAt)||
      a.expiresAt<=t||a.expiresAt>t+30*86400000)return {status:'denied'};
    name='ccr_issue_grant_candidate';
    p={p_consent:a.consentId,p_owner:a.ownerId,p_company:a.companyId,p_project:a.projectId,p_topic:a.topic,
      p_policy:a.policyVersion,p_approval:a.approvalRef,p_opt_in:a.optIn,p_expires:iso(a.expiresAt),p_valid_until:iso(a.validUntil)};
   }else{
    if(a.scopeVerified!==true||a.lifecycleApprovalVerified!==true)return {status:'denied'};
    name='ccr_lifecycle_candidate';
    p={p_action:a.action,p_consent:a.consentId,p_owner:a.ownerId,p_company:a.companyId,p_project:a.projectId,p_valid_until:iso(a.validUntil)};
   }
   const c=await clientForVerifiedContext(context,{...a,operation:a.action});
   if(!c||typeof c.schema!=='function')return {status:'denied'};
   const {data,error}=await c.schema('ai_platform').rpc(name,p);
   if(error)return {status:'unknown_unverified'};
   if(data?.status==='denied'||data?.status==='conflict')return {status:data.status};
   if(data?.consentId!==s.consentId||!['issued','existing','applied'].includes(data?.status))return {status:'unknown_unverified'};
   // Re-acquire scoped client and reverify authorization for a distinct post-transaction read.
   const b=Object.freeze({...await verifyApproval(context,s)});
   const now=clock();
   if(b.verified!==true||b.active!==true||b.lifecycleGrant!==true||b.scopeVerified!==true||
      b.ownerId!==a.ownerId||b.companyId!==a.companyId||b.projectId!==a.projectId||b.consentId!==a.consentId||
      b.action!==a.action||!Number.isSafeInteger(b.validUntil)||b.validUntil<=now||b.validUntil>now+60000)
      return {status:'unknown_unverified'};
   const rb=await clientForVerifiedContext(context,{...b,operation:'LIFECYCLE_READ'});
   const check=await rb.schema('ai_platform').rpc('ccr_lifecycle_readback_candidate',{
      p_consent:a.consentId,p_owner:a.ownerId,p_company:a.companyId,p_project:a.projectId,p_valid_until:iso(b.validUntil)});
   const row=check?.data;
   if(check?.error||!row||row.consentId!==a.consentId)return {status:'unknown_unverified'};
   if(a.action==='ISSUE'&&(row.revoked!==false||row.recordAllowed!==true||row.readAllowed!==true||
      row.topic!==a.topic||row.policyVersion!==a.policyVersion||row.approvalRef!==a.approvalRef||
      row.optIn!==a.optIn||Date.parse(row.expiresAt)!==a.expiresAt))return {status:'unknown_unverified'};
   if(a.action==='REVOKE'&&(row.revoked!==true||row.activeCount!==0||row.pendingPurge!==0))return {status:'unknown_unverified'};
   if(a.action==='PURGE_EXPIRED'&&(row.pendingScrub!==0||row.pendingPurge!==0))return {status:'unknown_unverified'};
   return Object.freeze({status:'verified_local_contract',consentId:s.consentId,action:s.action,receiptType:'CCR_ADMIN_LIFECYCLE'});
  }catch{return {status:'unknown_unverified'}}
 };
}
