import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { describe, expect, it } from "vitest";
import { GPT02_WORKER_ATTESTATION_TARGET, GPT02_DBA_CUSTODY_TARGET, verifyGpt02DbaCustodyReceipt } from "../gpt02ReaderCustodyAttestation.js";
import { verifyGpt02AcknowledgedPublisherLineage as check, matchesCanonicalGpt02WorkerLineage } from "../gpt02CustodyHandoffLineage.js";

const NOW=1_800_000_000_000;
const ID="11111111-2222-4333-8444-555555555555";
const BINDING="a".repeat(64);
const nonce=Buffer.alloc(32,3).toString("base64url");
const key=generateKeyPairSync("ed25519");
const dba=generateKeyPairSync("ed25519");
function trust(k: typeof key) {
  const der=k.publicKey.export({type:"spki",format:"der"});
  return {trustedIssuerPublicDerB64:der.toString("base64"),trustedIssuerSha256:createHash("sha256").update(der).digest("hex")};
}
function signed(receipt: object,k=key) {
  return {receipt,signature:sign(null,Buffer.from(JSON.stringify(receipt)),k.privateKey).toString("base64url")};
}
function fixture() {
  const receipt={...GPT02_WORKER_ATTESTATION_TARGET,credentialId:ID,credentialBinding:BINDING,
    issuer:"CST_DEV_AGENT_CREDENTIAL_ADMIN",nonce,notBefore:NOW-10_000,expiresAt:NOW+3_500_000};
  const publisherDocument=signed(receipt);
  const digest=createHash("sha256").update(JSON.stringify(receipt)).digest("hex");
  const mailbox={version:1,reservation:null,pending:{ownerId:1,envelope:signed(receipt),digest},verifiedAt:NOW-1_000,readbackLost:false};
  return {input:{publisherDocument,mailbox,authenticatedCredentialId:ID,authenticatedCredentialBinding:BINDING,...trust(key),now:NOW},receipt,digest};
}
describe("DBA public Publisher handoff lineage (synthetic only)",()=>{
  it("matches the existing independent V2 DBA receipt contract but confers no authorization",()=>{
    const f=fixture(),proof=check(f.input);
    expect(proof?.digest).toBe(f.digest);
    expect(matchesCanonicalGpt02WorkerLineage(proof,proof)).toBe(true);
    expect(matchesCanonicalGpt02WorkerLineage(null,proof)).toBe(false);
    const receipt={...GPT02_DBA_CUSTODY_TARGET,credentialId:ID,credentialBinding:BINDING,
      workerAttestationSha256:f.digest,receiptId:"aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",notBefore:NOW,expiresAt:NOW+60_000};
    expect(verifyGpt02DbaCustodyReceipt({document:signed(receipt,dba),...trust(dba),verifiedWorker:proof,now:NOW}).verified).toBe(true);
    expect(verifyGpt02DbaCustodyReceipt({document:signed({...receipt,workerAttestationSha256:"b".repeat(64)},dba),...trust(dba),verifiedWorker:proof,now:NOW}).verified).toBe(false);
  });
  it.each([null,NOW-60_001,NOW+1,NOW-10_001])("rejects absent/stale/future/out-of-window ACK %s",verifiedAt=>{
    const f=fixture();expect(check({...f.input,mailbox:{...f.input.mailbox,verifiedAt}})).toBeNull();
  });
  it("rejects lost readback, reservation, wrong state version and extra fields",()=>{
    const f=fixture();
    for(const patch of [{readbackLost:true},{reservation:{}},{version:2},{unknown:true}])
      expect(check({...f.input,mailbox:{...f.input.mailbox,...patch}})).toBeNull();
  });
  it("rejects wrong current credential binding or ID even if signatures are valid",()=>{
    const f=fixture();
    expect(check({...f.input,authenticatedCredentialBinding:"b".repeat(64)})).toBeNull();
    expect(check({...f.input,authenticatedCredentialId:"aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"})).toBeNull();
  });
  it("rejects mismatched publisher signature, nonce, digest, and expired evidence",()=>{
    const f=fixture();
    expect(check({...f.input,publisherDocument:signed({...f.receipt,nonce:Buffer.alloc(32,4).toString("base64url")})})).toBeNull();
    expect(check({...f.input,publisherDocument:{...f.input.publisherDocument,signature:"x".repeat(86)}})).toBeNull();
    expect(check({...f.input,mailbox:{...f.input.mailbox,pending:{...f.input.mailbox.pending,digest:"b".repeat(64)}}})).toBeNull();
    expect(check({...f.input,now:f.receipt.expiresAt,mailbox:{...f.input.mailbox,verifiedAt:f.receipt.expiresAt-1}})).toBeNull();
  });
  it("rejects unsupported key, overlong validity and noncanonical nonce",()=>{
    const f=fixture();
    expect(check({...f.input,...trust(dba)})).toBeNull();
    for(const patch of [{expiresAt:f.receipt.notBefore+3_600_001},{nonce:"n".repeat(43)}]){
      const receipt={...f.receipt,...patch},doc=signed(receipt),digest=createHash("sha256").update(JSON.stringify(receipt)).digest("hex");
      expect(check({...f.input,publisherDocument:doc,mailbox:{...f.input.mailbox,pending:{...f.input.mailbox.pending,envelope:doc,digest}}})).toBeNull();
    }
  });
  it("never treats an acknowledged pilot as a canonical proof",()=>{
    const f=fixture(),p=check(f.input)!;
    expect(matchesCanonicalGpt02WorkerLineage(null,p)).toBe(false);
    expect(matchesCanonicalGpt02WorkerLineage({...p,digest:"b".repeat(64)},p)).toBe(false);
    expect(matchesCanonicalGpt02WorkerLineage(p,null)).toBe(false);
  });
});
