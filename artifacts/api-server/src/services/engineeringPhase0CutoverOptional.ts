/**
 * Issue1947 — OPTIONAL, UNMOUNTED source-only cutover consent assembly.
 * Uses SAME existing restricted Owner OTP Pool(max:1) and SAME SMTP sender.
 * No listener, database connection, OTP send or runtime mount on import.
 * A durable intent is NOT release authority; still requires independent cutover.
 */
import {execFileSync} from "node:child_process";
import {realpathSync,lstatSync} from "node:fs";
import {isAbsolute,resolve,join} from "node:path";
import {pathToFileURL} from "node:url";
import type {Router} from "express";
import type {Pool} from "@workspace/db/pg";
import {createPhase0CutoverExistingPorts} from
  "./engineeringPhase0CutoverExistingPorts.js";
import {createPhase0CutoverHttpCandidate} from
  "../routes/engineeringPhase0CutoverHttpCandidate.js";
import type {OtpDeliveryMessage} from
  "../routes/engineering-owner-otp-http.js";

const PROJECT="xssrfshdrtdfupgqwfdw";
const HEAD=/^[a-f0-9]{40}$/;
const ID=/^[1-9][0-9]{0,8}$/;
const NAME=/^[A-Za-z0-9_-]{43}$/;
const FILES=Object.freeze([
  "issue1947_phase0_cutover_intent.mjs",
  "issue1947_phase0_cutover_private_store.mjs",
  "issue1947_phase0_cutover_bundle_attestation.mjs",
  "issue1947_policy_b_phase0_github_current_source.mjs",
  "issue1947_policy_b_phase0_bootstrap_intent.mjs"
]);
type Delivery=(message:OtpDeliveryMessage)=>Promise<{ok:boolean}>;
export interface Phase0CutoverOptionalInput {
  legacyOwnerPool:Pool;
  expectedOwnerId:number;
  existingDelivery:Delivery;
  env?:NodeJS.ProcessEnv;
  /** Test injector is forbidden unless NODE_ENV=test. */
  moduleLoader?:(name:string)=>Promise<any>;
}
function deny():never{
  throw Error("CUTOVER_OPTIONAL_RUNTIME_NOT_AUTHORIZED");
}
const envVal=(env:NodeJS.ProcessEnv,k:string)=>env[k]??"";
function sourceRoot(env:NodeJS.ProcessEnv){
  const raw=envVal(env,"CST_PHASE0_SOURCE_ROOT");
  if(raw.length>650||!isAbsolute(raw)||resolve(raw)!==raw)deny();
  try{
    if(realpathSync(raw)!==raw)deny();
    const sha=execFileSync("git",["rev-parse","HEAD"],{
      cwd:raw,encoding:"utf8",timeout:3000,maxBuffer:256}).trim();
    const dirty=execFileSync("git",["status","--porcelain=v1"],{
      cwd:raw,encoding:"utf8",timeout:3000,maxBuffer:4096}).trim();
    if(!HEAD.test(sha)||dirty!==""||
      envVal(env,"CST_PHASE0_REVIEWED_HEAD_SHA")!==sha||
      envVal(env,"CST_PHASE0_BUILT_SOURCE_SHA")!==sha)deny();
    return {root:raw,sha};
  }catch{deny()}
}
/**
 * Optional source-only assembly, evaluated AFTER the candidate Phase-0
 * bootstrap has been reviewed and AFTER a real existing Owner Pool is captured.
 * NEVER called by legacy OTP or the shared DEV application.
 */
