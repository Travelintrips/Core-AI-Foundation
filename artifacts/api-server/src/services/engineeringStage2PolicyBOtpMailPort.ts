/**
 * CST-DEV Issue1947 Policy B: default-OFF purpose-bound SMTP port.
 *
 * Wraps the existing createEngineeringOwnerOtpStandaloneDelivery() function
 * supplied by an independently gated runtime. Never creates an SMTP account,
 * new provider, signer, OTP session or worker. No automatic live mail.
 */
import type {PolicyBDecision} from "./engineeringStage2PolicyBOwnerConsentCore.js";
// Deliberate independent source constants: never import untrusted request
// metadata. Cross-file regression must reject any drift from the core.
const MAIL_PURPOSE="ISSUE1947_STAGE2_P1_POLICY_AMENDMENT_REVIEW_ONLY" as const;
const MAIL_PROPOSAL_SHA256=
  "bc1e2fc457fec084897359e7faa4cbe8bf287b08748731b7b8ae7305b22970c4" as const;
const MAIL_RISK_NOTICE=
  "I expressly accept that OpenClaw/GitHub advisory evidence lacks independent Ed25519 reviewer provenance; this consent is DESIGN POLICY ONLY, not implementation, merge, deployment, or worker authorization." as const;

interface DeliveryMessage {to:string;subject:string;text:string;html:string}
type LegacyDelivery=(message:DeliveryMessage)=>Promise<{ok:boolean}>;
const EMAIL=/^[^\s@<>"\r\n]+@[^\s@<>"\r\n]+\.[^\s@<>"\r\n]+$/;
const DECISIONS=new Set<PolicyBDecision>([
 "ACCEPT_REDUCED_REVIEWER_PROVENANCE","REVISE","REJECTED"
]);
const SUBJECT="CST-DEV | Policy B - Kode Persetujuan Kebijakan Desain";
export interface PolicyBMailBoundary {
  enabled:boolean;
  /** Owner email read from the verified Owner row, never a browser body. */
  pinnedOwnerEmail:string;
  /** Existing standalone SMTP sender, supplied only after the DEV gate. */
  existingDelivery:LegacyDelivery;
}
export function createStage2PolicyBOtpMailPort(
  boundary:PolicyBMailBoundary
):{sendOtp:(
    email:string,otp:string,scope:{
      purpose:typeof MAIL_PURPOSE;
      decision:PolicyBDecision;
      proposalSha256:string;
      riskNotice:typeof MAIL_RISK_NOTICE;
    }
  )=>Promise<{ok:boolean}>} {
  if(!boundary || boundary.enabled!==true ||
    typeof boundary.pinnedOwnerEmail!=="string" ||
    boundary.pinnedOwnerEmail.length>320 ||
    !EMAIL.test(boundary.pinnedOwnerEmail) ||
    typeof boundary.existingDelivery!=="function") {
    throw Error("POLICY_B_DEDICATED_MAIL_TRUST_BOUNDARY_REQUIRED");
  }
  const expectedEmail=boundary.pinnedOwnerEmail.toLowerCase();
  const deliver=boundary.existingDelivery;
  return Object.freeze({
    sendOtp:async(email,otp,scope)=>{
      // Reject an address substitution or a legacy/PROD authorization
      // purpose before ever contacting the SMTP transport.
      if(typeof email!=="string" || !EMAIL.test(email) ||
        email.toLowerCase()!==expectedEmail ||
        typeof otp!=="string" || !/^[0-9]{8}$/.test(otp) ||
        !scope || scope.purpose!==MAIL_PURPOSE ||
        scope.proposalSha256!==MAIL_PROPOSAL_SHA256 ||
        scope.riskNotice!==MAIL_RISK_NOTICE ||
        !DECISIONS.has(scope.decision))return {ok:false};
      const text=[
        "Kode OTP perubahan kebijakan B CST-DEV (DESIGN ONLY): "+otp,
        "Keputusan: "+scope.decision,
        "Tujuan: "+MAIL_PURPOSE,
        "Digest desain: "+MAIL_PROPOSAL_SHA256,
        "Pengurangan bukti independensi reviewer diterima hanya melalui keputusan Owner terverifikasi.",
        "Kode berlaku maks. 5 menit, sekali pakai.",
        "Kode ini TIDAK mengizinkan merge, deploy, release, worker atau PROD.",
        "Jangan bagikan OTP kepada siapapun."
      ].join("\n");
      // Fixed labels and eight ASCII digits only. No email address in
      // the body; no secrets or OTP are logged.
      const html="<p>Kode OTP perubahan kebijakan B CST-DEV (DESIGN ONLY): "+
        "<strong>"+otp+"</strong></p>"+
        "<p>Tujuan: "+MAIL_PURPOSE+"</p>"+
        "<p>Digest desain: "+MAIL_PROPOSAL_SHA256+"</p>"+
        "<p>Berlaku maks. 5 menit, sekali pakai. "+
        "Tidak mengizinkan merge, deploy, worker, atau PROD.</p>";
      try {
        const result=await deliver({to:email,subject:SUBJECT,text,html});
        return {ok:result?.ok===true};
      } catch {
        // Fail closed without leaking SMTP exceptions, recipients or OTPs.
        return {ok:false};
      }
    }
  });
}
