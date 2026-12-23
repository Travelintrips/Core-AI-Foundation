// Source-only. Never mount in a public route or expose client/rpc to browser code.
// pool and verifyScopedRequest MUST be private, server-owned dependencies.
import {createHash} from "node:crypto";
const lanes = Object.freeze({
 runtime:{login:'ccr_dev_capture_broker',role:'ccr_dev_runtime'},
 lifecycle:{login:'ccr_dev_lifecycle_broker',role:'ccr_dev_lifecycle'}
});
const specs = {
 ccr_capture_candidate:['runtime','CAPTURE','p_record:jsonb p_event_issued_at:timestamptz p_explicit_general:boolean p_review_digest:text p_valid_until:timestamptz'],
 ccr_read_candidate:['runtime','READ','p_event_id:uuid p_owner_id:text p_company_id:text p_project_id:text p_task_id:text p_consent_id:text p_policy_version:text p_valid_until:timestamptz'],
 ccr_issue_grant_candidate:['lifecycle','ISSUE','p_consent:text p_owner:text p_company:text p_project:text p_topic:text p_policy:text p_approval:text p_opt_in:boolean p_expires:timestamptz p_valid_until:timestamptz'],
 ccr_lifecycle_candidate:['lifecycle',null,'p_action:text p_consent:text p_owner:text p_company:text p_project:text p_valid_until:timestamptz'],
 ccr_lifecycle_readback_candidate:['lifecycle','LIFECYCLE_READ','p_consent:text p_owner:text p_company:text p_project:text p_valid_until:timestamptz']
};
const deny=()=>{throw Error('CCR_BROKER_DENIED')};
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const isoMs=x=>typeof x==='string'?Date.parse(x):NaN;
const own=(o,k)=>Object.hasOwn(o,k);
function fields(name,p){
 const base=name==='ccr_read_candidate'
   ?{ownerId:p.p_owner_id,companyId:p.p_company_id,projectId:p.p_project_id,consentId:p.p_consent_id,policyVersion:p.p_policy_version,eventId:p.p_event_id,taskId:p.p_task_id}
   :{ownerId:p.p_owner,companyId:p.p_company,projectId:p.p_project,consentId:p.p_consent};
 if(name==='ccr_capture_candidate'){
  const r=p.p_record;
  return Object.fromEntries([...['ownerId','companyId','projectId','consentId','policyVersion','eventId','taskId','topic','intent','key','fingerprint','expiresAt'].map(k=>[k,r[k]]),
   ['reviewDigest',p.p_review_digest],['explicitGeneral',p.p_explicit_general],['eventIssuedAt',isoMs(p.p_event_issued_at)]]);
 }
 if(name==='ccr_issue_grant_candidate')return {...base,topic:p.p_topic,policyVersion:p.p_policy,approvalRef:p.p_approval,optIn:p.p_opt_in,expiresAt:isoMs(p.p_expires)};
 return base;
}
function validate(c,spec,action,p,name,now){
 const role=lanes[spec[0]].role;
 if(!c||c.role!==role||c.env!=='CST-DEV'||c.purpose!=='CCR_SCOPED_V1'||
    typeof c.sub!=='string'||!uuid.test(c.sub)||!Number.isFinite(c.iat)||!Number.isFinite(c.exp)||
    c.iat*1000>now||c.exp*1000<=now||c.exp-c.iat>60||c.ccr?.action!==action||
    !Number.isFinite(isoMs(p.p_valid_until))||isoMs(p.p_valid_until)<=now||isoMs(p.p_valid_until)>c.exp*1000)deny();
 if(name==='ccr_capture_candidate'){
  const summary=p.p_record?.summary;
  if(typeof summary!=='string'||createHash('sha256').update(JSON.stringify(['CCR_SUMMARY_V1',summary])).digest('hex')!==p.p_review_digest)deny();
 }
 for(const [k,v] of Object.entries(fields(name,p))){
  if(v===undefined||(typeof v==='number'&&!Number.isFinite(v))||!own(c.ccr,k)||c.ccr[k]!==v)deny();
 }
}
export function createCcrPrivatePgBroker({environment,enabled=false,runtimePool,lifecyclePool,verifyScopedRequest,clock=Date.now}={}){
 const ready=environment==='CST-DEV'&&enabled===true&&runtimePool!==lifecyclePool&&
   typeof runtimePool?.connect==='function'&&typeof lifecyclePool?.connect==='function'&&typeof verifyScopedRequest==='function';
 return function clientForVerifiedContext(serverContext,lane){
  if(!ready||!own(lanes,lane))deny();
  const config=lanes[lane],pool=lane==='runtime'?runtimePool:lifecyclePool;
  return Object.freeze({schema(schema){
   if(schema!=='ai_platform')deny();
   return Object.freeze({async rpc(name,params){
    let db, started=false;
    try{
     if(!own(specs,name))deny();
     const spec=specs[name];
     if(spec[0]!==lane||!params||typeof params!=='object')deny();
     const p=structuredClone(params);
     const args=spec[2].split(' ').map(x=>x.split(':'));
     if(Object.keys(p).length!==args.length||args.some(([k])=>!own(p,k)))deny();
     const action=spec[1]??p.p_action;
     if(!spec[1]&&!['REVOKE','PURGE_EXPIRED'].includes(action))deny();
     // This port must independently authenticate and authorize EVERY RPC; never sign request params blindly.
     const proof=await verifyScopedRequest(serverContext,Object.freeze({lane,action,name,params:structuredClone(p)}));
     if(proof?.verified!==true||proof?.identityVerified!==true||proof?.scopeVerified!==true||proof?.policyVerified!==true||
       (action==='CAPTURE'&&proof?.summaryReviewVerified!==true))deny();
     const claims=structuredClone(proof.claims);
     validate(claims,spec,action,p,name,clock());
     db=await pool.connect();
     // Dedicated direct/session login. Reject unexpected role/session before touching CCR.
     const check=(await db.query("SELECT session_user AS login, current_user AS role, nullif(current_setting('request.jwt.claims',true),'') AS claims")).rows[0];
     if(check?.login!==config.login||check?.role!==config.login||check?.claims!==null)deny();
     await db.query('BEGIN ISOLATION LEVEL READ COMMITTED');started=true;
     await db.query('SET LOCAL ROLE '+config.role);
     validate(claims,spec,action,p,name,clock());
     await db.query("SELECT set_config('request.jwt.claims',$1,true)",[JSON.stringify(claims)]);
     const query='SELECT ai_platform.'+name+'('+args.map(([,t],i)=>'$'+(i+1)+'::'+t).join(',')+') AS data';
     const result=await db.query(query,args.map(([k,t])=>t==='jsonb'?JSON.stringify(p[k]):p[k]));
     if(result.rows.length!==1||!own(result.rows[0],'data'))deny();
     await db.query('COMMIT');started=false;
     return {data:result.rows[0].data,error:null};
    }catch{
     if(db&&started)try{await db.query('ROLLBACK')}catch{}
     return {data:null,error:'CCR_RPC_UNVERIFIED'};
    }finally{
     // Destroy even healthy checkout: no cross-request role/claims reuse during limited pilot.
     // node-postgres PoolClient.release(true); dedicated direct/session pool only.
     if(db)db.release(true);
    }
   }});
  }});
 };
}
