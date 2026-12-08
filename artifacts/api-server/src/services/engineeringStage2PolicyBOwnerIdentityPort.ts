/**
 * CST-DEV Issue1947 Policy B: request-scoped Owner identity adapter candidate.
 * Source-only and default-off: never mount from app.ts or send an OTP.
 * Reuses the EXISTING engineeringOwnerSession resolver through a typed port,
 * not a new login, account, JWT validator or Super Admin authority.
 */
import {createHash,timingSafeEqual} from "node:crypto";
import type {
  EngineeringSessionPorts,ResolvedEngineeringOwner
} from "./engineeringOwnerSession.js";
import type {VerifiedExistingOwner} from "./engineeringStage2PolicyBOwnerConsentCore.js";

export type OwnerSessionMode="INTERNAL_COOKIE"|"VERIFIED_HUB_GOOGLE_BEARER";
export type ExistingOwnerResolver=(
  cookie:string|undefined,bearer:string|undefined,
  ports:EngineeringSessionPorts
)=>Promise<ResolvedEngineeringOwner|null>;

export interface PolicyBTrustedIdentityBoundary {
  enabled:boolean;
  /** Extracted by a separately reviewed TLS/request transport boundary. */
  mode:OwnerSessionMode;
  capturedToken:string;
  /** Existing current role and Google-identity lookup ports, not PR data. */
  existingSession:EngineeringSessionPorts;
  /** Must be the real exported resolveEngineeringOwnerSession in runtime. */
  resolveExistingOwner:ExistingOwnerResolver;
}

const digest=(value:string)=>
  createHash("sha256").update(value,"utf8").digest();
const same=(left:string,right:string)=>{
  const l=digest(left),r=digest(right);
  return timingSafeEqual(l,r);
};
const eligible=(v:VerifiedExistingOwner|null,id:number):v is VerifiedExistingOwner=>
  !!v && Number.isSafeInteger(id) && id>0 &&
  v.id===id && v.role==="owner" && v.accountType==="internal" &&
  v.status==="active" && v.mustChangePassword===false &&
  typeof v.email==="string" &&
  /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(v.email);

/** Authenticate every consent operation, never cache an earlier Owner result. */
export function createPolicyBExistingOwnerIdentityPort(
  boundary:PolicyBTrustedIdentityBoundary
):{authenticate:(presentedToken:string)=>Promise<VerifiedExistingOwner|null>} {
  if(!boundary || boundary.enabled!==true ||
      !(boundary.mode==="INTERNAL_COOKIE" ||
        boundary.mode==="VERIFIED_HUB_GOOGLE_BEARER") ||
      typeof boundary.capturedToken!=="string" ||
      boundary.capturedToken.length<48 || boundary.capturedToken.length>4096 ||
      typeof boundary.resolveExistingOwner!=="function" ||
      !boundary.existingSession ||
      !Number.isSafeInteger(boundary.existingSession.expectedOwnerId) ||
      boundary.existingSession.expectedOwnerId<=0 ||
      typeof boundary.existingSession.verifyInternalCookie!=="function" ||
      typeof boundary.existingSession.verifyHubGoogleSession!=="function" ||
      typeof boundary.existingSession.verifyHubOwnerLink!=="function" ||
      typeof boundary.existingSession.findInternalUserByEmail!=="function") {
    throw Error("POLICY_B_EXISTING_OWNER_TRUST_BOUNDARY_REQUIRED");
  }
  const mode=boundary.mode;
  const token=boundary.capturedToken;
  const ports=boundary.existingSession;
  const resolver=boundary.resolveExistingOwner;
  return Object.freeze({
    authenticate:async(presentedToken:string):Promise<VerifiedExistingOwner|null>=>{
      if(typeof presentedToken!=="string" ||
          presentedToken.length<48 || presentedToken.length>4096 ||
          !same(token,presentedToken))return null;
      try{
        const resolved=mode==="INTERNAL_COOKIE" ?
          await resolver(token,undefined,ports) :
          await resolver(undefined,token,ports);
        if(!resolved || resolved.method!==mode ||
           resolved.sessionToken!==token ||
           !eligible(resolved.owner,ports.expectedOwnerId))return null;
        // No account creation, OAuth token refresh, privilege grant or
        // cached approvals; existing resolver rechecks the Owner on each call.
        return resolved.owner;
      }catch{return null}
    }
  });
}
