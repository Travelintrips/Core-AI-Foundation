import { describe, expect, it, vi } from "vitest";
import {
  resolveEngineeringOwnerSession,
  type EngineeringSessionPorts, type VerifiedGoogleOwner,
} from "../engineeringOwnerSession.js";

const owner = {
  id: 1, email: "owner@example.test", role: "owner", accountType: "internal",
  status: "active", mustChangePassword: false,
};
const google: VerifiedGoogleOwner = {
  id: "google_test123456", email: "owner@example.test",
  role: "super_admin", authSource: "supabase_google_identity",
  authSupabaseId: "11111111-1111-4111-8111-111111111111",
  authVerifiedAt: Date.now(),
};
const bearer = "e".repeat(120);
const cookie = "c".repeat(120);
function ports(opts: {
  google?: Partial<VerifiedGoogleOwner>;
  owner?: Partial<typeof owner> | null;
  link?: boolean;
  fail?: boolean;
  expectedOwnerId?: number;
} = {}): EngineeringSessionPorts {
  return {
    expectedOwnerId: opts.expectedOwnerId ?? owner.id,
    verifyInternalCookie: vi.fn(async (_token) => opts.fail ? null : opts.owner === null ? null : {
      ...owner, ...opts.owner,
    }),
    verifyHubGoogleSession: vi.fn(async (_token) => {
      if(opts.fail) throw new Error("HUB_UNAVAILABLE");
      return {...google,...opts.google};
    }),
    verifyHubOwnerLink: vi.fn(async () => opts.link !== false),
    findInternalUserByEmail: vi.fn(async () => opts.owner === null ? null : {...owner,...opts.owner}),
  };
}
describe("CST-DEV Issue 1947 existing Owner session integration",()=>{
  it("reuses verified CST Hub Google Super Admin bearer with internal Owner mapping",async()=>{
    const result = await resolveEngineeringOwnerSession(undefined,bearer,ports());
    expect(result?.method).toBe("VERIFIED_HUB_GOOGLE_BEARER");
    expect(result?.owner.role).toBe("owner");
    expect(result?.sessionToken).toBe(bearer);
  });
  it("reuses a verified internal cookie when no bearer is supplied",async()=>{
    const result = await resolveEngineeringOwnerSession(cookie,undefined,ports());
    expect(result?.method).toBe("INTERNAL_COOKIE");
    expect(result?.sessionToken).toBe(cookie);
  });
  it("rejects both cookie and bearer (ambiguous credentials)",async()=>{
    expect(await resolveEngineeringOwnerSession(cookie,bearer,ports())).toBeNull();
  });
  it("rejects no authenticated token",async()=>{
    expect(await resolveEngineeringOwnerSession(undefined,undefined,ports())).toBeNull();
  });
  it("rejects wrong Google role",async()=>{
    expect(await resolveEngineeringOwnerSession(undefined,bearer,ports({
      google:{role:"manager"},
    }))).toBeNull();
  });
  it("rejects non-Supabase Google session",async()=>{
    expect(await resolveEngineeringOwnerSession(undefined,bearer,ports({
      google:{authSource:"unverified"},
    }))).toBeNull();
  });
  it("rejects stale signed Google session",async()=>{
    expect(await resolveEngineeringOwnerSession(undefined,bearer,ports({
      google:{authVerifiedAt:Date.now()-600_000},
    }))).toBeNull();
  });
  it("rejects wrong Google auth UUID",async()=>{
    expect(await resolveEngineeringOwnerSession(undefined,bearer,ports({
      google:{authSupabaseId:"not-uuid"},
    }))).toBeNull();
  });
  it("rejects missing CST Hub Owner link",async()=>{
    expect(await resolveEngineeringOwnerSession(undefined,bearer,ports({
      link:false,
    }))).toBeNull();
  });
  it("rejects missing internal Owner mapping",async()=>{
    expect(await resolveEngineeringOwnerSession(undefined,bearer,ports({
      owner:null,
    }))).toBeNull();
  });
  it("rejects internal Owner email mismatch",async()=>{
    expect(await resolveEngineeringOwnerSession(undefined,bearer,ports({
      owner:{email:"attacker@example.test"},
    }))).toBeNull();
  });
  it.each(["manager","admin","internal_staff"])("rejects mapped role %s",async role=>{
    expect(await resolveEngineeringOwnerSession(undefined,bearer,ports({
      owner:{role},
    }))).toBeNull();
  });
  it("rejects inactive internal Owner",async()=>{
    expect(await resolveEngineeringOwnerSession(undefined,bearer,ports({
      owner:{status:"suspended"},
    }))).toBeNull();
  });
  it("rejects external account",async()=>{
    expect(await resolveEngineeringOwnerSession(undefined,bearer,ports({
      owner:{accountType:"customer"},
    }))).toBeNull();
  });
  it("rejects account with password-change restriction without resetting password",async()=>{
    expect(await resolveEngineeringOwnerSession(undefined,bearer,ports({
      owner:{mustChangePassword:true},
    }))).toBeNull();
  });
  it("fails closed when Google Hub verifier is unavailable",async()=>{
    expect(await resolveEngineeringOwnerSession(undefined,bearer,ports({
      fail:true,
    }))).toBeNull();
  });
  it("fails closed for malformed bearer",async()=>{
    expect(await resolveEngineeringOwnerSession(undefined,"bad",ports())).toBeNull();
  });
  it("rejects second active Owner even if role would normally be eligible",async()=>{
    expect(await resolveEngineeringOwnerSession(cookie,undefined,ports({
      owner:{id:999},
    }))).toBeNull();
    expect(await resolveEngineeringOwnerSession(undefined,bearer,ports({
      owner:{id:999},
    }))).toBeNull();
  });
  it("rejects unpinned/invalid designated Owner ID",async()=>{
    expect(await resolveEngineeringOwnerSession(cookie,undefined,ports({
      expectedOwnerId:0,
    }))).toBeNull();
    expect(await resolveEngineeringOwnerSession(undefined,bearer,ports({
      expectedOwnerId:-1,
    }))).toBeNull();
  });
  it("rejects a verified session when expected Owner ID differs",async()=>{
    expect(await resolveEngineeringOwnerSession(cookie,undefined,ports({
      expectedOwnerId:2,
    }))).toBeNull();
    expect(await resolveEngineeringOwnerSession(undefined,bearer,ports({
      expectedOwnerId:2,
    }))).toBeNull();
  });

});
