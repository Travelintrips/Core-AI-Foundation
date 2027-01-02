// SOURCE-ONLY, unmounted. One approved SPORT_CENTER scope, no routes or grant issuance.
// All dependencies (identity, pools, approval manifest, evidence readers, pinned public
// keys) must be composed privately by the trusted server, never supplied by a request.
import {createHash,createPublicKey,verify} from 'node:crypto';
import {createCcrScopeAuthority} from './ccrScopeAuthority.mjs';
import {createCcrPrivatePgBroker} from './ccrPrivatePgBroker.mjs';
import {createCcrOwnerPilot} from './ccrOwnerPilot.mjs';
import {summaryDigest} from './ccrRecordingService.mjs';
const deny=()=>{throw Error('CCR_SPORT_PILOT_DENIED')};
const same=(a,b,ks)=>ks.every(k=>a?.[k]===b?.[k]);
const scopeFields=['ownerId','ownerAuthId','companyId','projectId','consentId','policyVersion'];
const eventFields=[...scopeFields,'eventId','taskId','topic'];
const hash=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
const uuid=x=>typeof x==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(x);
const fresh=(p,t)=>Number.isSafeInteger(p?.verifiedAt)&&Number.isSafeInteger(p?.validUntil)&&p.verifiedAt<=t&&t<p.validUntil&&p.validUntil-p.verifiedAt<=60000;
const summaryOk=x=>typeof x==='string'&&x.length>0&&x.length<=500&&x===x.normalize('NFKC').trim()&&!/[\p{Cc}\p{Cf}]/u.test(x);
const cleanCode=code=>Object.freeze({code,receipt:null,automaticTaskCreation:false,automaticDispatch:false,finalAck:false});
const maxRetention=30*86400000;
function pinnedKey(pem){
 if(typeof pem!=='string'||pem.length>2048||!pem.startsWith('-----BEGIN PUBLIC KEY-----'))deny();
 const k=createPublicKey(pem);if(k.asymmetricKeyType!=='ed25519')deny();
 return k;
}
const keyId=k=>createHash('sha256').update(k.export({type:'spki',format:'der'})).digest('hex');
function decode64(t,max){
 if(typeof t!=='string'||t.length>max||!/^[A-Za-z0-9_-]+$/.test(t))deny();
 const b=Buffer.from(t,'base64url');if(b.toString('base64url')!==t)deny();
 return b;
}
// Fixed algorithm and domain. Verify exact bytes before parsing. Signatures
// authenticate trusted producer statements, not the truth of their content.
function readEnvelope(raw,key,kind,clock){
 try{
  if(!raw||Object.keys(raw).length!==2||!Object.hasOwn(raw,'payload')||!Object.hasOwn(raw,'signature'))deny();
  const bytes=decode64(raw.payload,8192),sig=decode64(raw.signature,88);
  if(sig.length!==64||!verify(null,Buffer.concat([Buffer.from('CCR_SPORT_PILOT_V1:'+kind+':'),bytes]),key,sig))deny();
  const p=JSON.parse(bytes.toString('utf8')),t=clock();
  if(!p||p.environment!=='CST-DEV'||p.audience!=='CCR_SPORT_PILOT_V1'||p.kind!==kind||!fresh(p,t))deny();
  return Object.freeze(p);
 }catch{deny()}
}
export function createCcrSportPilotComposition({environment,enabled=false,approvedScopes=[],currentPolicyVersion,
 verifyIdentity,readSignedEvent,readSignedReview,eventPublicKey,reviewPublicKey,runtimePool,lifecyclePool,clock=Date.now}={}){
 const disabled=Object.freeze({capture:async()=>cleanCode('DISABLED'),read:async()=>cleanCode('DISABLED')});
 // A single reviewed scope only; no General or other project capture in this pilot.
 if(environment!=='CST-DEV'||enabled!==true||!Array.isArray(approvedScopes)||approvedScopes.length!==1||
    typeof verifyIdentity!=='function'||typeof readSignedEvent!=='function'||typeof readSignedReview!=='function'||
    typeof runtimePool?.connect!=='function'||typeof lifecyclePool?.connect!=='function'||runtimePool===lifecyclePool)return disabled;
 const a=Object.freeze(structuredClone(approvedScopes[0]));
 // Narrow this candidate to the proposed synthetic-only DEV pilot. This is
 // an additional restriction, not an authorization or operational scope binding.
 if(a?.topic!=='SPORT_CENTER'||a.optIn!==true||a.companyId!=='5'||
    a.projectId!=='CCR_SPORT_CENTER_DEV_PILOT'||a.testDataOnly!==true)return disabled;
 let eventKey,reviewKey;
 try{eventKey=pinnedKey(eventPublicKey);reviewKey=pinnedKey(reviewPublicKey);if(keyId(eventKey)===keyId(reviewKey))return disabled}catch{return disabled}
 const manifest=Object.freeze([a]);
 const runtimeContexts=new WeakMap();
 let broker; // Private composition root. Lifecycle context is never dispatched to runtime.
 const authority=createCcrScopeAuthority({environment,enabled:true,approvedScopes:manifest,currentPolicyVersion,verifyIdentity,clock,
  getLifecycleClient:ctx=>broker(ctx,'lifecycle')});
 async function currentScope(ctx,claim){
  const i=await verifyIdentity(ctx);
  if(!fresh(i,clock())||!same(i,a,['ownerId','ownerAuthId'])||!same(i,claim,['ownerId','ownerAuthId']))deny();
  const s=await authority.resolveScope(ctx,{ownerId:i.ownerId,ownerAuthId:i.ownerAuthId,identityNamespace:'AI_TASK_HUB',
    projectId:claim.projectId,taskId:claim.taskId,action:claim.action});
  if(!same(s,claim,scopeFields)||s.topic!=='SPORT_CENTER'||s.projectOptIn!==true||claim.taskId!==null||!uuid(claim.eventId))deny();
  return {i,s};
 }
 function validEvent(e,s,t){
  if(e.dataClass!=='SYNTHETIC'||!same(e,a,scopeFields)||!same(e,s,eventFields)||e.topic!=='SPORT_CENTER'||e.taskId!==null||
    !uuid(e.eventId)||!Number.isSafeInteger(e.issuedAt)||e.issuedAt>t||e.issuedAt<t-86400000||
    e.explicitGeneral!==false||!['Q&A','DISKUSI','KEPUTUSAN','STATUS'].includes(e.intent)||
    !['ANSWER_ONLY','RECORD_CANDIDATE'].includes(e.recommendation)||!summaryOk(e.summary))deny();
  return Object.freeze({...e,verified:true,source:'OFFICIAL_HUB_DEV_UI',identityNamespace:'AI_TASK_HUB',intentVerified:true});
 }
 async function resolveEvent(ctx,s){
  // Host-owned lookup by exact event ID; no request-supplied proof or arbitrary summary.
  const e=readEnvelope(await readSignedEvent(ctx,Object.freeze({eventId:s.eventId})),eventKey,'EVENT',clock);
  return validEvent(e,{...s,topic:'SPORT_CENTER'},clock());
 }
 async function reviewSummary(ctx,s){
  const r=readEnvelope(await readSignedReview(ctx,Object.freeze({eventId:s.eventId})),reviewKey,'REVIEW',clock);
  if(r.dataClass!=='SYNTHETIC'||!same(r,a,scopeFields)||!same(r,s,['eventId','ownerAuthId','companyId','projectId','policyVersion','reviewDigest'])||
     r.topic!=='SPORT_CENTER'||r.taskId!==null||r.independentReview!==true||r.sensitive!==false||r.untrusted!==false||
     !['BENIGN','READ_ONLY'].includes(r.risk)||!summaryOk(s.summary)||summaryDigest(s.summary)!==s.reviewDigest)deny();
  return Object.freeze({...r,verified:true});
 }
 async function reauthorize(ctx,c){
  const {i,s}=await currentScope(ctx,c);
  let deadline=Math.min(i.validUntil,s.validUntil),fields={ownerId:s.ownerId,companyId:s.companyId,projectId:s.projectId,
    consentId:s.consentId,policyVersion:s.policyVersion,eventId:c.eventId,taskId:null,action:c.action};
  if(c.action==='CAPTURE'){
   const e=await resolveEvent(ctx,{...s,eventId:c.eventId,taskId:null});
   const digest=summaryDigest(e.summary);
   const r=await reviewSummary(ctx,{eventId:e.eventId,ownerAuthId:s.ownerAuthId,companyId:s.companyId,projectId:s.projectId,
     policyVersion:s.policyVersion,summary:e.summary,reviewDigest:digest});
   const expected={topic:'SPORT_CENTER',intent:e.intent,reviewDigest:digest,explicitGeneral:false,eventIssuedAt:e.issuedAt,
     key:hash(['CCR_EVENT_V1',s.companyId,s.ownerId,s.projectId,e.eventId]),
     fingerprint:hash(['CCR_RECORD_V1',s.ownerId,s.companyId,s.projectId,e.topic,null,e.eventId,e.intent,e.summary,s.policyVersion,s.consentId])};
   if(!same(c,expected,Object.keys(expected))||!Number.isSafeInteger(c.expiresAt)||c.expiresAt<=clock()||
     c.expiresAt>s.consentExpiresAt||c.expiresAt>clock()+maxRetention)deny();
   deadline=Math.min(deadline,e.validUntil,r.validUntil);
   fields={...fields,...expected,expiresAt:c.expiresAt};
  }else if(c.action!=='READ')deny();
  if(c.role!=='ccr_dev_runtime'||c.purpose!=='CCR_RECORD'||!Number.isSafeInteger(c.validUntil)||c.validUntil<=clock()||c.validUntil>deadline)deny();
  return {sub:i.ownerAuthId,fields,validUntil:c.validUntil};
 }
 broker=createCcrPrivatePgBroker({environment,enabled:true,runtimePool,lifecyclePool,clock,
  verifyScopedRequest:async(opaque,req)=>{
   if(req.lane==='lifecycle')return authority.verifyGrantReadbackRequest(opaque,req); // No fallback.
   if(req.lane!=='runtime')deny();
   const state=runtimeContexts.get(opaque);
   if(!state||state.used||state.claim.action!==req.action||
       req.name!==(req.action==='CAPTURE'?'ccr_capture_candidate':'ccr_read_candidate'))deny();
   state.used=true; // One RPC only, including failed requests. No lifecycle privileges.
   try{
    const proof=await reauthorize(state.context,state.claim),t=clock();
    if(proof.validUntil<=t)deny();
    // Existing broker validates every exact RPC argument and summary digest against these fields.
    return {verified:true,identityVerified:true,scopeVerified:true,policyVerified:true,summaryReviewVerified:req.action==='CAPTURE',
     claims:{sub:proof.sub,role:'ccr_dev_runtime',env:'CST-DEV',purpose:'CCR_SCOPED_V1',iat:t/1000,exp:proof.validUntil/1000,ccr:proof.fields}};
   }finally{runtimeContexts.delete(opaque)}
  }});
 const pilot=createCcrOwnerPilot({environment,enabled:true,clock,ports:{
  verifyIdentity,resolveScope:authority.resolveScope,resolveEvent,reviewSummary,
  openScopedClient:async(ctx,claim)=>{
   const c=Object.freeze(structuredClone(claim));
   await reauthorize(ctx,c);
   const opaque=Object.freeze({});
   runtimeContexts.set(opaque,{context:ctx,claim:c,used:false});
   return Object.freeze({...c,verified:true,environment:'CST-DEV',verifiedAt:clock(),client:broker(opaque,'runtime')});
  }
 }});
 // Only the two authorized owner operations are exposed. No raw client, token issuer,
 // lifecycle mutation, direct DB access, worker or task creation path is returned.
 return Object.freeze({
  capture:(ctx,s)=>s?.projectId===a.projectId&&s?.taskId===null?pilot.capture(ctx,s):Promise.resolve(cleanCode('DENY_SCOPE')),
  read:(ctx,s)=>s?.projectId===a.projectId&&s?.taskId===null?pilot.read(ctx,s):Promise.resolve(cleanCode('DENY_SCOPE'))
 });
}
