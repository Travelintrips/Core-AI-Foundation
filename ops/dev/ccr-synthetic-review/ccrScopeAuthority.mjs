// Source-only owner pilot: project mapping supplied by a reviewed, host-owned
// approval list. Never load approvals from request bodies or classifier output.
// No database grant creation, no direct table access, no public routes.
const TOPICS=new Set(['GENERAL','AI_TASK','AI_CORE','SPORT_CENTER','BIZPORTAL','TENANT']);
const id=x=>typeof x==='string'&&/^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/.test(x);
const uuid=x=>typeof x==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(x);
const same=(a,b,keys)=>keys.every(k=>a?.[k]===b?.[k]);
const deny=()=>{throw Error('CCR_SCOPE_DENIED')};
const fresh=(x,t)=>Number.isSafeInteger(x?.verifiedAt)&&Number.isSafeInteger(x?.validUntil)&&x.verifiedAt<=t&&t<x.validUntil&&x.validUntil-x.verifiedAt<=60000;
const scopeKeys=['ownerId','ownerAuthId','projectId'];
const MAX=30*86400000;
export function createCcrScopeAuthority({environment,enabled=false,approvedScopes=[],currentPolicyVersion,verifyIdentity,getLifecycleClient,clock=Date.now}={}){
 const entries=Array.isArray(approvedScopes)?structuredClone(approvedScopes):[];
 const validEntry=e=>e&&id(e.ownerId)&&uuid(e.ownerAuthId)&&id(e.companyId)&&id(e.projectId)&&id(e.consentId)&&
  TOPICS.has(e.topic)&&id(e.policyVersion)&&e.policyVersion===currentPolicyVersion&&id(e.approvalRef)&&
  Number.isSafeInteger(e.approvedAt)&&Number.isSafeInteger(e.expiresAt)&&e.approvedAt>0&&e.expiresAt>e.approvedAt&&e.expiresAt-e.approvedAt<=MAX&&
  (e.topic==='GENERAL'?e.optIn===false:e.optIn===true);
 // Ambiguous scope/consent IDs are never selected by first match.
 const scopes=new Set(),consents=new Set();let valid=Array.isArray(approvedScopes)&&entries.length>0;
 for(const e of entries){
  if(!validEntry(e)){valid=false;continue}
  const key=JSON.stringify([e.ownerAuthId,e.ownerId,e.projectId]);
  if(scopes.has(key)||consents.has(e.consentId))valid=false;
  scopes.add(key);consents.add(e.consentId);Object.freeze(e);
 }
 const ready=environment==='CST-DEV'&&enabled===true&&valid&&id(currentPolicyVersion)&&
  typeof verifyIdentity==='function'&&typeof getLifecycleClient==='function';
 const pending=new WeakMap();
 async function identity(context){
  const i=await verifyIdentity(context);const t=clock();
  if(!fresh(i,t)||i.environment!=='CST-DEV'||i.purpose!=='CCR_OWNER_PILOT'||i.source!=='OFFICIAL_HUB_DEV_UI'||
    i.identityNamespace!=='AI_TASK_HUB'||i.appVerified!==true||i.providerVerified!==true||i.canonicalMappingVerified!==true||
    i.currentOwnerVerified!==true||i.active!==true||i.role!=='super_admin'||!id(i.ownerId)||!uuid(i.ownerAuthId)||
    i.ownerId!==i.hubUserId||i.ownerId!==i.providerPinnedHubUserId)deny();
  return i;
 }
 const active=(e,t)=>e.approvedAt<=t&&t<e.expiresAt;
 // Only the exact opaque in-process scope-read request can obtain LIFECYCLE_READ.
 // Dispatch exclusively to this method for that context; no fallback on denial.
 async function verifyGrantReadbackRequest(opaque,req){
  const x=pending.get(opaque);
  if(!ready||!x||x.used||req?.lane!=='lifecycle'||req.action!=='LIFECYCLE_READ'||req.name!=='ccr_lifecycle_readback_candidate')deny();
  x.used=true;
  const i=await identity(x.context),e=x.entry,t=clock(),p=req.params;
  if(!same(i,e,['ownerId','ownerAuthId'])||!active(e,t)||t>=x.deadline||i.validUntil<x.deadline||
    !p||p.p_consent!==e.consentId||p.p_owner!==e.ownerId||p.p_company!==e.companyId||p.p_project!==e.projectId||
    p.p_valid_until!==new Date(x.deadline).toISOString())deny();
  return Object.freeze({verified:true,identityVerified:true,scopeVerified:true,policyVerified:true,claims:{
    sub:i.ownerAuthId,role:'ccr_dev_lifecycle',env:'CST-DEV',purpose:'CCR_SCOPED_V1',iat:t/1000,exp:x.deadline/1000,
    ccr:{action:'LIFECYCLE_READ',ownerId:e.ownerId,companyId:e.companyId,projectId:e.projectId,consentId:e.consentId}
  }});
 }
 async function resolveScope(context,selector){
  if(!ready||!selector||!['CAPTURE','READ'].includes(selector.action)||selector.identityNamespace!=='AI_TASK_HUB'||
   !id(selector.projectId)||selector.taskId!==null)deny(); // Owner-only pilot, no task attachment.
  const s=Object.freeze({...selector}),i=await identity(context);
  if(!same(i,s,['ownerId','ownerAuthId']))deny();
  const start=clock(),e=entries.find(x=>same(x,s,scopeKeys)&&active(x,start));
  if(!e)deny();
  const deadline=Math.min(i.validUntil,e.expiresAt,start+60000);
  const opaque=Object.freeze({});pending.set(opaque,{context,entry:e,deadline,used:false});
  try{
   const c=await getLifecycleClient(opaque);
   const r=await c.schema('ai_platform').rpc('ccr_lifecycle_readback_candidate',{
    p_consent:e.consentId,p_owner:e.ownerId,p_company:e.companyId,p_project:e.projectId,p_valid_until:new Date(deadline).toISOString()
   });
   const observed=clock(),g=r?.data;
   if(!pending.get(opaque)?.used||r?.error||!g||observed>=deadline||!active(e,observed)||
      !same(g,e,['consentId','topic','policyVersion','approvalRef','optIn'])||
      g.revoked!==false||g.recordAllowed!==true||g.readAllowed!==true||Date.parse(g.expiresAt)!==e.expiresAt||
      g.pendingScrub!==0||g.pendingPurge!==0)deny();
   // No granted_at in current RPC. Report an observation, not an invented timestamp.
   // SQL independently checks actual granted_at, revoked_at and scope at commit/read.
   return Object.freeze({ownerId:e.ownerId,ownerAuthId:e.ownerAuthId,companyId:e.companyId,projectId:e.projectId,taskId:null,
    consentId:e.consentId,policyVersion:e.policyVersion,topic:e.topic,identityNamespace:'AI_TASK_HUB',
    purpose:'CCR_RECORD',consentPurpose:'CCR_RECORD',verified:true,active:true,scopeVerified:true,consentScopeVerified:true,
    policyEnabled:true,consentRevoked:false,privacyExcluded:false,readGrant:true,recordGrant:true,projectOptIn:e.optIn,
    consentObservedAt:observed,consentExpiresAt:e.expiresAt,verifiedAt:observed,validUntil:deadline});
  }finally{pending.delete(opaque)}
 }
 return Object.freeze({resolveScope,verifyGrantReadbackRequest});
}
