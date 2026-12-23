/** Unmounted source-only repository. No SDK import, no endpoint/credential, no client factory implementation. */
const iso = t => new Date(t).toISOString();
const mapRow = r => r && ({
  recordId:r.record_id,eventId:r.event_id,ownerId:r.owner_id,companyId:r.company_id,projectId:r.project_id,
  topic:r.topic,taskId:r.task_id,intent:r.intent,summary:r.summary,policyVersion:r.policy_version,
  consentId:r.consent_id,createdAt:Date.parse(r.created_at),expiresAt:Date.parse(r.expires_at),
  key:r.event_key,fingerprint:r.fingerprint,deleted:r.deleted_at!==null
});
const same = (r,g) => r && r.ownerId===g.ownerId && r.companyId===g.companyId && r.projectId===g.projectId &&
  r.eventId===g.eventId && r.taskId===g.taskId && r.consentId===g.consentId && r.policyVersion===g.policyVersion;
export function createCcrSupabaseRepository({environment,enabled=false,clientForVerifiedContext,resolveEventProof,clock=Date.now}={}) {
  // Client factory must verify server-authenticated subject + exact scoped JWT role, not admin/service-role.
  const ready = environment==='CST-DEV' && enabled===true &&
    typeof clientForVerifiedContext==='function' && typeof resolveEventProof==='function';
  async function client(context,g){
    if(!ready) throw Error('CCR_DISABLED');
    if(!Number.isSafeInteger(g.validUntil) || g.validUntil<=clock()) throw Error('CCR_STALE');
    const c=await clientForVerifiedContext(context,g);
    if(!c || typeof c.schema!=='function') throw Error('CCR_NO_SCOPED_CLIENT');
    return c.schema('ai_platform');
  }
  async function readAuthorized(_selectors,g,context) {
    const db=await client(context,{...g,purpose:'CCR_READ'});
    const {data,error}=await db.rpc('ccr_read_candidate',{
      p_event_id:g.eventId,p_owner_id:g.ownerId,p_company_id:g.companyId,p_project_id:g.projectId,
      p_task_id:g.taskId,p_consent_id:g.consentId,p_policy_version:g.policyVersion,p_valid_until:iso(g.validUntil)
    });
    if(error) throw Error('CCR_READ_UNVERIFIED');
    const row=mapRow(data);
    return same(row,g)?row:null;
  }
  async function commitAndReadback(record,g,context) {
    const db=await client(context,{...g,expiresAt:record.expiresAt});
    // Proof resolver is unimplemented; must bind event/actor/scope, intent, reviewed summary and explicit General request.
    const e=await resolveEventProof(context,g,record);
    if(!e || e.verified!==true || !same(e,g) || e.reviewDigest!==g.reviewDigest ||
      !Number.isSafeInteger(e.issuedAt) || e.issuedAt>clock() || e.issuedAt<clock()-86400000 ||
      (record.topic==='GENERAL' && e.explicitGeneral!==true) || !same(record,g)) return {status:'denied'};
    const p={ownerId:record.ownerId,companyId:record.companyId,projectId:record.projectId,topic:record.topic,taskId:record.taskId,
      eventId:record.eventId,intent:record.intent,summary:record.summary,policyVersion:record.policyVersion,consentId:record.consentId,
      expiresAt:record.expiresAt,key:record.key,fingerprint:record.fingerprint};
    const {data,error}=await db.rpc('ccr_capture_candidate',{p_record:p,p_event_issued_at:iso(e.issuedAt),
      p_explicit_general:e.explicitGeneral===true,p_review_digest:g.reviewDigest,p_valid_until:iso(g.validUntil)});
    if(error) throw Error('CCR_COMMIT_UNVERIFIED');
    if(data?.status==='conflict'||data?.status==='denied') return {status:data.status};
    const initial=mapRow(data?.record);
    if(!['inserted','existing'].includes(data?.status)||!same(initial,g)) throw Error('CCR_RECEIPT_UNVERIFIED');
    // Separate read after completion of capture RPC; no success if authority/readback fails.
    const row=await readAuthorized(null,g,context);
    if(!row||row.recordId!==initial.recordId||row.fingerprint!==initial.fingerprint||
      row.expiresAt!==initial.expiresAt||row.fingerprint!==record.fingerprint||
      row.summary!==record.summary||row.key!==record.key) throw Error('CCR_READBACK_UNVERIFIED');
    return {status:data.status,record:row};
  }
  return Object.freeze({commitAndReadback,readAuthorized});
}
