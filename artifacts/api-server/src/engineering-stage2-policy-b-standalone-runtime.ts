/**
 * CST-DEV Issue #1947 Policy B: source-only standalone composition.
 * Not imported from app.ts, a worker, shared Docker CMD or deployment.
 * There is NO listener here: future reviewed bootstrap must call this.
 */
import express, {type Express} from "express";
import type {Pool} from "@workspace/db/pg";
import {createStage2PolicyBHttpRouter} from "./routes/engineering-stage2-policy-b-http.js";
import {
  POLICY_B_PROJECT,POLICY_B_PURPOSE,type PolicyBEvidence
} from "./services/engineeringStage2PolicyBOwnerConsentCore.js";
import {createStage2PolicyBPgStore} from "./services/engineeringStage2PolicyBPgStore.js";
import {loadScopedPolicyBOwner} from "./services/engineeringStage2PolicyBOwnerRead.js";
import {createStage2PolicyBGithubReviewVerifier}
  from "./services/engineeringStage2PolicyBGithubEvidenceVerifier.js";
import {createStage2PolicyBOtpMailPort}
  from "./services/engineeringStage2PolicyBOtpMailPort.js";
import {
  verifyCstHubGpt02OwnerSession,verifyCstHubGpt02OwnerLink
} from "./services/cstHubGpt02OwnerIdentityVerifier.js";

const HOST="127.0.0.1";
const EMAIL=/^[^\s@<>"\r\n]+@[^\s@<>"\r\n]+\.[^\s@<>"\r\n]+$/;
type LegacyDelivery=(message:{
  to:string;subject:string;text:string;html:string
})=>Promise<{ok:boolean}>;

export function assertStage2PolicyBStandaloneGate(env:NodeJS.ProcessEnv):
  {port:number;ownerId:number}{
  if(env.APP_ENV!=="development" || env.NODE_ENV==="production" ||
     env.ENGINEERING_STAGE2_POLICY_B_ENABLED!=="true" ||
     env.ENGINEERING_STAGE2_POLICY_B_STANDALONE_ENABLED!=="true" ||
     env.ENGINEERING_STAGE2_POLICY_B_PROJECT!==POLICY_B_PROJECT ||
     env.ENGINEERING_STAGE2_POLICY_B_BIND_HOST!==HOST)
    throw Error("POLICY_B_STANDALONE_DEFAULT_OFF");
  const portText=env.ENGINEERING_STAGE2_POLICY_B_PORT??"";
  const idText=env.ENGINEERING_STAGE2_POLICY_B_OWNER_ID??"";
  if(!/^[1-9][0-9]{3,4}$/.test(portText) ||
     !/^[1-9][0-9]{0,8}$/.test(idText))
    throw Error("POLICY_B_STANDALONE_PORT_OR_OWNER_INVALID");
  const port=Number(portText),ownerId=Number(idText);
  if(port<1024||port>65535||port===3000||port===18947||
     ownerId<=0||!Number.isSafeInteger(ownerId))
    throw Error("POLICY_B_STANDALONE_PORT_OR_OWNER_INVALID");
  return {port,ownerId};
}

export interface PolicyBStandaloneTrustedConfig {
  /** No input to this interface may be supplied by an HTTP client. */
  enabled:boolean;
  project:typeof POLICY_B_PROJECT;
  environment:"development";
  expectedOwnerId:number;
  evidence:PolicyBEvidence;
  otpKeyBase64url:string;
  /** Passwordless by default; future provisioning is a separate release. */
  dedicatedPolicyBPool:Pool;
  ownerEmail:string;
  readOnlyGithubPrNumber:number;
  readOnlyGithubBearer:string;
  /** Must be the existing standalone SMTP delivery, never browser JSON. */
  deliverOtp:LegacyDelivery;
}

/** True existing Hub verifier, read-only reviewed GitHub, same-role PG. */
export function createStage2PolicyBStandaloneApp(
  config:PolicyBStandaloneTrustedConfig
):Express {
  if(!config||config.enabled!==true ||
     config.project!==POLICY_B_PROJECT || config.environment!=="development" ||
     !Number.isSafeInteger(config.expectedOwnerId)||config.expectedOwnerId<=0||
     config.evidence?.purpose!==POLICY_B_PURPOSE ||
     typeof config.ownerEmail!=="string" || !EMAIL.test(config.ownerEmail) ||
     typeof config.deliverOtp!=="function" ||
     !config.dedicatedPolicyBPool ||
     config.dedicatedPolicyBPool.options?.max!==1)
    throw Error("POLICY_B_STANDALONE_COMPOSITION_DENIED");
  // Programmatic imports cannot bypass the separate default-OFF process gate.
  const gate=assertStage2PolicyBStandaloneGate(process.env);
  if(gate.ownerId!==config.expectedOwnerId)
    throw Error("POLICY_B_STANDALONE_OWNER_PIN_MISMATCH");
  // No network or database access at composition time. Runtime safety
  // requires the role/privilege guard on EVERY DB operation and Owner read.
  const store=createStage2PolicyBPgStore(
    config.dedicatedPolicyBPool,config.otpKeyBase64url);
  const github=createStage2PolicyBGithubReviewVerifier({
    enabled:true,prNumber:config.readOnlyGithubPrNumber,
    bearer:config.readOnlyGithubBearer
  });
  const mail=createStage2PolicyBOtpMailPort({
    enabled:true,pinnedOwnerEmail:config.ownerEmail,
    existingDelivery:config.deliverOtp
  });
  const router=createStage2PolicyBHttpRouter({
    enabled:true,project:POLICY_B_PROJECT,environment:"development",
    expectedOwnerId:config.expectedOwnerId,evidence:config.evidence,
    otpKeyBase64url:config.otpKeyBase64url,store,
    verifyHubGoogleSession:token=>verifyCstHubGpt02OwnerSession({bearerToken:token}),
    verifyHubOwnerLink:(actor,token)=>verifyCstHubGpt02OwnerLink(actor,token),
    findInternalOwnerByEmail:email=>loadScopedPolicyBOwner(
      config.dedicatedPolicyBPool,email,config.expectedOwnerId),
    verifyCurrentSourceReview:github.verifyCurrentSourceReview,
    sendOtp:mail.sendOtp
  });
  const app=express();
  app.disable("x-powered-by");
  app.set("trust proxy","loopback");
  app.use(express.json({limit:"2048b",strict:true}));
  app.use("/api/engineering-stage2-policy-b",router);
  app.use((_req,res)=>res.status(404).json({error:"NOT_FOUND"}));
  return app;
}
