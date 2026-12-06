/**
 * CST-DEV Issue #1947 Stage2 P1 — purpose-specific restricted-role Owner identity lookup.
 * Uses ONLY the same OTP Pool (max 1) as the challenge/receipt store.
 * The role must have V3 six-column SELECT and Owner-only RLS; no writer pool,
 * service_role or SECURITY DEFINER function is permitted.
 */
import type { Pool } from "@workspace/db/pg";
import type { OwnerIdentity } from "./engineeringStage2DesignOtpCore.js";

type ReadPool=Pick<Pool,"query">;
const PROJECT_ROLE="engineering_stage2_design_dev_login";

function parseOwner(value:unknown):OwnerIdentity|null {
  if(!value || typeof value!=="object" || Array.isArray(value))return null;
  const r=value as Record<string,unknown>;
  if(!Number.isSafeInteger(r["id"]) || Number(r["id"])<=0 ||
     typeof r["email"]!=="string" ||
     !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(r["email"]) ||
     r["role"]!=="owner" || r["status"]!=="active" ||
     r["account_type"]!=="internal" ||
     r["must_change_password"]!==false)
    return null;
  return {
    id:Number(r["id"]),email:r["email"] as string,
    role:"owner",status:"active",accountType:"internal",
    mustChangePassword:false,
  };
}

export async function loadScopedStage2DesignOwner(
  pool:ReadPool,
  input:{id?:number;email?:string},
):Promise<OwnerIdentity|null>{
  if((input.id===undefined)===(input.email===undefined))return null;
  const byId=input.id!==undefined;
  if(byId && (!Number.isSafeInteger(input.id)||Number(input.id)<=0))return null;
  if(!byId && (
      typeof input.email!=="string" ||
      input.email.length>320 ||
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(input.email)
    )) return null;
  // Do not trust the role granted by a proxy or a privileged SET ROLE session.
  // This verification is deliberately strict; a real SCRAM/TLS canary still
  // must show both names under the Supavisor pooler before activation.
  const g=await pool.query(`
    SELECT current_user AS db_role, session_user AS login_role,
      has_table_privilege(current_user,'ai_platform.internal_users','SELECT')
        AS broad_owner_select,
      has_table_privilege(current_user,'ai_platform.internal_users','UPDATE')
        AS owner_update,
      has_table_privilege(current_user,'ai_platform.internal_users','DELETE')
        AS owner_delete,
      has_table_privilege(current_user,'ai_platform.internal_users','TRUNCATE')
        AS owner_truncate,
      (has_any_column_privilege(current_user,'ai_platform.internal_users','INSERT')
       OR has_any_column_privilege(current_user,'ai_platform.internal_users','UPDATE')
       OR has_any_column_privilege(current_user,'ai_platform.internal_users','REFERENCES'))
        AS owner_column_write,
      (has_column_privilege(current_user,'ai_platform.internal_users','id','SELECT')
       AND has_column_privilege(current_user,'ai_platform.internal_users','email','SELECT')
       AND has_column_privilege(current_user,'ai_platform.internal_users','role','SELECT')
       AND has_column_privilege(current_user,'ai_platform.internal_users','account_type','SELECT')
       AND has_column_privilege(current_user,'ai_platform.internal_users','status','SELECT')
       AND has_column_privilege(current_user,'ai_platform.internal_users','must_change_password','SELECT'))
        AS required_owner_columns,
      (SELECT COALESCE(bool_or(has_column_privilege(
          current_user,'ai_platform.internal_users',c.column_name,'SELECT')),false)
       FROM information_schema.columns c
       WHERE c.table_schema='ai_platform' AND c.table_name='internal_users'
         AND c.column_name NOT IN (
           'id','email','role','account_type','status','must_change_password'))
        AS extra_owner_columns,
      (SELECT c.relrowsecurity AND
          c.relowner<>(SELECT oid FROM pg_roles WHERE rolname=current_user)
       FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
       WHERE n.nspname='ai_platform' AND c.relname='internal_users')
        AS owner_rls_enabled,
      (SELECT r.rolcanlogin AND NOT r.rolbypassrls AND NOT r.rolsuper
          AND NOT r.rolinherit AND NOT EXISTS(
            SELECT 1 FROM pg_auth_members m WHERE m.member=r.oid)
       FROM pg_roles r WHERE r.rolname=current_user)
        AS role_restricted,
      (SELECT count(*)::integer FROM pg_policies p
        WHERE p.schemaname='ai_platform' AND p.tablename='internal_users'
          AND p.cmd IN ('SELECT','ALL')
          AND (current_user::name=ANY(p.roles) OR 'public'::name=ANY(p.roles)))
        AS applicable_owner_policies,
      (SELECT count(*)::integer FROM pg_policies p
        WHERE p.schemaname='ai_platform' AND p.tablename='internal_users'
          AND p.cmd='SELECT' AND p.roles=ARRAY[current_user]::name[]
          AND p.policyname='engineering_stage2_design_owner_select_v3'
          AND p.permissive='PERMISSIVE' AND p.with_check IS NULL)
        AS exact_owner_policies,
      (SELECT p.qual FROM pg_policies p
        WHERE p.schemaname='ai_platform' AND p.tablename='internal_users'
          AND p.cmd='SELECT' AND p.roles=ARRAY[current_user]::name[]
          AND p.policyname='engineering_stage2_design_owner_select_v3')
        AS owner_policy_qual
  `);
  const v=g.rows[0] as Record<string,unknown>|undefined;
  // Exact PG17 deparse string: never remove punctuation/whitespace inside
  // quoted SQL literals (for example 'ow(ner)' must NOT match 'owner').
  const expectedPolicy="((role = 'owner'::text) AND (account_type = 'internal'::text)"+
    " AND (status = 'active'::text) AND (must_change_password IS FALSE))";
  if(!v || v["db_role"]!==PROJECT_ROLE || v["login_role"]!==PROJECT_ROLE ||
      v["broad_owner_select"]!==false || v["owner_update"]!==false ||
      v["owner_delete"]!==false || v["owner_truncate"]!==false ||
      v["owner_column_write"]!==false ||
      v["required_owner_columns"]!==true || v["extra_owner_columns"]!==false ||
      v["owner_rls_enabled"]!==true || v["role_restricted"]!==true ||
      Number(v["applicable_owner_policies"])!==1 ||
      Number(v["exact_owner_policies"])!==1 ||
      v["owner_policy_qual"]!==expectedPolicy) {
    throw new Error("CST_DEV_STAGE2_DESIGN_OWNER_READER_SCOPE_DRIFT");
  }

  const sql=byId
    ? `SELECT id,email,role,account_type,status,must_change_password
       FROM ai_platform.internal_users WHERE id=$1
         AND role='owner' AND account_type='internal' AND status='active'
         AND must_change_password IS FALSE`
    : `SELECT id,email,role,account_type,status,must_change_password
       FROM ai_platform.internal_users WHERE lower(email)=lower($1)
         AND role='owner' AND account_type='internal' AND status='active'
         AND must_change_password IS FALSE`;
  const q=await pool.query(sql,[byId?input.id:input.email?.toLowerCase()]);
  if(q.rows.length!==1)return null;
  return parseOwner(q.rows[0]);
}
