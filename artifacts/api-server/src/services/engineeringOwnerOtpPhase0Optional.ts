/**
 * CST-DEV Issue1947 Phase-0 opt-in composition CANDIDATE, deliberately
 * NOT registered in any existing standalone/runtime/shared application.
 * DEFAULT OFF; requires the SAME restricted legacy OTP Pool object.
 *
 * Existing OTP route is SHA1-pinned by an immutable legacy security audit:
 * do NOT alter it merely to mount this candidate. A future separate,
 * independently reviewed release must perform trusted Pool handoff.
 * A source checkout and CURRENT HEAD GitHub review are mandatory.
 * This is infrastructure intent ONLY, not Policy B acceptance or SQL release.
 */
import {execFileSync} from "node:child_process";
import {realpathSync,lstatSync} from "node:fs";
import {isAbsolute,join,resolve} from "node:path";
import {pathToFileURL} from "node:url";
import type {Router} from "express";
import type {Pool} from "@workspace/db/pg";
import {createPhase0LiveExistingOwnerVerifier} from
  "./engineeringStage2PolicyBPhase0TrustedOwner.js";
import {createPhase0BootstrapHttpRouter} from
  "../routes/engineeringStage2PolicyBPhase0Http.js";

const PROJECT="xssrfshdrtdfupgqwfdw";
const HEAD=/^[a-f0-9]{40}$/;
const ID=/^[1-9][0-9]{0,8}$/;
const MAX_ROOT_LENGTH=650;
const SCRIPTS=Object.freeze([
  "issue1947_policy_b_phase0_bootstrap_intent.mjs",
  "issue1947_policy_b_phase0_private_file_audit.mjs",
  "issue1947_policy_b_phase0_github_current_source.mjs",
  "issue1947_policy_b_phase0_shared_legacy_pool.mjs"
]);
export interface Phase0OptionalRuntime {
  legacyOwnerPool:Pool;
  expectedOwnerId:number;
  env?:NodeJS.ProcessEnv;
  /** Test-only source injector; production MUST use exact disk modules. */
  moduleLoader?:(name:string)=>Promise<unknown>;
}
function deny():never{throw Error("PHASE0_OPTIONAL_RUNTIME_NOT_AUTHORIZED")}
const str=(env:NodeJS.ProcessEnv,key:string)=>env[key]??"";
function moduleRoot(env:NodeJS.ProcessEnv):string {
  const raw=str(env,"CST_PHASE0_SOURCE_ROOT");
  if(!isAbsolute(raw)||raw.length>MAX_ROOT_LENGTH||
     resolve(raw)!==raw)deny();
  let actual:string;
  try{actual=realpathSync(raw)}catch{deny()}
  if(actual!==raw)deny();
  // Do not rely on two env SHA strings: Git itself must attest the exact
  // checked-out source commit with no working-tree modifications.
  let checkedSha:string,status:string;
  try{
    checkedSha=execFileSync("git",["rev-parse","HEAD"],{
      cwd:actual,encoding:"utf8",timeout:3000,maxBuffer:256
    }).trim();
    status=execFileSync("git",["status","--porcelain=v1"],{
      cwd:actual,encoding:"utf8",timeout:3000,maxBuffer:4096
    }).trim();
  }catch{deny()}
  if(!HEAD.test(checkedSha)||checkedSha!==str(env,"CST_PHASE0_REVIEWED_HEAD_SHA")||
     checkedSha!==str(env,"CST_PHASE0_BUILT_SOURCE_SHA")||
     status!=="")deny();
  return actual;
}
/** Called ONLY when explicit Phase-0 environment opt-in is true. */
export async function preparePhase0RouterOnExistingOwnerOtpPool(
  input:Phase0OptionalRuntime
):Promise<Router|null> {
  const env=input.env??process.env;
  if(env["CST_PHASE0_ENABLED"]!=="true")return null;
  // Refuse PROD, a second OTP account, an unpinned user, or missing auth.
  if(env["APP_ENV"]!=="development"||
     env["NODE_ENV"]==="production"||
     str(env,"CST_PHASE0_PROJECT")!==PROJECT||
     str(env,"ENGINEERING_OWNER_OTP_PROJECT")!==PROJECT||
     str(env,"ENGINEERING_OWNER_OTP_ENABLED")!=="true"||
     str(env,"ENGINEERING_OWNER_OTP_STANDALONE_ENABLED")!=="true"||
     str(env,"ENGINEERING_OWNER_OTP_BIND_HOST")!=="127.0.0.1"||
     str(env,"CST_PHASE0_SOURCE_HEAD_READY")!=="true"||
     !ID.test(str(env,"CST_PHASE0_OWNER_ID"))||
     str(env,"CST_PHASE0_OWNER_ID")!==str(env,"ENGINEERING_OWNER_OTP_INTERNAL_OWNER_ID")||
     input.expectedOwnerId!==Number(str(env,"CST_PHASE0_OWNER_ID"))||
     !input.legacyOwnerPool||
     input.legacyOwnerPool.options?.max!==1 ||
     typeof input.legacyOwnerPool.query!=="function")deny();
  const intentSecret=str(env,"CST_PHASE0_INTENT_KEY");
  const auditSecret=str(env,"CST_PHASE0_AUDIT_KEY");
  const legacySecret=str(env,"ENGINEERING_OWNER_OTP_PEPPER");
  if(intentSecret.length!==43||auditSecret.length!==43||
     intentSecret===auditSecret||intentSecret===legacySecret||
     auditSecret===legacySecret)deny();
  const root=moduleRoot(env);
  const load=async(name:string):Promise<any>=>{
    if(!SCRIPTS.includes(name))deny();
    // Only module paths from the SHA-pinned, clean checked-out source root.
    const pathname=join(root,"scripts","dev",name);
    if(!input.moduleLoader){
      try{
        const st=lstatSync(pathname);
        if(!st.isFile()||st.isSymbolicLink()||
           realpathSync(pathname)!==pathname)deny();
      }catch{deny()}
    }
    // These imports occur AFTER the source and explicit runtime gates.
    const loader=input.moduleLoader??
      (async(file:string)=>import(pathToFileURL(join(root,"scripts","dev",file)).href));
    return loader(name);
  };
  try {
    const [bootstrapModule,auditModule,reviewModule,poolModule]=await Promise.all([
      load("issue1947_policy_b_phase0_bootstrap_intent.mjs"),
      load("issue1947_policy_b_phase0_private_file_audit.mjs"),
      load("issue1947_policy_b_phase0_github_current_source.mjs"),
      load("issue1947_policy_b_phase0_shared_legacy_pool.mjs")
    ]);
    const audit=await auditModule.createPhase0PrivateAudit({
      directory:str(env,"CST_PHASE0_AUDIT_DIRECTORY"),
      secretBase64url:auditSecret
    });
    const evidence=reviewModule.createPhase0CurrentGithubReview({
      enabled:true,
      reviewedHeadSha:str(env,"CST_PHASE0_REVIEWED_HEAD_SHA"),
      builtSourceSha:str(env,"CST_PHASE0_BUILT_SOURCE_SHA"),
      prNumber:Number(str(env,"CST_PHASE0_GITHUB_PR")),
      readonlyToken:str(env,"CST_PHASE0_GITHUB_TOKEN_READONLY")
    });
    // Reject startup when the actual newly reviewed PR head is stale,
    // unapproved or missing required checks/files. Never mount a partially
    // verified Phase-0 route on the legacy OTP service.
    const startupApproved=await evidence.verifyCurrentGithubReview({
      project:bootstrapModule.PHASE0_PROJECT,
      sourceSha:bootstrapModule.PHASE0_SOURCE_SHA,
      migrationSha256:bootstrapModule.PHASE0_MIGRATION_SHA256,
      purpose:bootstrapModule.PHASE0_PURPOSE
    });
    if(startupApproved!==true)deny();
    const core=await poolModule.composePhase0WithLegacyOwnerPool({
      enabled:true,project:PROJECT,environment:"development",
      existingOtpPool:input.legacyOwnerPool,
      bindExistingOwner:async(pool:Pool)=>
        createPhase0LiveExistingOwnerVerifier({
          restrictedLegacyOwnerPool:pool,expectedOwnerId:input.expectedOwnerId
        }),
      verifyCurrentGithubReview:evidence.verifyCurrentGithubReview,
      recordDurableIntent:audit.recordDurableIntent,
      secretBase64url:intentSecret
    });
    return createPhase0BootstrapHttpRouter({
      enabled:true,project:PROJECT,core
    });
  } catch {
    // The caller must refuse the ENTIRE standalone listen, not silently
    // run a partially enabled Phase-0 service.
    deny();
  }
}
