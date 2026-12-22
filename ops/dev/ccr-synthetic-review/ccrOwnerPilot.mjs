// Source-only, unmounted; no actual issuer, routes, credentials, or external calls.
// Ports must be server-owned integrations. Never populate their evidence from a request body.
import {createHash} from 'node:crypto';
import {createCcrRecordingService,summaryDigest} from './ccrRecordingService.mjs';
import {createCcrSupabaseRepository} from './ccrSupabaseRepository.mjs';
const id=x=>typeof x==='string'&&/^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/.test(x);
const uuid=x=>typeof x==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(x);
const topics=new Set(['GENERAL','AI_TASK','AI_CORE','SPORT_CENTER','BIZPORTAL','TENANT']);
const same=(a,b,keys)=>keys.every(k=>a[k]===b[k]);
const scopeKeys=['ownerId','ownerAuthId','companyId','projectId','consentId','policyVersion'];
const eventKeys=['eventId','taskId','projectId'];
const deny=()=>{throw Error('CCR_PILOT_DENIED')};
const fresh=(p,t)=>Number.isSafeInteger(p?.verifiedAt)&&Number.isSafeInteger(p?.validUntil)&&p.verifiedAt<=t&&t<p.validUntil&&p.validUntil-p.verifiedAt<=60000;
const cutoff=(...p)=>Math.min(...p.map(x=>x.validUntil));
const hash=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
const brokerFields=['action','eventId','taskId','topic','intent','reviewDigest','explicitGeneral','eventIssuedAt','key','fingerprint','expiresAt'];
export function createCcrOwnerPilot({environment,enabled=false,ports={},clock=Date.now}={}){
 const ready=environment==='CST-DEV'&&enabled===true&&['verifyIdentity','resolveScope','resolveEvent','reviewSummary','openScopedClient'].every(k=>typeof ports[k]==='function');
 const admissions=new WeakMap();
 // Only opaque contexts issued here after an actual trusted identity port check can reach the repo.
 async function identity(serverContext){
  const i=Object.freeze({...await ports.verifyIdentity(serverContext)});
  if(!fresh(i,clock())||i.environment!=='CST-DEV'||i.purpose!=='CCR_OWNER_PILOT'||i.source!=='OFFICIAL_HUB_DEV_UI'||i.identityNamespace!=='AI_TASK_HUB'||
     i.appVerified!==true||i.providerVerified!==true||i.canonicalMappingVerified!==true||i.currentOwnerVerified!==true||
     i.active!==true||i.role!=='super_admin'||!id(i.hubUserId)||
     i.providerPinnedHubUserId!==i.hubUserId||!uuid(i.ownerAuthId)||
     i.ownerId!==i.hubUserId)deny();
  return i;
 }
 async function scoped(ctx,selectors,action){
  const saved=admissions.get(ctx);if(!saved)deny();
  const i=await identity(saved.serverContext);
  if(!same(i,saved.identity,['ownerId','ownerAuthId','hubUserId','identityNamespace']))deny();
  const a=Object.freeze({...await ports.resolveScope(saved.serverContext,Object.freeze({ownerId:i.ownerId,ownerAuthId:i.ownerAuthId,identityNamespace:i.identityNamespace,projectId:selectors.projectId,taskId:selectors.taskId,action}))});
  const t=clock();
  if(!fresh(a,t)||a.verified!==true||a.identityNamespace!=='AI_TASK_HUB'||a.active!==true||a.scopeVerified!==true||a.purpose!=='CCR_RECORD'||
    !same(a,i,['ownerId','ownerAuthId'])||a.projectId!==selectors.projectId||a.taskId!==selectors.taskId||
    !id(a.companyId)||!id(a.projectId)||!id(a.consentId)||!id(a.policyVersion)||!topics.has(a.topic)||
    a.consentScopeVerified!==true||a.policyEnabled!==true||a.consentRevoked!==false||a.privacyExcluded!==false||
    !Number.isSafeInteger(a.consentGrantedAt)||!Number.isSafeInteger(a.consentExpiresAt)||a.consentGrantedAt>t||a.consentExpiresAt<=t||
    (a.topic==='GENERAL'?a.taskId!==null:a.taskId!==null&&a.taskScopeVerified!==true)||
    (a.readGrant!==true||(action==='CAPTURE'&&a.recordGrant!==true)))deny();
  const validUntil=cutoff(i,a);
  if(validUntil<=t)deny();
  const a2=Object.freeze({...a,verifiedAt:t,validUntil,consentPurpose:'CCR_RECORD'});
  if(saved.scope&&!same(saved.scope,a2,[...scopeKeys,'topic','taskId']))deny();
  saved.scope=a2;
  return a2;
 }
 async function event(ctx,s,a){
  const saved=admissions.get(ctx);if(!saved)deny();
  const e=Object.freeze({...await ports.resolveEvent(saved.serverContext,Object.freeze({...s,ownerId:a.ownerId,ownerAuthId:a.ownerAuthId,identityNamespace:a.identityNamespace,companyId:a.companyId,consentId:a.consentId,policyVersion:a.policyVersion}))});
  const t=clock();
  if(!fresh(e,t)||e.verified!==true||e.source!=='OFFICIAL_HUB_DEV_UI'||e.identityNamespace!=='AI_TASK_HUB'||e.topic!==a.topic||
    !same(e,a,scopeKeys)||!same(e,s,eventKeys)||!Number.isSafeInteger(e.issuedAt)||e.issuedAt>t||e.issuedAt<t-86400000||
    e.intentVerified!==true||!['Q&A','DISKUSI','KEPUTUSAN','STATUS'].includes(e.intent)||
    !['ANSWER_ONLY','RECORD_CANDIDATE'].includes(e.recommendation)||
    (a.topic==='GENERAL'?e.explicitGeneral!==true:a.projectOptIn!==true)||
    typeof e.summary!=='string'||!e.summary.length||e.summary.length>500||e.summary!==e.summary.normalize('NFKC').trim()||/[\p{Cc}\p{Cf}]/u.test(e.summary))deny();
  const digest=summaryDigest(e.summary);
  const r=Object.freeze({...await ports.reviewSummary(saved.serverContext,Object.freeze({eventId:e.eventId,ownerAuthId:a.ownerAuthId,companyId:a.companyId,projectId:a.projectId,policyVersion:a.policyVersion,summary:e.summary,reviewDigest:digest}))});
  if(!fresh(r,clock())||r.verified!==true||r.independentReview!==true||r.sensitive!==false||r.untrusted!==false||
    !['BENIGN','READ_ONLY'].includes(r.risk)||r.reviewDigest!==digest||
    !same(r,e,['eventId','ownerAuthId','companyId','projectId','policyVersion']))deny();
  const proof=Object.freeze({...e,reviewDigest:digest,reviewRisk:r.risk,validUntil:cutoff(a,e,r)});
  if(saved.event&&!same(saved.event,proof,[...scopeKeys,...eventKeys,'topic','issuedAt','intent','summary','explicitGeneral','reviewDigest']))deny();
  saved.event=proof;
  return proof;
 }
 const authority={
  capture:async(ctx,s)=>{const a=await scoped(ctx,s,'CAPTURE');const e=await event(ctx,s,a);
   return {...a,...s,validUntil:e.validUntil,eventVerified:true,intentVerified:true,intent:e.intent,recommendation:e.recommendation,
    explicitRecord:e.explicitGeneral===true,contentReviewVerified:true,reviewSensitive:false,reviewUntrusted:false,
    reviewRisk:e.reviewRisk,summary:e.summary,reviewDigest:e.reviewDigest};},
  read:async(ctx,s)=>scoped(ctx,s,'READ')
 };
 const repository=createCcrSupabaseRepository({environment,enabled:ready,clock,
  clientForVerifiedContext:async(ctx,g)=>{
   const saved=admissions.get(ctx);if(!saved)deny();
   const action=g.purpose==='CCR_READ'?'READ':'CAPTURE';
   const a=await scoped(ctx,{projectId:g.projectId,taskId:g.taskId,eventId:g.eventId},action);
   if(!same(a,g,['ownerId','companyId','projectId','consentId','policyVersion'])||g.validUntil<=clock())deny();
   // Issue a single-action, single-event claim through the trusted broker.
   // No summary in the token: the broker binds its exact independently reviewed digest.
   const claim={ownerId:a.ownerId,ownerAuthId:a.ownerAuthId,companyId:a.companyId,projectId:a.projectId,
     consentId:a.consentId,policyVersion:a.policyVersion,eventId:g.eventId,taskId:g.taskId,action,
     purpose:'CCR_RECORD',role:'ccr_dev_runtime',validUntil:Math.min(a.validUntil,g.validUntil)};
   if(action==='CAPTURE'){
    const e=await event(ctx,{projectId:g.projectId,taskId:g.taskId,eventId:g.eventId},a);
    if(e.reviewDigest!==g.reviewDigest||!Number.isSafeInteger(g.expiresAt)||g.expiresAt<=clock()||g.expiresAt>a.consentExpiresAt||g.expiresAt>clock()+30*86400000)deny();
    Object.assign(claim,{topic:e.topic,intent:e.intent,reviewDigest:e.reviewDigest,explicitGeneral:e.explicitGeneral===true,eventIssuedAt:e.issuedAt,expiresAt:g.expiresAt,
      key:hash(['CCR_EVENT_V1',a.companyId,a.ownerId,a.projectId,e.eventId]),
      fingerprint:hash(['CCR_RECORD_V1',a.ownerId,a.companyId,a.projectId,e.topic,g.taskId,e.eventId,e.intent,e.summary,a.policyVersion,a.consentId]),
      validUntil:Math.min(claim.validUntil,e.validUntil)});
   }
   const b=await ports.openScopedClient(saved.serverContext,Object.freeze(claim));
   if(!b||b.verified!==true||b.environment!=='CST-DEV'||b.role!=='ccr_dev_runtime'||b.purpose!=='CCR_RECORD'||
      !fresh(b,clock())||b.validUntil>claim.validUntil||!same(b,a,scopeKeys)||!same(b,claim,brokerFields)||typeof b.client?.schema!=='function')deny();
   return b.client;
  },
  resolveEventProof:async(ctx,g,record)=>{
   const a=await scoped(ctx,{projectId:g.projectId,taskId:g.taskId,eventId:g.eventId},'CAPTURE');
   const e=await event(ctx,{projectId:g.projectId,taskId:g.taskId,eventId:g.eventId},a);
   if(!same(a,g,['ownerId','companyId','projectId','consentId','policyVersion'])||e.reviewDigest!==g.reviewDigest||e.summary!==record.summary||
      e.intent!==record.intent||e.topic!==record.topic||e.validUntil<=clock())deny();
   return {...g,verified:true,issuedAt:e.issuedAt,explicitGeneral:e.explicitGeneral===true};
  }
 });
 const service=createCcrRecordingService({environment,enabled:ready,authority,repository,clock});
 const closed=code=>Object.freeze({code,receipt:null,automaticTaskCreation:false,automaticDispatch:false,finalAck:false});
 async function run(action,serverContext,selectors){
  if(!ready)return closed('DISABLED');
  if(!selectors||!uuid(selectors.eventId)||!id(selectors.projectId)||(selectors.taskId!==null&&!id(selectors.taskId))||
     Object.keys(selectors).some(k=>!['eventId','projectId','taskId'].includes(k)))return closed('DENY_INPUT');
  const s=Object.freeze({eventId:selectors.eventId,projectId:selectors.projectId,taskId:selectors.taskId});
  const ctx=Object.freeze({});
  try{const i=await identity(serverContext);admissions.set(ctx,{serverContext,identity:i});return await service[action](ctx,s)}
  catch{return closed('DENY_AUTHORITY')}
  finally{admissions.delete(ctx)}
 }
 return Object.freeze({capture:(c,s)=>run('capture',c,s),read:(c,s)=>run('read',c,s)});
}
