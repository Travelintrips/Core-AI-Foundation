import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createGpt02CustodyHandoffMailbox } from "../gpt02CustodyHandoffMailbox.js";
import { createCustodyHandoffFileStore } from "../gpt02CustodyHandoffFileStore.js";
import { GPT02_WORKER_ATTESTATION_TARGET, verifyGpt02CustodyWorkerAttestation } from "../gpt02ReaderCustodyAttestation.js";
import type { Gpt02WorkerCustodyEnvelope } from "../gpt02ReaderCustodyWorkerIssuer.js";

const id = "11111111-2222-4333-8444-555555555555", binding = "a".repeat(64);
function fixture() {
  const root=mkdtempSync(join(tmpdir(),"gpt02-mailbox-test-"));
  chmodSync(root,0o700);
  let now=1_800_000_000_000;
  const pair=generateKeyPairSync("ed25519");
  const der=pair.publicKey.export({type:"spki",format:"der"});
  const receipt={...GPT02_WORKER_ATTESTATION_TARGET,credentialId:id,credentialBinding:binding,issuer:"CST_DEV_AGENT_CREDENTIAL_ADMIN" as const,
    nonce:Buffer.alloc(32,7).toString("base64url"),notBefore:now,expiresAt:now+600_000};
  const envelope={receipt,signature:sign(null,Buffer.from(JSON.stringify(receipt)),pair.privateKey).toString("base64url")};
  const verify=(document:Gpt02WorkerCustodyEnvelope,at:number)=>verifyGpt02CustodyWorkerAttestation({
    document,authenticatedCredentialId:id,authenticatedCredentialBinding:binding,now:at,
    trustedIssuerPublicDerB64:der.toString("base64"),trustedIssuerSha256:createHash("sha256").update(der).digest("hex"),
  });
  const store=()=>createCustodyHandoffFileStore(root,{uid:process.getuid?.()??0,gid:process.getgid?.()??0,allowStickyAncestor:true});
  return {root,envelope,verify,now:()=>now,advance:(ms:number)=>{now+=ms},
    mailbox:()=>createGpt02CustodyHandoffMailbox(()=>now,{store:store(),verify}),
    file:join(root,"mailbox-v1.json"),close:()=>rmSync(root,{recursive:true,force:true})};
}
describe("GPT02 durable isolated mailbox",()=>{
  it("recovers a committed exact envelope and checks binding after restart",()=>{
    const f=fixture();
    try {
      const m=f.mailbox(),t=m.reserve(1,id,binding)!;
      expect(m.commit(t,f.envelope)).toBe(true);
      const restarted=f.mailbox(),item=restarted.forWorker({id,binding});
      expect(item?.envelope).toEqual(f.envelope);
      expect(restarted.forWorker({id,binding:"b".repeat(64)})).toBeNull();
      expect(restarted.reserve(1,id,binding)).toBeNull();
      expect(restarted.forOwner(2,id)).toBeNull();
      expect(restarted.complete(item!,f.verify(f.envelope,f.now()))).toBe(true);
      expect(f.mailbox().forOwner(1,id)?.state).toBe("RUNTIME_READBACK_VERIFIED");
      f.advance(60_001);
      expect(f.mailbox().forOwner(1,id)?.state).toBe("RUNTIME_READBACK_STALE");
      expect(f.mailbox().reserve(1,id,binding)).toBeNull();
    } finally {f.close();}
  });
  it("preserves an uncertain reservation through process loss, not a new signature",()=>{
    const f=fixture();
    try {
      expect(f.mailbox().reserve(1,id,binding)).not.toBeNull();
      const restarted=f.mailbox();
      expect(restarted.forOwner(1,id)?.state).toBe("ISSUANCE_PENDING_OR_UNCERTAIN");
      expect(restarted.forWorker({id,binding})).toBeNull();
      expect(restarted.reserve(1,id,binding)).toBeNull();
      f.advance(65*60_000+1);
      expect(f.mailbox().reserve(1,id,binding)).not.toBeNull();
    } finally {f.close();}
  });
  it("rejects a tampered persisted signature instead of silently reissuing",()=>{
    const f=fixture();
    try {
      const m=f.mailbox(),t=m.reserve(1,id,binding)!;
      expect(m.commit(t,f.envelope)).toBe(true);
      const state=JSON.parse(readFileSync(f.file,"utf8"));
      state.pending.envelope.signature="A".repeat(86);
      writeFileSync(f.file,JSON.stringify(state));
      expect(()=>f.mailbox().reserve(1,id,binding)).toThrow("CUSTODY_HANDOFF_STATE_UNAVAILABLE");
    } finally {f.close();}
  });
  it("expires a verified old envelope without reissuing or serving it",()=>{
    const f=fixture();
    try {
      const m=f.mailbox(),t=m.reserve(1,id,binding)!;
      expect(m.commit(t,f.envelope)).toBe(true);
      f.advance(600_001);
      const restarted=f.mailbox();
      expect(restarted.forWorker({id,binding})).toBeNull();
      expect(restarted.forOwner(1,id)).toBeNull();
    } finally {f.close();}
  });
  it("rejects a symlinked state file and does not write its target",()=>{
    const f=fixture();
    try {
      const target=join(f.root,"sentinel");
      writeFileSync(target,"unchanged",{mode:0o600});
      symlinkSync(target,f.file);
      expect(()=>f.mailbox().reserve(1,id,binding)).toThrow("CUSTODY_HANDOFF_STATE_UNAVAILABLE");
      expect(readFileSync(target,"utf8")).toBe("unchanged");
    } finally {f.close();}
  });
});
