/**
 * CST-DEV Issue #1947 — restricted-role Owner identity lookup.
 * Uses ONLY the same OTP Pool (max 1) as the challenge/receipt store.
 * The role must have V3 six-column SELECT and Owner-only RLS; no writer pool,
 * service_role or SECURITY DEFINER function is permitted.
 */
import type { Pool } from "@workspace/db/pg";
import type { OwnerIdentity } from "./engineeringOwnerOtpCore.js";

type ReadPool=Pick<Pool,"query">;
const PROJECT_ROLE="engineering_owner_otp_dev_login";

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

export async function loadScopedOtpOwner(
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
      (SELECT count(*)::integer FROM pg_policies p
        WHERE p.schemaname='ai_platform' AND p.tablename='internal_users'
          AND p.cmd='SELECT' AND p.roles=ARRAY[current_user]::name[]
          AND p.policyname='engineering_owner_otp_owner_select_v3')
        AS exact_owner_policies
  `);
  const v=g.rows[0] as Record<string,unknown>|undefined;
  if(!v || v["db_role"]!==PROJECT_ROLE || v["login_role"]!==PROJECT_ROLE ||
      v["broad_owner_select"]!==false || v["owner_update"]!==false ||
      v["owner_delete"]!==false || Number(v["exact_owner_policies"])!==1) {
    throw new Error("CST_DEV_OTP_OWNER_READER_SCOPE_DRIFT");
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
