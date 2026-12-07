/**
 * Policy B only: read the existing CST-DEV internal Owner using the SAME
 * purpose-bound PostgreSQL role as the OTP store. No privileged global pool.
 * This module is source-only, never mounted in the shared API.
 */
import type {Pool} from "@workspace/db/pg";
import type {VerifiedExistingOwner} from "./engineeringStage2PolicyBOwnerConsentCore.js";

const ROLE="engineering_stage2_policy_b_dev_login";
const TABLE="ai_platform.internal_users";
const EMAIL=/^[^\s@<>"\r\n]+@[^\s@<>"\r\n]+\.[^\s@<>"\r\n]+$/;
type ReadPool=Pick<Pool,"query">;
type Row=Record<string,unknown>;
const expectedPolicy="((role = 'owner'::text) AND (account_type = 'internal'::text)"+
  " AND (status = 'active'::text) AND (must_change_password IS FALSE))";

/** A separate guard is required per lookup; do not cache a session's Owner. */
export async function loadScopedPolicyBOwner(
  pool:ReadPool, email:string, expectedOwnerId:number
):Promise<VerifiedExistingOwner|null>{
  if(!pool || typeof pool.query!=="function" ||
     typeof email!=="string" || email.length>320 || !EMAIL.test(email) ||
     !Number.isSafeInteger(expectedOwnerId) || expectedOwnerId<=0) return null;
  const g=await pool.query(`
    SELECT current_user AS db_role,session_user AS login_role,
      (SELECT r.rolcanlogin AND NOT r.rolsuper AND NOT r.rolbypassrls
          AND NOT r.rolinherit AND r.rolconnlimit=1
          AND NOT EXISTS(SELECT 1 FROM pg_auth_members m WHERE m.member=r.oid)
       FROM pg_roles r WHERE r.rolname=current_user) AS role_restricted,
      has_table_privilege(current_user,'ai_platform.internal_users','SELECT') AS broad_select,
      has_table_privilege(current_user,'ai_platform.internal_users','UPDATE') AS table_update,
      has_table_privilege(current_user,'ai_platform.internal_users','DELETE') AS table_delete,
      (has_any_column_privilege(current_user,'ai_platform.internal_users','INSERT')
        OR has_any_column_privilege(current_user,'ai_platform.internal_users','UPDATE')
        OR has_any_column_privilege(current_user,'ai_platform.internal_users','REFERENCES'))
         AS column_write,
      (has_column_privilege(current_user,'ai_platform.internal_users','id','SELECT')
        AND has_column_privilege(current_user,'ai_platform.internal_users','email','SELECT')
        AND has_column_privilege(current_user,'ai_platform.internal_users','role','SELECT')
        AND has_column_privilege(current_user,'ai_platform.internal_users','account_type','SELECT')
        AND has_column_privilege(current_user,'ai_platform.internal_users','status','SELECT')
        AND has_column_privilege(current_user,'ai_platform.internal_users','must_change_password','SELECT'))
         AS six_columns_only,
      (SELECT COALESCE(bool_or(has_column_privilege(
         current_user,'ai_platform.internal_users',c.column_name,'SELECT')),false)
       FROM information_schema.columns c
       WHERE c.table_schema='ai_platform' AND c.table_name='internal_users'
         AND c.column_name NOT IN
           ('id','email','role','account_type','status','must_change_password'))
         AS extra_columns,
      (SELECT c.relrowsecurity AND c.relowner <>
         (SELECT oid FROM pg_roles WHERE rolname=current_user)
       FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
       WHERE n.nspname='ai_platform' AND c.relname='internal_users') AS owner_rls,
      (SELECT count(*)::integer FROM pg_policies p
       WHERE p.schemaname='ai_platform' AND p.tablename='internal_users'
         AND p.cmd IN ('SELECT','ALL')
         AND (p.roles=ARRAY[current_user]::name[] OR 'public'::name=ANY(p.roles)))
         AS applicable_select_policies,
      (SELECT count(*)::integer FROM pg_policies p
       WHERE p.schemaname='ai_platform' AND p.tablename='internal_users'
         AND p.cmd='SELECT' AND p.roles=ARRAY[current_user]::name[]
         AND p.permissive='PERMISSIVE' AND p.with_check IS NULL
         AND p.policyname='engineering_stage2_policy_b_owner_read')
         AS exact_owner_policies,
      (SELECT p.qual FROM pg_policies p
       WHERE p.schemaname='ai_platform' AND p.tablename='internal_users'
         AND p.policyname='engineering_stage2_policy_b_owner_read'
         AND p.roles=ARRAY[current_user]::name[]) AS owner_policy_qual
  `);
  const r=g.rows[0] as Row|undefined;
  if(!r || r["db_role"]!==ROLE || r["login_role"]!==ROLE ||
     r["role_restricted"]!==true || r["broad_select"]!==false ||
     r["table_update"]!==false || r["table_delete"]!==false ||
     r["column_write"]!==false || r["six_columns_only"]!==true ||
     r["extra_columns"]!==false || r["owner_rls"]!==true ||
     Number(r["applicable_select_policies"])!==1 ||
     Number(r["exact_owner_policies"])!==1 ||
     r["owner_policy_qual"]!==expectedPolicy)
     throw Error("POLICY_B_OWNER_READ_ROLE_OR_RLS_DRIFT");
  const q=await pool.query(`
    SELECT id,email,role,account_type,status,must_change_password
    FROM ${TABLE}
    WHERE id=$1 AND lower(email)=lower($2)
      AND role='owner' AND account_type='internal'
      AND status='active' AND must_change_password IS FALSE
  `,[expectedOwnerId,email.toLowerCase()]);
  if(q.rows.length!==1)return null;
  const x=q.rows[0] as Row;
  if(x["id"]!==expectedOwnerId || x["role"]!=="owner" ||
     x["account_type"]!=="internal" || x["status"]!=="active" ||
     x["must_change_password"]!==false ||
     typeof x["email"]!=="string" ||
     x["email"].toLowerCase()!==email.toLowerCase())
     return null;
  return {id:expectedOwnerId,email:x["email"],role:"owner",
    accountType:"internal",status:"active",mustChangePassword:false};
}
