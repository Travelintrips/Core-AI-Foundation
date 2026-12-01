import { createHash } from "node:crypto";
import type { Gpt02WorkerCustodyEnvelope } from "./gpt02ReaderCustodyWorkerIssuer.js";
import { verifyGpt02CustodyWorkerAttestation, type VerifiedGpt02CustodyWorker } from "./gpt02ReaderCustodyAttestation.js";
import { createCustodyHandoffFileStore, type CustodyHandoffStore } from "./gpt02CustodyHandoffFileStore.js";

type Handoff = Readonly<{ ownerId: number; envelope: Gpt02WorkerCustodyEnvelope; digest: string }>;
type Reservation = Readonly<{ ownerId: number; credentialId: string; binding: string; reservedUntil: number }>;
type BoundWorker = Readonly<{ id: string; binding: string }>;
type State = Readonly<{ version: 1; reservation: Reservation | null; pending: Handoff | null; verifiedAt: number | null; readbackLost: boolean }>;
type Verify = (envelope: Gpt02WorkerCustodyEnvelope, now: number) => VerifiedGpt02CustodyWorker | null;
const MAX_TTL = 60 * 60 * 1000;
const RESERVATION_TTL = MAX_TTL + 5 * 60 * 1000;
const FRESH_READBACK_MS = 60_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const SHA = /^[a-f0-9]{64}$/;

export function custodyHandoffEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.APP_ENV === "development" && env.NODE_ENV === "development" &&
    env.GPT02_DEV_CUSTODY_HANDOFF_ENABLED === "true";
}
function empty(): State { return { version: 1, reservation: null, pending: null, verifiedAt: null, readbackLost: false }; }
function fail(): never { throw new Error("CUSTODY_HANDOFF_STATE_UNAVAILABLE"); }
function ownerId(v: unknown): v is number { return typeof v === "number" && Number.isSafeInteger(v) && v > 0; }
function timestamp(v: unknown): v is number { return typeof v === "number" && Number.isSafeInteger(v) && v >= 0; }
function record(v: unknown, keys: string[]): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v) &&
    Object.keys(v).length === keys.length && keys.every(k => Object.hasOwn(v,k));
}
function validIdentity(id: unknown, binding: unknown) {
  return typeof id === "string" && UUID.test(id) && typeof binding === "string" && SHA.test(binding);
}
function verifyWithConfiguredTrust(envelope: Gpt02WorkerCustodyEnvelope, now: number) {
  return verifyGpt02CustodyWorkerAttestation({
    document: envelope,
    authenticatedCredentialId: envelope.receipt.credentialId,
    authenticatedCredentialBinding: envelope.receipt.credentialBinding,
    trustedIssuerPublicDerB64: process.env.GPT02_DEV_CUSTODY_ATTESTOR_PUBLIC_KEY_SPKI_B64,
    trustedIssuerSha256: process.env.GPT02_DEV_CUSTODY_ATTESTOR_PUBLIC_KEY_SPKI_SHA256,
    now,
  });
}
function validateLoaded(raw: unknown, now: number, verify: Verify): State {
  if (raw === null) return empty();
  if (!record(raw, ["version","reservation","pending","verifiedAt","readbackLost"]) ||
      raw.version !== 1 || typeof raw.readbackLost !== "boolean") fail();
  let reservation: Reservation | null = null;
  if (raw.reservation !== null) {
    const r = raw.reservation;
    if (!record(r,["ownerId","credentialId","binding","reservedUntil"]) || !ownerId(r.ownerId) ||
        !validIdentity(r.credentialId,r.binding) || !timestamp(r.reservedUntil) || r.reservedUntil > now + RESERVATION_TTL) fail();
    reservation = Object.freeze(r) as Reservation;
  }
  let pending: Handoff | null = null;
  if (raw.pending !== null) {
    const p = raw.pending;
    if (!record(p,["ownerId","envelope","digest"]) || !ownerId(p.ownerId) ||
        typeof p.digest !== "string" || !SHA.test(p.digest) || !record(p.envelope,["receipt","signature"]) ||
        !p.envelope.receipt || typeof p.envelope.receipt !== "object") fail();
    const envelope = p.envelope as unknown as Gpt02WorkerCustodyEnvelope;
    const r = envelope.receipt;
    if (!timestamp(r.notBefore) || !timestamp(r.expiresAt) || r.notBefore > now ||
        r.expiresAt <= r.notBefore || r.expiresAt-r.notBefore > MAX_TTL) fail();
    // Verify the historic signature even when its expiry has passed; never
    // restore an untrusted receipt by accepting a serialized "verified" flag.
    const proof = verify(envelope,r.notBefore);
    if (!proof || proof.digest !== p.digest) fail();
    Object.freeze(r); Object.freeze(envelope);
    pending = Object.freeze({ownerId:p.ownerId,envelope,digest:p.digest});
  }
  const at = raw.verifiedAt;
  if (at !== null && (!timestamp(at) || !pending || at < pending.envelope.receipt.notBefore ||
      at >= pending.envelope.receipt.expiresAt || at > now)) fail();
  if (raw.readbackLost && at === null) fail();
  return {version:1,reservation,pending,verifiedAt:at as number|null,readbackLost:raw.readbackLost};
}

