/** Purpose-specific CST-DEV Stage-2 P1 external technical reviewer attestation.
 * No agent JSON/GitHub COMMENT alone is a cryptographic approval.
 * This verifier never signs an approval or grants implementation authority.
 */
import { createHash, createPublicKey, verify } from "node:crypto";
import type { ReviewEvidence } from "./engineeringStage2DesignOtpCore.js";

export const STAGE2_P1_REVIEW_PURPOSE =
  "CST_DEV_ENGINEERING_INTELLIGENCE_P1_TERMINAL_E2E_TRUTH_DESIGN_REVIEW" as const;
export const STAGE2_P1_SOURCE_SHA =
  "2e3ce873c919f01cd13db8ea1a1b813733926383" as const;
export const STAGE2_P1_PACKET_SHA256 =
  "f8a50236abd8db83a69e45c8c8f264259ea37f27b835bd8b07c0464394ea8172" as const;

/** Immutable release trust anchor: deliberately UNPROVISIONED until an
 * independently verified reviewer signing identity is approved and pinned
 * in source under a separately reviewed release. Never use an environment
 * value, GitHub comment or the attestation's own claimed digest as trust.
 */
export const STAGE2_P1_TRUSTED_REVIEWER_SPKI_SHA256: string = "";
/** Both are unprovisioned until the trusted identity's source review. */
export const STAGE2_P1_TRUSTED_REVIEWER_PRINCIPAL: string = "";
export const STAGE2_P1_REVIEWER_SIGNER_REVOKED: boolean = true;
const MAX_REVIEW_VALIDITY_MS = 30 * 24 * 60 * 60 * 1000;
const FUTURE_CLOCK_TOLERANCE_MS = 5 * 60 * 1000;
const UTC_MS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

const HEX64 = /^[a-f0-9]{64}$/;
const B64URL = /^[A-Za-z0-9_-]{80,256}$/;

export interface Stage2ReviewerAttestation {
  publicKeyPem: string;
  pinnedPublicKeySha256: string;
  signatureBase64url: string;
  reviewerPrincipal: string;
  reviewedAtUtc: string;
  expiresAtUtc: string;
}

export interface Stage2ReviewerTrustedIdentity {
  /** Fingerprint independently reviewed and pinned; never from the claim. */
  spkiSha256: string;
  principal: string;
  /** A revoked or unprovisioned signer must fail closed. */
  revoked: boolean;
}

/** The exact detached-signed bytes include all purpose, project, source and review references. */
export function stage2ReviewerSigningBytes(
  e: ReviewEvidence,
  claim: Pick<Stage2ReviewerAttestation,
    "reviewerPrincipal" | "reviewedAtUtc" | "expiresAtUtc">,
): Buffer {
  return Buffer.from(JSON.stringify([
    "CST_DEV_STAGE2_P1_INDEPENDENT_TECH_REVIEW_V2",
    STAGE2_P1_REVIEW_PURPOSE,
    e.reviewId, e.project, e.environment,
    e.sourceSha, e.manifestSha256,
    e.reviewerReportSha256, e.reviewerRunId, e.reviewerVerdict,
    claim.reviewerPrincipal, claim.reviewedAtUtc, claim.expiresAtUtc,
  ]), "utf8");
}

/** Production entrypoint: only accepts the independently source-pinned key.
 * The explicit-anchor evaluator below exists for disposable synthetic tests,
 * not for the production HTTP route or environment-provided key material.
 */
export function verifyStage2ReviewerAttestation(
  evidence: ReviewEvidence,
  attestation: Stage2ReviewerAttestation,
): boolean {
  return verifyStage2ReviewerAttestationAgainstTrustedPin(
    evidence, attestation, {
      spkiSha256: STAGE2_P1_TRUSTED_REVIEWER_SPKI_SHA256,
      principal: STAGE2_P1_TRUSTED_REVIEWER_PRINCIPAL,
      revoked: STAGE2_P1_REVIEWER_SIGNER_REVOKED,
    },
  );
}

/** Pure verifier for exact trust-anchor testing: NEVER pass a claimed key
 * digest or principal from a claimed key, including caller env variables.
 */
export function verifyStage2ReviewerAttestationAgainstTrustedPin(
  evidence: ReviewEvidence,
  attestation: Stage2ReviewerAttestation,
  trusted: Stage2ReviewerTrustedIdentity,
  nowMs: number = Date.now(),
): boolean {
  if (evidence.reviewId !== "issue1947-p1-terminal-e2e-design-20261206" ||
      evidence.sourceSha !== STAGE2_P1_SOURCE_SHA ||
      evidence.manifestSha256 !== STAGE2_P1_PACKET_SHA256 ||
      evidence.project !== "xssrfshdrtdfupgqwfdw" ||
      evidence.environment !== "development" ||
      evidence.reviewerVerdict !== "APPROVED" ||
      !HEX64.test(evidence.reviewerReportSha256) ||
      !/^[a-zA-Z0-9-]{8,128}$/.test(evidence.reviewerRunId)) return false;
  // A key cannot establish its OWN trust by providing a matching digest.
  // Missing independent trust pin remains a hard startup denial.
  if (!trusted || trusted.revoked !== false ||
      !HEX64.test(trusted.spkiSha256) ||
      typeof trusted.principal !== "string" ||
      !/^[a-z][a-z0-9-]{4,80}$/.test(trusted.principal) ||
      !attestation || !HEX64.test(attestation.pinnedPublicKeySha256) ||
      attestation.pinnedPublicKeySha256 !== trusted.spkiSha256 ||
      attestation.reviewerPrincipal !== trusted.principal ||
      !B64URL.test(attestation.signatureBase64url) ||
      typeof attestation.publicKeyPem !== "string" ||
      attestation.publicKeyPem.length > 4096 ||
      !Number.isSafeInteger(nowMs)) return false;
  // Reviewer identity and issued/expiry times are part of the signed bytes.
  // Enforce review freshness again on every HTTP request, not only startup.
  const canonicalTime=(s:unknown):number|null => {
    if(typeof s !== "string" || !UTC_MS.test(s))return null;
    const time=Date.parse(s);
    return Number.isSafeInteger(time) && new Date(time).toISOString() === s
      ? time : null;
  };
  const reviewed=canonicalTime(attestation.reviewedAtUtc);
  const expiry=canonicalTime(attestation.expiresAtUtc);
  if (reviewed===null || expiry===null ||
      expiry<=nowMs || reviewed>nowMs+FUTURE_CLOCK_TOLERANCE_MS ||
      expiry<=reviewed || expiry-reviewed>MAX_REVIEW_VALIDITY_MS) return false;
  try {
    const key = createPublicKey(attestation.publicKeyPem);
    if (key.asymmetricKeyType !== "ed25519") return false;
    const spki = key.export({ type:"spki", format:"der" });
    const digest = createHash("sha256").update(spki).digest("hex");
    if (digest !== trusted.spkiSha256) return false;
    const signature = Buffer.from(attestation.signatureBase64url, "base64url");
    if (signature.length !== 64 ||
        signature.toString("base64url") !== attestation.signatureBase64url) return false;
    return verify(null, stage2ReviewerSigningBytes(evidence, attestation), key, signature);
  } catch {
    return false;
  }
}
