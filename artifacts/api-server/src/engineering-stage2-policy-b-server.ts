/**
 * CST-DEV Policy B only: optional, isolated HTTP listener.
 *
 * Entry must first validate the entire config before loading this module.
 * No shared app/index import, no scheduler, signing, dispatch or PROD API.
 * The special PostgreSQL LOGIN role and Policy B tables must already be
 * separately authorized/provisioned; no DDL or role modification here.
 */
import {Pool as PostgresPool} from "@workspace/db/pg";
import type {Server} from "node:http";
import {
  createStage2PolicyBStandaloneApp
} from "./engineering-stage2-policy-b-standalone-runtime.js";
import {
  createStage2PolicyBGithubReviewVerifier
} from "./services/engineeringStage2PolicyBGithubEvidenceVerifier.js";
import {
  createEngineeringOwnerOtpStandaloneDelivery
} from "./services/engineeringOwnerOtpStandaloneMail.js";
import {loadScopedPolicyBOwner} from
  "./services/engineeringStage2PolicyBOwnerRead.js";
import type {PolicyBStartupConfig} from
  "./engineering-stage2-policy-b-bootstrap-config.js";

const ROLE="engineering_stage2_policy_b_dev_login";
const REQUIRED_BOOTSTRAP_PATHS=Object.freeze([
  "artifacts/api-server/src/engineering-stage2-policy-b-bootstrap-config.ts",
  "artifacts/api-server/src/engineering-stage2-policy-b-server.ts",
  "artifacts/api-server/src/engineering-stage2-policy-b-standalone.ts"
]);
export interface PolicyBRunningStandalone {
  stop():Promise<void>;
}

/**
 * Fail before listen if purpose role is absent, overprivileged, or the
 * current source-review PR has been changed/revoked. Never issue OTP here.
 */
export async function startPolicyBStandalone(
  config:PolicyBStartupConfig
):Promise<PolicyBRunningStandalone> {
  const pool=new PostgresPool({
    host:config.db.host,port:5432,database:"postgres",
    user:config.db.username,password:config.db.password,
    ssl:{ca:config.db.ca,rejectUnauthorized:true,minVersion:"TLSv1.2"},
    max:1,idleTimeoutMillis:5000,connectionTimeoutMillis:3000,
    application_name:"cst-dev-policy-b-standalone"
  });
  // Idle PG failure must not print credentials, connection string or OTP.
  pool.on("error",()=>{console.warn("[policy-b] DB_IDLE_CONNECTION_CLOSED");});
  let server:Server|undefined;
  try {
    const query=await pool.query(`
      SELECT current_user AS db_role,session_user AS login_role,
        (SELECT r.rolcanlogin AND NOT r.rolsuper AND NOT r.rolbypassrls
          AND NOT r.rolinherit AND NOT r.rolcreaterole
          AND NOT r.rolcreatedb AND NOT r.rolreplication
          AND r.rolconnlimit=1
          AND r.rolvaliduntil>clock_timestamp()
          AND NOT EXISTS(SELECT 1 FROM pg_auth_members m WHERE m.member=r.oid)
         FROM pg_roles r WHERE r.rolname=current_user) AS restricted,
        to_regclass('ai_platform.engineering_stage2_policy_b_challenges')
          IS NOT NULL AS challenge_table,
        to_regclass('ai_platform.engineering_stage2_policy_b_decisions')
          IS NOT NULL AS decision_table,
        (SELECT c.relrowsecurity AND c.relforcerowsecurity
         FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
         WHERE n.nspname='ai_platform'
         AND c.relname='engineering_stage2_policy_b_challenges')
          AS challenge_forced_rls,
        (SELECT c.relrowsecurity AND c.relforcerowsecurity
         FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
         WHERE n.nspname='ai_platform'
         AND c.relname='engineering_stage2_policy_b_decisions')
          AS decision_forced_rls
    `);
    const r=query.rows[0] as Record<string,unknown>|undefined;
    if(!r || r["db_role"]!==ROLE || r["login_role"]!==ROLE ||
       r["restricted"]!==true || r["challenge_table"]!==true ||
       r["decision_table"]!==true ||
       r["challenge_forced_rls"]!==true ||
       r["decision_forced_rls"]!==true)
       throw Error("POLICY_B_STARTUP_DB_ROLE_DENIED");

    const existingOwner=await loadScopedPolicyBOwner(
      pool,config.ownerEmail,config.ownerId
    );
    if(!existingOwner)
      throw Error("POLICY_B_STARTUP_EXISTING_OWNER_NOT_BOUND");

    const review=createStage2PolicyBGithubReviewVerifier({
      enabled:true,prNumber:config.githubPrNumber,
      bearer:config.githubReadOnlyToken,
      requiredSourceFiles:REQUIRED_BOOTSTRAP_PATHS
    });
    if(await review.verifyCurrentSourceReview(config.evidence)!==true)
      throw Error("POLICY_B_STARTUP_REVIEW_REVOKED");

    // Existing SMTP transport is reused; this does NOT reuse the old OTP
    // purpose, SQL challenge or receipt. This constructor sends no mail.
    const delivery=createEngineeringOwnerOtpStandaloneDelivery();
    const app=createStage2PolicyBStandaloneApp({
      enabled:true,project:config.project,environment:"development",
      expectedOwnerId:config.ownerId,evidence:config.evidence,
      otpKeyBase64url:config.otpKeyBase64url,
      dedicatedPolicyBPool:pool,
      ownerEmail:config.ownerEmail,
      readOnlyGithubPrNumber:config.githubPrNumber,
      readOnlyGithubBearer:config.githubReadOnlyToken,
      deliverOtp:delivery
    });
    server=await new Promise<Server>((resolve,reject)=>{
      const listening=app.listen(config.port,"127.0.0.1");
      const onError=(error:Error)=>reject(error);
      listening.once("error",onError);
      listening.once("listening",()=>{
        listening.removeListener("error",onError);
        resolve(listening);
      });
    });
    // No Owner identity, token, email, OTP, CA, URL or credentials in logs.
    console.info("[policy-b] DEV_STANDALONE_LOOPBACK_READY");
    return Object.freeze({
      stop:async()=>{
        if(server?.listening){
          await new Promise<void>((resolve,reject)=>{
            server!.close(error=>error?reject(error):resolve());
          });
        }
        await pool.end();
      }
    });
  }catch {
    if(server?.listening){
      await new Promise<void>(resolve=>server!.close(()=>resolve()));
    }
    await pool.end().catch(()=>undefined);
    throw Error("POLICY_B_STANDALONE_STARTUP_DENIED");
  }
}
