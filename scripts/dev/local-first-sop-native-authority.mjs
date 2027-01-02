// Purpose-scoped, default-OFF Core/Hub adapter ports. No credential issuance,
// generic worker claims, operational DB migration or active router registration.
// The control plane must implement these read-only ports over reviewed authority
// and use a durable CAS that atomically rechecks credential generation + lease.
import {createHash,timingSafeEqual} from "node:crypto";
export const SOP_NATIVE_SCOPES=Object.freeze({
  producer:"agent:sop-read:produce:dev",
  receiver:"agent:sop-read:ack:dev"
});
const hex=x=>typeof x==="string"&&/^[a-f0-9]{64}$/.test(x);
const id=x=>typeof x==="string"&&/^[A-Za-z0-9:._-]{1,160}$/.test(x);
const equalHash=(a,b)=>hex(a)&&hex(b)&&timingSafeEqual(Buffer.from(a,"hex"),Buffer.from(b,"hex"));
const hash=x=>createHash("sha256").update(x,"utf8").digest("hex");
export function createNativeSopAuthority({enabled=false,environment,lookupCredential,readBinding,
  readAuthority,commitIfCurrent,readReceipt,now=Date.now}) {
  if(enabled!==true||environment!=="CST-DEV")throw Error("NATIVE_SOP_AUTHORITY_DISABLED");
  if([lookupCredential,readBinding,readAuthority,commitIfCurrent,readReceipt,now].some(x=>typeof x!=="function"))
    throw Error("NATIVE_AUTHORITY_PORT_REQUIRED");
  // Credential hash is never returned to callers or included in persisted evidence.
  async function authenticate(authorization){
    const match=typeof authorization==="string"&&/^Bearer ([A-Za-z0-9._~+\/-]{32,512}={0,2})$/.exec(authorization);
    if(!match)return null;
    const tokenHash=hash(match[1]),c=await lookupCredential(tokenHash);
    const time=now();
    if(!c||c.isActive!==true||!id(c.id)||!equalHash(c.tokenHash,tokenHash)||
      !Number.isSafeInteger(c.expiresAtMs)||c.expiresAtMs<=time||
      !Number.isSafeInteger(c.generation)||c.generation<1||
      !Array.isArray(c.scopes)||c.scopes.length!==1)return null;
    const b=await readBinding(c.id);
    if(!b||b.credentialId!==c.id||b.credentialGeneration!==c.generation||
      b.environment!=="CST-DEV"||!["producer","receiver"].includes(b.role)||
      c.scopes[0]!==SOP_NATIVE_SCOPES[b.role]||
      !id(b.jobId)||!id(b.eventId)||!id(b.executorId)||
      b.expiresAtMs!==c.expiresAtMs||b.expiresAtMs<=now())
      return null;
    // Binding is exclusively server-side. Never use a job body to set these values.
    return Object.freeze({role:b.role,credentialId:c.id,credentialGeneration:c.generation,
      jobId:b.jobId,eventId:b.eventId,executorId:b.executorId,environment:b.environment,expiresAtMs:b.expiresAtMs});
  }
  async function contextFor(principal){
    if(principal?.role!=="producer"||principal.environment!=="CST-DEV"||principal.expiresAtMs<=now())return null;
    const ctx=await readAuthority({jobId:principal.jobId,eventId:principal.eventId,credentialId:principal.credentialId});
    if(!ctx||ctx.jobId!==principal.jobId||ctx.eventId!==principal.eventId||
      ctx.environment!=="CST-DEV"||ctx.executorId!==principal.executorId||
      ctx.credentialId!==principal.credentialId||ctx.credentialGeneration!==principal.credentialGeneration||
      ctx.credentialExpiresAtMs!==principal.expiresAtMs||ctx.activeExecutorCount!==1||
      !Array.isArray(ctx.approvedActions)||ctx.approvedActions.length!==1||ctx.approvedActions[0]!=="read"||
      !Number.isSafeInteger(ctx.leaseExpiresAtMs)||ctx.leaseExpiresAtMs<=now())return null;
    return structuredClone(ctx);
  }
  const store=Object.freeze({
    async commitIfCurrent({context,evidence,fingerprint}){
      // The port must compare ALL current authority fields, including current
      // credential binding/generation/expiry, on the same durable transaction
      // that accepts the unique event. A separate pre-read is not enough.
      if(!id(context?.credentialId)||!Number.isSafeInteger(context.credentialGeneration)||
        !Number.isSafeInteger(context.credentialExpiresAtMs)||context.credentialExpiresAtMs<=now()||
        context.leaseExpiresAtMs<=now()||context.eventId!==evidence?.eventId||
        context.jobId!==evidence?.jobId||!hex(fingerprint))return "conflict";
      return commitIfCurrent({context,evidence,fingerprint});
    },
    async readBack(eventId,principal){
      if(!id(eventId))return null;
      // Internal acceptance readback is separate from an HTTP receiver binding.
      // The durable read port must use an independent read-only connection.
      if(principal && (principal.role!=="receiver"||principal.environment!=="CST-DEV"||
        principal.eventId!==eventId||principal.expiresAtMs<=now()))return null;
      const row=await readReceipt({eventId,...(principal?{jobId:principal.jobId,
        credentialId:principal.credentialId,credentialGeneration:principal.credentialGeneration}: {})});
      if(!row||!hex(row.fingerprint)||!id(row.jobId)||(principal&&row.jobId!==principal.jobId))return null;
      return {jobId:row.jobId,fingerprint:row.fingerprint};
    }
  });
  return Object.freeze({authenticate,contextFor,store});
}
