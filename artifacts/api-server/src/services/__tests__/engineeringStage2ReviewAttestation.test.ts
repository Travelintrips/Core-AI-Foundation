import { describe, expect, it } from "vitest";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import type { ReviewEvidence } from "../engineeringStage2DesignOtpCore.js";
import {
  STAGE2_P1_PACKET_SHA256, STAGE2_P1_SOURCE_SHA,
  stage2ReviewerSigningBytes, verifyStage2ReviewerAttestation,
  verifyStage2ReviewerAttestationAgainstTrustedPin,
  STAGE2_P1_TRUSTED_REVIEWER_SPKI_SHA256,
} from "../engineeringStage2ReviewAttestation.js";

const evidence:ReviewEvidence = {
  reviewId:"issue1947-p1-terminal-e2e-design-20261206",
  project:"xssrfshdrtdfupgqwfdw",environment:"development",
  sourceSha:STAGE2_P1_SOURCE_SHA,
  manifestSha256:STAGE2_P1_PACKET_SHA256,
  reviewerReportSha256:"a".repeat(64),
  reviewerRunId:"74efda69-530c-4e35-8752-c0ad0f4789f8",
  reviewerVerdict:"APPROVED",
};
function fixture(e:ReviewEvidence = evidence) {
  const {publicKey, privateKey}=generateKeyPairSync("ed25519");
  const publicKeyPem=publicKey.export({type:"spki",format:"pem"}).toString();
  const der=publicKey.export({type:"spki",format:"der"});
  const pinnedPublicKeySha256=createHash("sha256").update(der).digest("hex");
  const signatureBase64url=sign(null,stage2ReviewerSigningBytes(e),privateKey).toString("base64url");
  return {publicKeyPem,pinnedPublicKeySha256,signatureBase64url};
}
/** Explicit pin from the synthetic TEST trust authority, distinct from the
 * attestation input. Live service never calls this override.
 */
function verifySynthetic(
  e:ReviewEvidence,
  a:ReturnType<typeof fixture>,
  trustedPin:string = a.pinnedPublicKeySha256,
):boolean {
  return verifyStage2ReviewerAttestationAgainstTrustedPin(e,a,trustedPin);
}
describe("CST-DEV Stage2 P1 independent reviewer signature gate (SYNTHETIC ONLY)",()=>{
  it("never allows an unprovisioned production trust anchor to approve a signature",()=>{
    const attestation=fixture();
    expect(STAGE2_P1_TRUSTED_REVIEWER_SPKI_SHA256).toBe("");
    expect(verifyStage2ReviewerAttestation(evidence,attestation)).toBe(false);
  });
  it("rejects a self-signed alternative when separate trusted identity differs",()=>{
    const approvedSigner=fixture(),arbitrarySigner=fixture();
    expect(arbitrarySigner.pinnedPublicKeySha256).not.toBe(approvedSigner.pinnedPublicKeySha256);
    // The attacker's signature and self-provided key fingerprint agree.
    // Only the trusted out-of-band pin may authorize a reviewer identity.
    expect(verifySynthetic(evidence,arbitrarySigner,approvedSigner.pinnedPublicKeySha256))
      .toBe(false);
    expect(verifySynthetic(evidence,arbitrarySigner,"")).toBe(false);
  });
  it("accepts a correctly signed exact P1 design packet",()=>{
    expect(verifySynthetic(evidence,fixture())).toBe(true);
  });
  it("rejects missing signature and wrong pinned key fingerprint",()=>{
    const f=fixture();
    expect(verifySynthetic(evidence,{...f,signatureBase64url:""})).toBe(false);
    expect(verifySynthetic(evidence,{...f,pinnedPublicKeySha256:"0".repeat(64)})).toBe(false);
  });
  it("rejects a signature by a different signer",()=>{
    const a=fixture(),b=fixture();
    expect(verifySynthetic(evidence,{
      ...a,signatureBase64url:b.signatureBase64url,
    })).toBe(false);
  });
  it("rejects reused signer approval against a different source/manifest/scope/reviewer",()=>{
    const attestation=fixture();
    const changed:ReviewEvidence[]=[
      {...evidence,sourceSha:"f".repeat(40)},
      {...evidence,manifestSha256:"f".repeat(64)},
      {...evidence,reviewId:"issue1947-other-review" as ReviewEvidence["reviewId"]},
      {...evidence,project:"not-cst-dev" as ReviewEvidence["project"]},
      {...evidence,environment:"production" as ReviewEvidence["environment"]},
      {...evidence,reviewerRunId:"different-run-20261206"},
      {...evidence,reviewerReportSha256:"f".repeat(64)},
      {...evidence,reviewerVerdict:"REVISE"},
    ];
    for(const item of changed) {
      expect(verifySynthetic(item,attestation)).toBe(false);
    }
  });
  it("rejects a valid signature for a REVISE technical verdict",()=>{
    const revised:ReviewEvidence={...evidence,reviewerVerdict:"REVISE"};
    expect(verifySynthetic(revised,fixture(revised))).toBe(false);
  });
  it("rejects malformed and noncanonical base64url signatures",()=>{
    const f=fixture();
    expect(verifySynthetic(evidence,{
      ...f,signatureBase64url:"_".repeat(86),
    })).toBe(false);
    expect(verifySynthetic(evidence,{
      ...f,signatureBase64url:f.signatureBase64url+"=",
    })).toBe(false);
  });
  it("rejects a non-ed25519 signing algorithm",()=>{
    const rsa=generateKeyPairSync("rsa",{modulusLength:2048});
    const keyPem=rsa.publicKey.export({type:"spki",format:"pem"}).toString();
    const der=rsa.publicKey.export({type:"spki",format:"der"});
    expect(verifySynthetic(evidence,{
      publicKeyPem:keyPem,
      pinnedPublicKeySha256:createHash("sha256").update(der).digest("hex"),
      signatureBase64url:fixture().signatureBase64url,
    })).toBe(false);
  });
  it("never accepts a prior Owner OTP design-only review as this signed P1 evidence",()=>{
    const old:ReviewEvidence={...evidence,reviewId:"issue1947-stage2-owner-review" as ReviewEvidence["reviewId"]};
    expect(verifySynthetic(old,fixture(old))).toBe(false);
  });
});