/**
 * Single live DEV API only. Persistent store is provisioned separately; no
 * store is touched unless the feature is enabled and an authorized route calls
 * the mailbox. Tests may use memory. Commit-before-visible, bounded state,
 * no automatic reissuance, and an uncertain reservation survives restart.
 */
export function createGpt02CustodyHandoffMailbox(now = Date.now, options?: {store:CustodyHandoffStore;verify:Verify}) {
  let state: State | undefined = options ? undefined : empty();
  let blocked = false;
  function get() {
    if (blocked) fail();
    if (!state) {
      try { state = validateLoaded(options!.store.load(),now(),options!.verify); }
      catch { blocked = true; fail(); }
    }
    return state;
  }
  function persist(next: State) {
    if (blocked) fail();
    try { options?.store.save(next); }
    catch { blocked = true; fail(); }
    state = next;
  }
  function current() {
    const s = get(), at = now();
    let next = s;
    if (s.reservation && s.reservation.reservedUntil <= at) next = {...next,reservation:null};
    if (s.pending && s.pending.envelope.receipt.expiresAt <= at) next = {...next,pending:null,verifiedAt:null,readbackLost:false};
    if (next !== s) persist(next);
    return next;
  }
  function matches(item: Handoff, proof: VerifiedGpt02CustodyWorker | null): boolean {
    const s = current();
    return s.pending === item && !!proof &&
      proof.credentialId === item.envelope.receipt.credentialId &&
      proof.credentialBinding === item.envelope.receipt.credentialBinding &&
      proof.nonce === item.envelope.receipt.nonce && proof.digest === item.digest &&
      proof.notBefore === item.envelope.receipt.notBefore &&
      proof.expiresAt === item.envelope.receipt.expiresAt && proof.expiresAt > now();
  }
  return {
    reserve(id: number, credentialId: string, binding: string): Reservation | null {
      const s=current();
      if (!ownerId(id)||!validIdentity(credentialId,binding)||s.reservation||
          (s.pending&&(s.verifiedAt===null||s.readbackLost||now()-s.verifiedAt>FRESH_READBACK_MS))) return null;
      const ticket=Object.freeze({ownerId:id,credentialId,binding,reservedUntil:now()+RESERVATION_TTL});
      persist({...s,reservation:ticket}); return ticket;
    },
    cancel(ticket: Reservation): void {
      const s=current();
      if (ticket===s.reservation) persist({...s,reservation:null});
    },
    commit(ticket: Reservation,envelope:Gpt02WorkerCustodyEnvelope): boolean {
      const s=current(),r=envelope.receipt,at=now();
      if(ticket!==s.reservation||r.credentialId!==ticket.credentialId||r.credentialBinding!==ticket.binding||
          !timestamp(r.notBefore)||!timestamp(r.expiresAt)||r.notBefore>at||r.expiresAt<=at||
          r.expiresAt-r.notBefore>MAX_TTL||r.expiresAt>ticket.reservedUntil) return false;
      const digest=createHash("sha256").update(JSON.stringify(r),"utf8").digest("hex");
      if(options && options.verify(envelope,at)?.digest!==digest) fail();
      const pending=Object.freeze({ownerId:ticket.ownerId,envelope,digest});
      persist({version:1,reservation:null,pending,verifiedAt:null,readbackLost:false});
      return true;
    },
    forWorker(worker:BoundWorker):Handoff|null {
      const item=current().pending;
      return item&&item.envelope.receipt.credentialId===worker.id&&item.envelope.receipt.credentialBinding===worker.binding?item:null;
    },
    forOwner(id:number,credentialId:string) {
      const s=current(),item=s.pending;
      if(s.reservation&&s.reservation.ownerId===id&&s.reservation.credentialId===credentialId) {
        return {nonce:null,expiresAt:s.reservation.reservedUntil,state:"ISSUANCE_PENDING_OR_UNCERTAIN",verifiedAt:null};
      }
      if(!item||item.ownerId!==id||item.envelope.receipt.credentialId!==credentialId) return null;
      return {nonce:item.envelope.receipt.nonce,expiresAt:item.envelope.receipt.expiresAt,
        state:s.readbackLost?"RUNTIME_READBACK_LOST":s.verifiedAt===null?"PENDING_RUNTIME_READBACK":
          now()-s.verifiedAt>FRESH_READBACK_MS?"RUNTIME_READBACK_STALE":"RUNTIME_READBACK_VERIFIED",verifiedAt:s.verifiedAt};
    },
    wasVerified(item:Handoff):boolean { const s=current(); return s.pending===item&&s.verifiedAt!==null; },
    markReadbackLost(item:Handoff):void {
      const s=current();
      if(s.pending===item&&s.verifiedAt!==null&&!s.readbackLost) persist({...s,readbackLost:true});
    },
    complete(item:Handoff,proof:VerifiedGpt02CustodyWorker|null):boolean {
      if(!matches(item,proof)) return false;
      const s=current(),at=now();
      if(s.pending!==item||at>=item.envelope.receipt.expiresAt) return false;
      persist({...s,verifiedAt:at,readbackLost:false}); return true;
    },
  };
}
export const gpt02CustodyHandoffMailbox=createGpt02CustodyHandoffMailbox(Date.now,{
  store:createCustodyHandoffFileStore(),verify:verifyWithConfiguredTrust,
});
