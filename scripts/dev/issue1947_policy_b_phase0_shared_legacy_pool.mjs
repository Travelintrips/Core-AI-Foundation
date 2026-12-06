/**
 * CST-DEV Issue #1947 — Phase-0 shared-pool admission, SOURCE ONLY.
 *
 * Existing Owner OTP DB role has CONNECTION LIMIT 1. Never create a second
 * pg.Pool, acquire a writer connection, alter role, or mount a runtime here.
 * A future separately reviewed existing OTP standalone runtime can hand off
 * its ONE existing restricted pool and its trusted Hub/Owner verification.
 *
 * This component does not open a listener, email, write database records,
 * grant LOGIN, execute a schema migration, or dispatch a worker.
 */
import {createPolicyBPhase0BootstrapIntent,PHASE0_PROJECT} from
  "./issue1947_policy_b_phase0_bootstrap_intent.mjs";

const ROLE="engineering_owner_otp_dev_login";
const ROLE_SQL=[
  "SELECT current_user AS db_role,session_user AS login_role,",
  "(SELECT r.rolcanlogin AND NOT r.rolinherit AND NOT r.rolsuper",
  "AND NOT r.rolbypassrls AND NOT r.rolcreaterole",
  "AND NOT r.rolcreatedb AND NOT r.rolreplication",
  "AND r.rolconnlimit=1 AND r.rolvaliduntil>now()",
  "AND NOT EXISTS(SELECT 1 FROM pg_auth_members m WHERE m.member=r.oid)",
  "FROM pg_roles r WHERE r.rolname=current_user) AS role_restricted,",
  "(SELECT c.relrowsecurity AND c.relowner<>(",
  "SELECT oid FROM pg_roles WHERE rolname=current_user)",
  "FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace",
  "WHERE n.nspname='ai_platform' AND c.relname='internal_users')",
  "AS owner_rls_enabled,",
  "has_table_privilege(current_user,'ai_platform.internal_users','SELECT')",
  "AS owner_table_broad_select,",
  "has_any_column_privilege(current_user,'ai_platform.internal_users','UPDATE')",
  "AS owner_column_update,",
  "has_any_column_privilege(current_user,'ai_platform.internal_users','INSERT')",
  "AS owner_column_insert,",
  "has_table_privilege(current_user,'ai_platform.internal_users','DELETE')",
  "AS owner_table_delete,",
  "(SELECT count(*)::integer FROM pg_policies p",
  "WHERE p.schemaname='ai_platform' AND p.tablename='internal_users'",
  "AND p.cmd IN ('SELECT','ALL')",
  "AND (current_user::name=ANY(p.roles) OR 'public'::name=ANY(p.roles)))",
  "AS applicable_owner_policies,",
  "(SELECT count(*)::integer FROM information_schema.columns c",
  "WHERE c.table_schema='ai_platform' AND c.table_name='internal_users'",
  "AND c.column_name IN ('id','email','role','account_type','status',",
  "'must_change_password')",
  "AND has_column_privilege(current_user,'ai_platform.internal_users',",
  "c.column_name,'SELECT')) AS required_metadata_columns,",
  "(SELECT count(*)::integer FROM information_schema.columns c",
  "WHERE c.table_schema='ai_platform' AND c.table_name='internal_users'",
  "AND c.column_name NOT IN ('id','email','role','account_type','status',",
  "'must_change_password')",
  "AND has_column_privilege(current_user,'ai_platform.internal_users',",
  "c.column_name,'SELECT')) AS extra_owner_columns;"
].join(" ");
function denied(code){throw Error("PHASE0_SHARED_OWNER_POOL_"+code);}
function restricted(row){
 return row?.db_role===ROLE&&row.login_role===ROLE&&
   row.role_restricted===true&&row.owner_rls_enabled===true&&
   row.owner_table_broad_select===false&&
   row.owner_column_insert===false&&row.owner_column_update===false&&
   row.owner_table_delete===false&&
   Number(row.applicable_owner_policies)===1&&
   Number(row.required_metadata_columns)===6&&
   Number(row.extra_owner_columns)===0;
}
/**
 * All trusted ports are server-side; no HTTP body/env/PR data can supply
 * them. bindExistingOwner MUST reuse the exact provided legacy pool by calling
 * the existing createPhase0LiveExistingOwnerVerifier with that same pool.
 *
 * No default-enable or second connection. The pool used by the legacy OTP
 * router must be the same object handed to this constructor.
 */
export async function composePhase0WithLegacyOwnerPool({
 enabled=false,project,environment,
 existingOtpPool,bindExistingOwner,
 verifyCurrentGithubReview,recordDurableIntent,
 secretBase64url
}={}){
 if(enabled!==true||project!==PHASE0_PROJECT||
   environment!=="development")denied("DEFAULT_OFF");
 if(!existingOtpPool||existingOtpPool.options?.max!==1||
   typeof existingOtpPool.query!=="function"||
   typeof bindExistingOwner!=="function"||
   typeof verifyCurrentGithubReview!=="function"||
   typeof recordDurableIntent!=="function"||
   typeof secretBase64url!=="string")
   denied("TRUSTED_PORTS_REQUIRED");
 let row;
 try{
  const result=await existingOtpPool.query(ROLE_SQL);
  row=result?.rows?.length===1?result.rows[0]:null;
 }catch{denied("ROLE_READ_UNAVAILABLE")}
 if(!restricted(row))denied("RESTRICTED_LEGACY_ROLE_NOT_PROVEN");
 let owner;
 try{owner=await bindExistingOwner(existingOtpPool)}
 catch{denied("EXISTING_OWNER_BINDING_FAILED")}
 if(!owner||typeof owner.verifyHubOwner!=="function")
   denied("EXISTING_OWNER_BINDING_INVALID");
 const core=createPolicyBPhase0BootstrapIntent({
   secretBase64url,
   verifyHubOwner:owner.verifyHubOwner,
   verifyCurrentGithubReview,
   recordDurableIntent
 });
 // The caller must keep the pool alive; this function owns no DB sockets.
 // Only expose non-authorizing intent methods, not SQL or pool references.
 return Object.freeze({
   issue:core.issue,
   confirm:core.confirm,
   status:core.status
 });
}