export async function preparePhase0CutoverRouterOnExistingOtpPool(
  input:Phase0CutoverOptionalInput
):Promise<Router|null>{
  const env=input.env??process.env;
  if(envVal(env,"CST_PHASE0_CUTOVER_ENABLED")!=="true")return null;
  if(envVal(env,"APP_ENV")!=="development"||
     envVal(env,"NODE_ENV")==="production"||
     envVal(env,"CST_PHASE0_ENABLED")!=="true"||
     envVal(env,"CST_PHASE0_PROJECT")!==PROJECT||
     envVal(env,"ENGINEERING_OWNER_OTP_PROJECT")!==PROJECT||
     envVal(env,"ENGINEERING_OWNER_OTP_ENABLED")!=="true"||
     envVal(env,"ENGINEERING_OWNER_OTP_STANDALONE_ENABLED")!=="true"||
     envVal(env,"CST_PHASE0_SOURCE_HEAD_READY")!=="true"||
     envVal(env,"CST_PHASE0_CUTOVER_TARGET_SOURCE_SHA")!==
       "d1c294bc29984f4fdfb99ea45240514e5bd785e6"||
     !ID.test(envVal(env,"CST_PHASE0_OWNER_ID"))||
     input.expectedOwnerId!==Number(envVal(env,"CST_PHASE0_OWNER_ID"))||
     envVal(env,"ENGINEERING_OWNER_OTP_INTERNAL_OWNER_ID")!==
       envVal(env,"CST_PHASE0_OWNER_ID")||
     input.legacyOwnerPool?.options?.max!==1||
     typeof input.legacyOwnerPool?.query!=="function"||
     typeof input.existingDelivery!=="function"||
     (!!input.moduleLoader&&envVal(env,"NODE_ENV")!=="test"))deny();
  const key=envVal(env,"CST_PHASE0_CUTOVER_INTENT_KEY");
  // Reuse the pinned bootstrap audit key solely for purpose-prefixed
  // private-file HMACs. The distinct cutover intent key signs receipts.
  // Never silently accept a missing/reused storage or receipt secret.
  const storageAuditKey=envVal(env,"CST_PHASE0_AUDIT_KEY");
  if(!NAME.test(key)||!NAME.test(storageAuditKey)||[
    envVal(env,"CST_PHASE0_INTENT_KEY"),
    storageAuditKey,
    envVal(env,"ENGINEERING_OWNER_OTP_PEPPER")
  ].includes(key)||[
    envVal(env,"CST_PHASE0_INTENT_KEY"),
    envVal(env,"ENGINEERING_OWNER_OTP_PEPPER")
  ].includes(storageAuditKey))deny();
  const {root,sha}=sourceRoot(env);
  const load=async(name:string)=>{
    if(!FILES.includes(name))deny();
    const path=join(root,"scripts","dev",name);
    if(!input.moduleLoader){
      const st=lstatSync(path);
      if(!st.isFile()||st.isSymbolicLink()||realpathSync(path)!==path)deny();
    }
    return input.moduleLoader?
      input.moduleLoader(name):import(pathToFileURL(path).href);
  };
  try{
    const [cutover,storage,attestor,reviewSource,bootstrap]=await Promise.all([
      load(FILES[0]),load(FILES[1]),load(FILES[2]),
      load(FILES[3]),load(FILES[4])
    ]);
    const evidence=reviewSource.createPhase0CurrentGithubReview({
      enabled:true,reviewedHeadSha:sha,builtSourceSha:sha,
      prNumber:Number(envVal(env,"CST_PHASE0_GITHUB_PR")),
      readonlyToken:envVal(env,"CST_PHASE0_GITHUB_TOKEN_READONLY")
    });
    const verifiedReview=()=>evidence.verifyCurrentGithubReview({
      project:bootstrap.PHASE0_PROJECT,
      sourceSha:bootstrap.PHASE0_SOURCE_SHA,
      migrationSha256:bootstrap.PHASE0_MIGRATION_SHA256,
      purpose:bootstrap.PHASE0_PURPOSE
    });
    if(await verifiedReview()!==true)deny();
    const attested=attestor.verifyPhase0CutoverBundle({
      bundleDirectory:envVal(env,"CST_PHASE0_CUTOVER_BUNDLE_DIR"),
      reviewedSourceSha:sha,
      expectedDigestSha256:envVal(env,"CST_PHASE0_CUTOVER_BUNDLE_DIGEST_SHA256")
    });
    if(attested?.verified!==true||attested.sourceSha!==sha||
       !Number.isSafeInteger(attested.fileCount)||
       attested.fileCount<2||attested.fileCount>25||
       attested.releaseAuthorized!==false)deny();
    const store=await storage.createPhase0CutoverPrivateStore({
      directory:envVal(env,"CST_PHASE0_CUTOVER_RECEIPT_DIRECTORY"),
      secretBase64url:storageAuditKey,
      receiptSecretBase64url:key
    });
    const trusted=createPhase0CutoverExistingPorts({
      enabled:true,expectedOwnerId:input.expectedOwnerId,
      pinnedOwnerEmail:envVal(env,"CST_PHASE0_CUTOVER_OWNER_EMAIL"),
      reviewedBuildDigestSha256:attested.digestSha256,
      restrictedLegacyOwnerPool:input.legacyOwnerPool,
      existingDelivery:input.existingDelivery,
      verifyCurrentGithubReview:async scope=>{
        if(!scope||scope.purpose!==cutover.CUTOVER_PURPOSE||
           scope.sourceSha!==cutover.CUTOVER_SOURCE_SHA||
           scope.buildDigestSha256!==attested.digestSha256)return false;
        return await verifiedReview();
      },
      env
    });
    if(!trusted)deny();
    const core=cutover.createPhase0CutoverIntent({
      enabled:true,secretBase64url:key,
      expectedOwnerId:input.expectedOwnerId,
      buildDigestSha256:attested.digestSha256,
      verifyHubOwner:trusted.verifyHubOwner,
      verifyCurrentGithubReview:trusted.verifyCurrentGithubReview,
      store,sendOtp:trusted.sendOtp
    });
    return createPhase0CutoverHttpCandidate({enabled:true,
      project:PROJECT,core});
  }catch{
    // Source/manifest/identity/receipt failures must fail the entire
    // opt-in candidate handoff. Never mount a partially verified route.
    deny();
  }
}
