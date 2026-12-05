import { describe, expect, it } from "vitest";
import type { Pool } from "@workspace/db/pg";
import { loadScopedStage2DesignOwner } from "../engineeringStage2DesignScopedOwnerRead.js";

const role = "engineering_stage2_design_dev_login";
const exactPolicy = "((role = 'owner'::text) AND (account_type = 'internal'::text)" +
  " AND (status = 'active'::text) AND (must_change_password IS FALSE))";
const guard = {
  db_role:role,login_role:role,
  broad_owner_select:false,owner_update:false,owner_delete:false,owner_truncate:false,
  owner_column_write:false,required_owner_columns:true,extra_owner_columns:false,
  owner_rls_enabled:true,role_restricted:true,applicable_owner_policies:1,
  exact_owner_policies:1,owner_policy_qual:exactPolicy,
};
const owner={id:27,email:"synthetic-owner@example.test",role:"owner",account_type:"internal",
  status:"active",must_change_password:false};

function fakePool(overrides:Record<string,unknown> = {}, rows:unknown[]=[owner]) {
  const queries:string[]=[];
  const pool={
    query:async(text:string,params?:unknown[])=>{
      queries.push(text);
      if(text.includes("SELECT current_user AS db_role")) {
        expect(text).toContain("engineering_stage2_design_owner_select_v3");
        expect(text).not.toContain("engineering_owner_otp_owner_select_v3");
        return {rows:[{...guard,...overrides}]};
      }
      if(text.includes("FROM ai_platform.internal_users")) {
        expect(params?.length).toBe(1);
        return {rows};
      }
      throw new Error("UNEXPECTED_SQL");
    },
  } as unknown as Pick<Pool,"query">;
  return {pool,queries};
}
describe("Stage2 dedicated least-privilege Owner reader (read-only)",()=>{
  it("allows the pinned synthetic Owner ID under exact Stage2 role and policy",async()=>{
    const f=fakePool();
    const result=await loadScopedStage2DesignOwner(f.pool,{id:27});
    expect(result).toEqual({id:27,email:owner.email,role:"owner",accountType:"internal",
      status:"active",mustChangePassword:false});
    expect(f.queries).toHaveLength(2);
  });
  it("allows verified owner-email lookup under exact Stage2 role",async()=>{
    const f=fakePool();
    expect((await loadScopedStage2DesignOwner(f.pool,{email:owner.email}))?.id).toBe(27);
  });
  it.each([
    {db_role:"engineering_owner_otp_dev_login"},
    {login_role:"engineering_owner_otp_dev_login"},
    {broad_owner_select:true},
    {owner_column_write:true},
    {extra_owner_columns:true},
    {role_restricted:false},
    {applicable_owner_policies:2},
    {exact_owner_policies:0},
    {owner_policy_qual:"(true)"},
  ])("denies privilege drift %# before reading Owner rows",async override=>{
    const f=fakePool(override);
    await expect(loadScopedStage2DesignOwner(f.pool,{id:27}))
      .rejects.toThrow("CST_DEV_STAGE2_DESIGN_OWNER_READER_SCOPE_DRIFT");
    expect(f.queries).toHaveLength(1);
  });
  it("rejects non-Owner and multirow results even with correct RLS guard",async()=>{
    const f=fakePool({},[{...owner,role:"manager"}]);
    expect(await loadScopedStage2DesignOwner(f.pool,{id:27})).toBeNull();
    const g=fakePool({},[owner,owner]);
    expect(await loadScopedStage2DesignOwner(g.pool,{id:27})).toBeNull();
  });
  it("denies missing or malformed request identifiers before SQL",async()=>{
    const f=fakePool();
    for (const input of [{},{id:0},{id:27,email:owner.email},{email:"bad"}]) {
      expect(await loadScopedStage2DesignOwner(f.pool,input)).toBeNull();
    }
    expect(f.queries).toHaveLength(0);
  });
});
