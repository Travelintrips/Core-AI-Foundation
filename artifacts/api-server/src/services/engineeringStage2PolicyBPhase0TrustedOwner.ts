/**
 * Issue #1947 Policy B — Phase-0 bootstrap Owner identity, before B's tables.
 *
 * Reuses the existing LIVE CST Hub Google Super Admin verifier and legacy
 * six-column-only Owner read ROLE. It does NOT reuse legacy OTP decisions.
 *
 * SOURCE ONLY: never imported by app.ts / active DEV / PROD. No schema writes,
 * emails, signers, worker calls, or login/role escalation. The caller must
 * supply an independently authorized legacy OTP reader Pool, max=1; each
 * owner lookup revalidates its actual PostgreSQL role, RLS and privileges.
 */
import type {Pool} from "@workspace/db/pg";
import {
  resolveEngineeringOwnerSession,
  type EngineeringSessionPorts,
  type VerifiedGoogleOwner
} from "./engineeringOwnerSession.js";
import {
  verifyCstHubGpt02OwnerSession,
  verifyCstHubGpt02OwnerLink
} from "./cstHubGpt02OwnerIdentityVerifier.js";
import {loadScopedOtpOwner} from "./engineeringOwnerOtpScopedOwnerRead.js";

const PHASE0_MARKER="VERIFIED_CST_HUB_GOOGLE_SUPERADMIN" as const;
const TOKEN=/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const MAX_OWNER_ID=999_999_999;

export interface VerifiedPhase0Owner {
  readonly identitySource:typeof PHASE0_MARKER;
  readonly ownerLinked:true;
  readonly ownerId:number;
  readonly role:"owner";
  readonly accountType:"internal";
  readonly status:"active";
  readonly mustChangePassword:false;
  /** Signed Google proof timestamp, NOT an HTTP field or current clock. */
  readonly verifiedAtMs:number;
}

type OwnerLookup=EngineeringSessionPorts["findInternalUserByEmail"];
type HubVerify=EngineeringSessionPorts["verifyHubGoogleSession"];
type HubLink=EngineeringSessionPorts["verifyHubOwnerLink"];
type OwnerResolve=typeof resolveEngineeringOwnerSession;

/**
 * Trusted server-only dependency injection for isolated QA. Never pass ports
 * from request JSON, Owner claims, env-supplied booleans, or GitHub PR bodies.
 * Current existing resolver checks Google role/source/time, Hub owner link,
 * pinned internal Owner identity, email equality and invalid cookie mix.
 */
export function createPhase0VerifiedOwnerPortFromTrustedPorts(input:{
  readonly expectedOwnerId:number;
  readonly verifyHubGoogleSession:HubVerify;
  readonly verifyHubOwnerLink:HubLink;
  readonly lookupOwner:OwnerLookup;
  readonly resolveOwner?:OwnerResolve;
}):{
  verifyHubOwner:(bearer:string)=>Promise<VerifiedPhase0Owner|null>;
}{
  if(!input || !Number.isSafeInteger(input.expectedOwnerId) ||
     input.expectedOwnerId<=0 || input.expectedOwnerId>MAX_OWNER_ID ||
     typeof input.verifyHubGoogleSession!=="function" ||
     typeof input.verifyHubOwnerLink!=="function" ||
     typeof input.lookupOwner!=="function" ||
     (input.resolveOwner!==undefined && typeof input.resolveOwner!=="function"))
    throw Error("PHASE0_SIGNED_OWNER_TRUSTED_PORTS_REQUIRED");

  const resolver=input.resolveOwner??resolveEngineeringOwnerSession;
  const ports:EngineeringSessionPorts={
    expectedOwnerId:input.expectedOwnerId,
    verifyInternalCookie:async()=>null,
    verifyHubGoogleSession:input.verifyHubGoogleSession,
    verifyHubOwnerLink:input.verifyHubOwnerLink,
    findInternalUserByEmail:input.lookupOwner
  };

  return Object.freeze({
    verifyHubOwner:async(bearer:string):Promise<VerifiedPhase0Owner|null>=>{
      // No fallback to cookies, API keys, PR labels, or supplied role strings.
      if(typeof bearer!=="string" || bearer.length<48 ||
         bearer.length>4096 || !TOKEN.test(bearer))return null;
      let proofTime:number|undefined;
      try{
        // A closure per invocation avoids leaking proof across concurrently
        // authenticated Owner requests.
        const scoped:EngineeringSessionPorts={
          ...ports,
          verifyHubGoogleSession:async token=>{
            const actor:VerifiedGoogleOwner=await ports.verifyHubGoogleSession(token);
            proofTime=actor.authVerifiedAt;
            return actor;
          }
        };
        const matched=await resolver(undefined,bearer,scoped);
        const verifiedAtMs=proofTime;
        if(!matched || matched.method!=="VERIFIED_HUB_GOOGLE_BEARER" ||
           matched.sessionToken!==bearer ||
           matched.owner.id!==input.expectedOwnerId ||
           matched.owner.role!=="owner" ||
           matched.owner.accountType!=="internal" ||
           matched.owner.status!=="active" ||
           matched.owner.mustChangePassword!==false ||
           typeof verifiedAtMs!=="number" ||
           !Number.isSafeInteger(verifiedAtMs) ||
           verifiedAtMs>Date.now()+30_000 ||
           verifiedAtMs<Date.now()-300_000)
          return null;
        return Object.freeze({
          identitySource:PHASE0_MARKER,ownerLinked:true,
          ownerId:matched.owner.id,role:"owner" as const,
          accountType:"internal" as const,status:"active" as const,
          mustChangePassword:false as const,verifiedAtMs
        });
      }catch{return null;}
    }
  });
}

/**
 * Real runtime binding only: explicit legacy restricted-owner role identity,
 * exact existing Hub verifiers and no way to forge a new Owner account.
 * New Policy B challenge/receipt roles are NOT needed at Phase 0.
 */
export function createPhase0LiveExistingOwnerVerifier(input:{
  readonly expectedOwnerId:number;
  readonly restrictedLegacyOwnerPool:Pool;
}){
  if(!input || !input.restrictedLegacyOwnerPool ||
     input.restrictedLegacyOwnerPool.options?.max!==1)
    throw Error("PHASE0_LEGACY_OWNER_READONLY_POOL_REQUIRED");
  return createPhase0VerifiedOwnerPortFromTrustedPorts({
    expectedOwnerId:input.expectedOwnerId,
    verifyHubGoogleSession:token=>verifyCstHubGpt02OwnerSession({
      bearerToken:token
    }),
    verifyHubOwnerLink:(actor,token)=>verifyCstHubGpt02OwnerLink(
      actor,token
    ),
    lookupOwner:email=>loadScopedOtpOwner(
      input.restrictedLegacyOwnerPool,{email}
    )
  });
}
