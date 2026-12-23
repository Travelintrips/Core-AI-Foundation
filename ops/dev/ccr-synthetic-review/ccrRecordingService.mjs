/**
 * CCR candidate — source-only, unmounted, default OFF.
 * No runtime adapter, route, DB SDK, model call or execution integration.
 * Authority AND repository ports must be reviewed independent server implementations.
 * Authentication context is opaque, never a JSON body or a prompt assertion.
 */
import { createHash } from 'node:crypto';
export const MAX_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const TOPICS = new Set(['GENERAL','AI_TASK','AI_CORE','SPORT_CENTER','BIZPORTAL','TENANT']);
const INTENTS = new Set(['Q&A','DISKUSI','KEPUTUSAN','STATUS']);
const ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const id = v => typeof v === 'string' && ID.test(v);
const uuid = v => typeof v === 'string' && UUID.test(v);
const time = v => Number.isSafeInteger(v) && v > 0;
const hash = v => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const result = (code, receipt = null) => Object.freeze({ code, receipt, automaticTaskCreation:false, automaticDispatch:false, finalAck:false });
const selectorsOk = s => s && Object.keys(s).every(k => ['eventId','projectId','taskId'].includes(k)) &&
  uuid(s.eventId) && id(s.projectId) && (s.taskId === null || id(s.taskId));
const summaryOk = s => typeof s === 'string' && s.length > 0 && s.length <= 500 &&
  s === s.normalize('NFKC').trim() && !/[\p{Cc}\p{Cf}]/u.test(s);
// This only validates shape, NOT sensitivity: review must bind exact normalized content.
export const summaryDigest = s => hash(['CCR_SUMMARY_V1',s]);
const scopeOk = (a, s) => a && a.verified === true && a.active === true &&
  id(a.ownerId) && id(a.companyId) && a.projectId === s.projectId && id(a.projectId) &&
  TOPICS.has(a.topic) && id(a.policyVersion) && id(a.consentId) &&
  a.consentRevoked === false && a.policyEnabled === true &&
  a.consentPurpose === 'CCR_RECORD' && a.consentScopeVerified === true &&
  a.privacyExcluded === false;
// Legacy trusted issuance evidence remains supported. A current scoped DB
// readback may instead prove consent at an observed instant without claiming granted_at.
export const consentEvidenceFresh = (a, now) => time(a.consentExpiresAt) && now < a.consentExpiresAt &&
  (Object.hasOwn(a,'consentObservedAt')
    ? time(a.consentObservedAt) && a.consentObservedAt <= now && now-a.consentObservedAt <= 60_000
    : time(a.consentGrantedAt) && a.consentGrantedAt <= now);
const authorityFresh = (a, now) => time(now) && time(a.verifiedAt) && time(a.validUntil) &&
  a.verifiedAt <= now && now < a.validUntil && a.validUntil - a.verifiedAt <= 60_000 &&
  consentEvidenceFresh(a,now);
const taskOk = (a,s) => a.topic === 'GENERAL' ? s.taskId === null && a.taskId === null :
  a.taskId === s.taskId && (s.taskId === null || a.taskScopeVerified === true);
const canonical = r => [r.ownerId,r.companyId,r.projectId,r.topic,r.taskId,r.eventId,r.intent,r.summary,r.policyVersion,r.consentId];
const fingerprint = r => hash(['CCR_RECORD_V1',...canonical(r)]);
const matching = (r, expected, now) => r && id(r.recordId) && r.key === expected.key &&
  r.fingerprint === expected.fingerprint && fingerprint(r) === expected.fingerprint &&
  time(r.createdAt) && time(r.expiresAt) && r.createdAt <= now && r.expiresAt > now &&
  r.expiresAt <= r.createdAt + MAX_RETENTION_MS && r.expiresAt <= expected.expiresAt &&
  r.deleted === false && summaryOk(r.summary);
const safeReceipt = r => Object.freeze({ recordId:r.recordId, eventId:r.eventId, projectId:r.projectId,
  taskId:r.taskId, expiresAt:r.expiresAt, persisted:true, readbackVerified:true, type:'CCR_ADMIN_RECORD' });

/**
 * Ports, deliberately unbound:
 * authority.capture(context, selectors) resolves an authenticated event, scope, grant,
 * policy, consent, classification, task correlation and exact-summary human/policy review.
 * authority.read(context, selectors) resolves current scoped read permission/consent.
 * repository.commitAndReadback(record, guard, context) MUST atomically revalidate
 * guards in authoritative storage at commit/readback, dedupe unique scoped event
 * in a transaction, return conflict for different fingerprint, never overwrite.
 * repository.readAuthorized(selectors, guard, context) MUST enforce same current
 * guards at query time and suppress expired/revoked/deleted rows. Purge external.
 * No implementation of these ports is provided or implied.
 */
