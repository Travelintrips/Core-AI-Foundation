import test from "node:test";
import assert from "node:assert/strict";
import {resolveEngineeringOwnerSession} from "../../artifacts/api-server/src/services/engineeringOwnerSession.ts";
import {createPolicyBExistingOwnerIdentityPort} from "../../artifacts/api-server/src/services/engineeringStage2PolicyBOwnerIdentityPort.ts";

const COOKIE="synthetic_live_internal_session_example_".repeat(3);
const BEARER="synthetic_google_super_admin_bearer_token_".repeat(3);
const OWNER_ID=27;
const actor=()=>({
  id:"google_synthetic-user-01",
  email:"owner@example.test",
  role:"super_admin",authSource:"supabase_google_identity",
  authSupabaseId:"11111111-1111-4111-8111-111111111111",
  authVerifiedAt:Date.now()
});
const owner=()=>({
  id:OWNER_ID,email:"owner@example.test",role:"owner",accountType:"internal",
  status:"active",mustChangePassword:false
});
function setup({mode="INTERNAL_COOKIE",capturedToken=mode==="INTERNAL_COOKIE"?COOKIE:BEARER,
                  enabled=true,alter}={}){
  const state={owner:owner(),actor:actor(),cookieValid:true,linkValid:true,calls:[]};
  alter?.(state);
  const ports={
    expectedOwnerId:OWNER_ID,
    verifyInternalCookie:async(token)=>{
      state.calls.push("cookie");
      return token===COOKIE&&state.cookieValid?state.owner:null;
    },
    verifyHubGoogleSession:async(token)=>{
      state.calls.push("google");
      if(token!==BEARER)throw Error("synthetic JWT not accepted");
      return state.actor;
    },
    verifyHubOwnerLink:async(_actor,token)=>{
      state.calls.push("link");
      return token===BEARER&&state.linkValid;
    },
    findInternalUserByEmail:async(email)=>{
      state.calls.push("email");
      return email.toLowerCase()==="owner@example.test"?state.owner:null;
    }
  };
  const boundary={enabled,mode,capturedToken,
    existingSession:ports,resolveExistingOwner:resolveEngineeringOwnerSession};
  return {state,boundary,ports};
}
function make(set){return createPolicyBExistingOwnerIdentityPort(set.boundary)}
test("reuses real existing resolver: internal cookie to pinned existing Owner only",async()=>{
  const s=setup(),p=make(s);
  const a=await p.authenticate(COOKIE);
  assert.deepEqual(a,owner());
  assert.deepEqual(s.state.calls,["cookie"]);
});
test("reuses real resolver: verified Google Super Admin bearer to pinned internal Owner",async()=>{
  const s=setup({mode:"VERIFIED_HUB_GOOGLE_BEARER"}),p=make(s);
  const a=await p.authenticate(BEARER);
  assert.deepEqual(a,owner());
  assert.deepEqual(s.state.calls,["google","link","email"]);
});
test("every subsequent call rechecks the current Owner state",async()=>{
  const s=setup(),p=make(s);
  assert.ok(await p.authenticate(COOKIE));
  s.state.owner.status="suspended";
  assert.equal(await p.authenticate(COOKIE),null);
  assert.deepEqual(s.state.calls,["cookie","cookie"]);
});
test("changed session token is rejected before calling resolver",async()=>{
  const s=setup(),p=make(s);
  assert.equal(await p.authenticate(COOKIE+"x"),null);
  assert.deepEqual(s.state.calls,[]);
});
test("missing token rejected",async()=>{
  const s=setup(),p=make(s);
  assert.equal(await p.authenticate(undefined),null);
  assert.deepEqual(s.state.calls,[]);
});
test("bearer token cannot be treated as a cookie",async()=>{
  const s=setup(),p=make(s);
  assert.equal(await p.authenticate(BEARER),null);
  assert.deepEqual(s.state.calls,[]);
});
test("default-off trust boundary cannot construct a caller with authority",()=>{
  const s=setup({enabled:false});
  assert.throws(()=>make(s),/TRUST_BOUNDARY_REQUIRED/);
});
test("port injection without existing resolver rejected",()=>{
  const s=setup();s.boundary.resolveExistingOwner=undefined;
  assert.throws(()=>make(s),/TRUST_BOUNDARY_REQUIRED/);
});
test("existing resolver missing a verifier rejected",()=>{
  const s=setup();s.boundary.existingSession.verifyHubOwnerLink=undefined;
  assert.throws(()=>make(s),/TRUST_BOUNDARY_REQUIRED/);
});
test("current Owner role admin rather than owner rejected",async()=>{
  const s=setup({alter:s=>{s.owner.role="admin"}}),p=make(s);
  assert.equal(await p.authenticate(COOKIE),null);
});
test("current Owner account type must be internal",async()=>{
  const s=setup({alter:s=>{s.owner.accountType="external"}}),p=make(s);
  assert.equal(await p.authenticate(COOKIE),null);
});
test("Owner ID must match immutable expected Owner",async()=>{
  const s=setup({alter:s=>{s.owner.id=29}}),p=make(s);
  assert.equal(await p.authenticate(COOKIE),null);
});
test("Google actor role non-SuperAdmin rejected by existing resolver",async()=>{
  const s=setup({mode:"VERIFIED_HUB_GOOGLE_BEARER",alter:s=>{s.actor.role="admin"}}),p=make(s);
  assert.equal(await p.authenticate(BEARER),null);
});
test("Google auth source cannot be forged from ordinary account",async()=>{
  const s=setup({mode:"VERIFIED_HUB_GOOGLE_BEARER",alter:s=>{s.actor.authSource="unknown"}}),p=make(s);
  assert.equal(await p.authenticate(BEARER),null);
});
test("stale Google proof denied by existing resolver",async()=>{
  const s=setup({mode:"VERIFIED_HUB_GOOGLE_BEARER",alter:s=>{s.actor.authVerifiedAt=Date.now()-360_000}}),p=make(s);
  assert.equal(await p.authenticate(BEARER),null);
});
test("missing verified owner identity link denied",async()=>{
  const s=setup({mode:"VERIFIED_HUB_GOOGLE_BEARER",alter:s=>{s.linkValid=false}}),p=make(s);
  assert.equal(await p.authenticate(BEARER),null);
});
test("Google login email must map to the existing internal Owner",async()=>{
  const s=setup({mode:"VERIFIED_HUB_GOOGLE_BEARER",alter:s=>{s.actor.email="wrong@example.test"}}),p=make(s);
  assert.equal(await p.authenticate(BEARER),null);
});
test("existing resolver cannot return mismatched transport method",async()=>{
  const s=setup();
  s.boundary.resolveExistingOwner=async(_cookie,_bearer)=>{
    return {owner:owner(),sessionToken:COOKIE,method:"VERIFIED_HUB_GOOGLE_BEARER"};
  };
  assert.equal(await make(s).authenticate(COOKIE),null);
});
test("existing resolver cannot return a different session token",async()=>{
  const s=setup();
  s.boundary.resolveExistingOwner=async()=>({
    owner:owner(),sessionToken:BEARER,method:"INTERNAL_COOKIE"
  });
  assert.equal(await make(s).authenticate(COOKIE),null);
});
test("resolver exception must not grant a decision",async()=>{
  const s=setup();s.boundary.resolveExistingOwner=async()=>{throw Error("test network error")};
  assert.equal(await make(s).authenticate(COOKIE),null);
});
test("no ability to issue an OTP, merge, or deploy from this adapter",()=>{
  const p=make(setup());
  assert.deepEqual(Object.keys(p),["authenticate"]);
  assert.equal(p.issueOtp,undefined);
  assert.equal(p.deploy,undefined);
  assert.equal(p.merge,undefined);
  assert.equal(p.approve,undefined);
});
