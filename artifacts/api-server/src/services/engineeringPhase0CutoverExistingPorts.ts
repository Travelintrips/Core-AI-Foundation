/**
 * Issue1947 Phase-0 — source-only adapter to EXISTING Google/Owner and OTP SMTP.
 *
 * Does not mount a route, create a connection/pool, create SMTP credentials,
 * send on construction, import workers, or activate any runtime.
 * The caller must independently authorize the DEV cutover before enabling.
 */
import type {Pool} from "@workspace/db/pg";
import {createPhase0LiveExistingOwnerVerifier} from
  "./engineeringStage2PolicyBPhase0TrustedOwner.js";
import {loadScopedOtpOwner} from "./engineeringOwnerOtpScopedOwnerRead.js";
import type {createEngineeringOwnerOtpStandaloneDelivery} from
  "./engineeringOwnerOtpStandaloneMail.js";

const PROJECT="xssrfshdrtdfupgqwfdw";
const SOURCE_SHA="d1c294bc29984f4fdfb99ea45240514e5bd785e6";
const PURPOSE="CST_DEV_ISSUE1947_PHASE0_RUNTIME_CUTOVER_V1";
const ACTION="APPROVE_DEV_PHASE0_RUNTIME_CUTOVER_ONLY";
const EMAIL=/^[^\s@<>"\r\n]+@[^\s@<>"\r\n]+\.[^\s@<>"\r\n]+$/;
const DIGEST=/^[a-f0-9]{64}$/;
const CODE=/^[0-9]{8}$/;

type ExistingDelivery=ReturnType<typeof createEngineeringOwnerOtpStandaloneDelivery>;
interface TrustedCutoverScope {
  purpose:typeof PURPOSE;
  action:typeof ACTION;
  project:typeof PROJECT;
  sourceSha:typeof SOURCE_SHA;
  buildDigestSha256:string;
}
export interface Phase0CutoverExistingBoundary {
  enabled:boolean;
  expectedOwnerId:number;
  pinnedOwnerEmail:string;
  reviewedBuildDigestSha256:string;
  restrictedLegacyOwnerPool:Pool;
  existingDelivery:ExistingDelivery;
  verifyCurrentGithubReview:(scope:TrustedCutoverScope)=>Promise<boolean>;
  env?:NodeJS.ProcessEnv;
}

function refuse():never{throw Error("CST_PHASE0_CUTOVER_TRUST_BOUNDARY_DENIED")}

/**
 * All parameters are server-controlled, not claims from browser JSON.
 * Never reuse the legacy design-OTP purpose or an existing challenge table.
 */
export function createPhase0CutoverExistingPorts(
  input:Phase0CutoverExistingBoundary
):{
  verifyHubOwner:(bearer:string)=>Promise<{
    identitySource:"VERIFIED_CST_HUB_GOOGLE_SUPERADMIN";
    ownerLinked:true;ownerId:number;email:string;
    role:"owner";accountType:"internal";status:"active";
    mustChangePassword:false;verifiedAtMs:number;
  }|null>;
  verifyCurrentGithubReview:(scope:TrustedCutoverScope)=>Promise<boolean>;
  sendOtp:(email:string,otp:string,scope:TrustedCutoverScope)=>Promise<{ok:boolean}>;
}|null {
  if(input?.enabled!==true)return null;
  const env=input.env??process.env;
  if(env["APP_ENV"]!=="development"||
     env["NODE_ENV"]==="production"||
     env["CST_PHASE0_CUTOVER_ENABLED"]!=="true"||
     env["CST_PHASE0_PROJECT"]!==PROJECT||
     // This SHA is the intended Phase-0 candidate to authorize. The
     // runtime's reviewed/built HEAD is checked independently by its source
     // gate; new code on top of the candidate cannot impersonate that HEAD.
     env["CST_PHASE0_CUTOVER_TARGET_SOURCE_SHA"]!==SOURCE_SHA||
     !Number.isSafeInteger(input.expectedOwnerId)||
     input.expectedOwnerId<=0||input.expectedOwnerId>999_999_999||
     input.restrictedLegacyOwnerPool?.options?.max!==1||
     typeof input.restrictedLegacyOwnerPool?.query!=="function"||
     !EMAIL.test(input.pinnedOwnerEmail??"")||
     input.pinnedOwnerEmail.length>320||
     !DIGEST.test(input.reviewedBuildDigestSha256??"")||
     typeof input.existingDelivery!=="function"||
     typeof input.verifyCurrentGithubReview!=="function")refuse();

  const id=input.expectedOwnerId;
  const pool=input.restrictedLegacyOwnerPool;
  const expectedEmail=input.pinnedOwnerEmail.toLowerCase();
  const digest=input.reviewedBuildDigestSha256;
  const delivery=input.existingDelivery;
  // Reuse current verified Hub Google Super Admin + existing restricted
  // Owner reader. Never trust dashboard role text, request fields or JWT decode.
  const existing=createPhase0LiveExistingOwnerVerifier({
    restrictedLegacyOwnerPool:pool,expectedOwnerId:id
  });
  const verifyHubOwner=async(bearer:string)=>{
    try {
      const session=await existing.verifyHubOwner(bearer);
      if(!session||session.ownerId!==id)return null;
      // The existing Phase-0 verifier intentionally returns no email.
      // Re-read it from the exact same *restricted* Pool; no second DB.
      const owner=await loadScopedOtpOwner(pool,{id});
      if(!owner||owner.id!==id||owner.role!=="owner"||
         owner.accountType!=="internal"||owner.status!=="active"||
         owner.mustChangePassword!==false||
         owner.email.toLowerCase()!==expectedEmail)return null;
      return Object.freeze({...session,email:owner.email});
    }catch{return null}
  };
  const verifyCurrentGithubReview=async(scope:TrustedCutoverScope)=>{
    if(!scope||scope.purpose!==PURPOSE||scope.action!==ACTION||
       scope.project!==PROJECT||scope.sourceSha!==SOURCE_SHA||
       scope.buildDigestSha256!==digest)return false;
    try{return await input.verifyCurrentGithubReview(scope)===true}
    catch{return false}
  };
  const sendOtp=async(email:string,otp:string,scope:TrustedCutoverScope)=>{
    if(typeof email!=="string"||!EMAIL.test(email)||
       email.toLowerCase()!==expectedEmail||!CODE.test(otp??"")||
       !scope||scope.purpose!==PURPOSE||scope.action!==ACTION||
       scope.project!==PROJECT||scope.sourceSha!==SOURCE_SHA||
       scope.buildDigestSha256!==digest)return {ok:false};
    const subject="CST-DEV | Kode Persetujuan Aktivasi Phase-0";
    const text=[
      "Kode persetujuan aktivasi Phase-0 CST-DEV: "+otp,
      "Tujuan: "+PURPOSE,
      "Sumber: "+SOURCE_SHA,
      "Bundle: "+digest,
      "Berlaku maksimal 5 menit, sekali pakai.",
      "Konfirmasi hanya mencatat niat Owner. Tidak otomatis mengizinkan deployment, database, worker, atau PROD.",
      "Jangan bagikan kode OTP kepada siapapun."
    ].join("\n");
    const html="<p>Kode persetujuan aktivasi Phase-0 CST-DEV: <strong>"+
      otp+"</strong></p><p>Tujuan: "+PURPOSE+"</p>"+
      "<p>Berlaku 5 menit, sekali pakai. Tidak mengizinkan deploy otomatis atau PROD.</p>";
    try {
      const result=await delivery({to:email,subject,text,html});
      return {ok:result?.ok===true};
    }catch{return {ok:false}}
  };
  return Object.freeze({verifyHubOwner,verifyCurrentGithubReview,sendOtp});
}