export function createCcrRecordingService({ environment, enabled = false, authority, repository, clock = Date.now } = {}) {
  const ready = environment === 'CST-DEV' && enabled === true &&
    typeof authority?.capture === 'function' && typeof authority?.read === 'function' &&
    typeof repository?.commitAndReadback === 'function' && typeof repository?.readAuthorized === 'function';
  async function capture(context, selectors) {
    if (!ready) return result('DISABLED');
    if (!selectorsOk(selectors)) return result('DENY_INPUT');
    // Copy selectors to prevent mutation while awaiting authorized resolution.
    const s = Object.freeze({eventId:selectors.eventId,projectId:selectors.projectId,taskId:selectors.taskId});
    try {
      const a = Object.freeze({...await authority.capture(context,s)});
      const now = clock();
      if (!scopeOk(a,s) || !authorityFresh(a,now) || a.recordGrant !== true) return result('DENY_AUTHORITY');
      if (!taskOk(a,s) || a.eventId !== s.eventId || a.eventVerified !== true) return result('DENY_CORRELATION');
      if (a.intentVerified !== true || !INTENTS.has(a.intent) ||
          !['ANSWER_ONLY','RECORD_CANDIDATE'].includes(a.recommendation)) return result('DENY_INTENT');
      if (a.topic === 'GENERAL' ? a.explicitRecord !== true : a.projectOptIn !== true) return result('DENY_OPT_IN');
      if (a.contentReviewVerified !== true || a.reviewSensitive !== false || a.reviewUntrusted !== false ||
          !['BENIGN','READ_ONLY'].includes(a.reviewRisk) || !summaryOk(a.summary) ||
          a.reviewDigest !== summaryDigest(a.summary)) return result('DENY_CONTENT');
      const expiresAt = Math.min(now + MAX_RETENTION_MS, a.consentExpiresAt);
      if (!time(expiresAt) || expiresAt <= now) return result('DENY_RETENTION');
      const record = {
        ownerId:a.ownerId, companyId:a.companyId, projectId:a.projectId, topic:a.topic,
        taskId:s.taskId, eventId:s.eventId, intent:a.intent, summary:a.summary,
        policyVersion:a.policyVersion, consentId:a.consentId, createdAt:now, expiresAt,
        deleted:false,
      };
      // Event identity is independent of GPT account/conversation; scope is never inferred from the event.
      record.key = hash(['CCR_EVENT_V1',a.companyId,a.ownerId,s.projectId,s.eventId]);
      record.fingerprint = fingerprint(record);
      const guard = Object.freeze({ownerId:a.ownerId,companyId:a.companyId,projectId:a.projectId,
        consentId:a.consentId,policyVersion:a.policyVersion,validUntil:a.validUntil,
        consentExpiresAt:a.consentExpiresAt, eventId:s.eventId, taskId:s.taskId,
        purpose:'CCR_RECORD', reviewDigest:a.reviewDigest});
      const out = await repository.commitAndReadback(Object.freeze(record),guard,context);
      if (out?.status === 'conflict') return result('CONFLICT');
      if (out?.status === 'denied') return result('DENY_AT_COMMIT');
      const verifiedAt = clock();
      if (!['inserted','existing'].includes(out?.status) || !authorityFresh(a,verifiedAt) ||
          !matching(out.record,record,verifiedAt)) return result('UNKNOWN_UNVERIFIED');
      // A retry must not extend expiry. The adapter MUST use atomic immutable records.
      return result(out.status === 'inserted' ? 'RECORDED_VERIFIED' : 'ALREADY_RECORDED_VERIFIED',safeReceipt(out.record));
    } catch {
      // Commit may have succeeded before timeout. Reconcile same event ID; never retry blindly.
      return result('UNKNOWN_UNVERIFIED');
    }
  }
  async function read(context, selectors) {
    if (!ready) return result('DISABLED');
    if (!selectorsOk(selectors)) return result('DENY_INPUT');
    const s = Object.freeze({eventId:selectors.eventId,projectId:selectors.projectId,taskId:selectors.taskId});
    try {
      const a = Object.freeze({...await authority.read(context,s)});
      const now = clock();
      if (!scopeOk(a,s) || !authorityFresh(a,now) || a.readGrant !== true || !taskOk(a,s)) return result('DENY_AUTHORITY');
      const guard = Object.freeze({ownerId:a.ownerId,companyId:a.companyId,projectId:a.projectId,
        consentId:a.consentId,policyVersion:a.policyVersion,validUntil:a.validUntil,
        consentExpiresAt:a.consentExpiresAt,eventId:s.eventId,taskId:s.taskId,purpose:'CCR_READ'});
      const row = await repository.readAuthorized(s,guard,context);
      const checkedAt = clock();
      if (!authorityFresh(a,checkedAt) || !row || row.ownerId!==a.ownerId || row.companyId!==a.companyId ||
          row.projectId!==s.projectId || row.topic!==a.topic || row.eventId!==s.eventId || row.taskId!==s.taskId ||
          row.policyVersion!==a.policyVersion || row.consentId!==a.consentId ||
          !INTENTS.has(row.intent) || row.key!==hash(['CCR_EVENT_V1',a.companyId,a.ownerId,s.projectId,s.eventId]) ||
          !matching(row,{key:row.key,fingerprint:row.fingerprint,expiresAt:a.consentExpiresAt},checkedAt)) return result('NOT_AVAILABLE');
      return Object.freeze({...result('READ_VERIFIED',safeReceipt(row)),summary:row.summary,intent:row.intent,topic:row.topic});
    } catch { return result('UNKNOWN_UNVERIFIED'); }
  }
  return Object.freeze({capture,read});
}
