import test from "node:test";
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {
 composePhase0WithLegacyOwnerPool
} from "./issue1947_policy_b_phase0_shared_legacy_pool.mjs";
import {
 PHASE0_PROJECT,PHASE0_HOST,PHASE0_EXPLICIT_ACTION,
 PHASE0_PURPOSE
} from "./issue1947_policy_b_phase0_bootstrap_intent.mjs";
const key=Buffer.alloc(32,51).toString("base64url");
const token=[
 Buffer.from('{"alg":"HS256"}').toString("base64url"),
 Buffer.from('{"sub":"offline-owner"}').toString("base64url"),
 "a".repeat(46)
].join(".");
const row=()=>({
 db_role:"engineering_owner_otp_dev_login",
 login_role:"engineering_owner_otp_dev_login",
 role_restricted:true,owner_rls_enabled:true,
 owner_table_broad_select:false,owner_column_insert:false,
 owner_column_update:false,owner_table_delete:false,
 applicable_owner_policies:1,required_metadata_columns:6,
 extra_owner_columns:0
});
function setup({
 enabled=true,role=row(),max=1,dbError=false,
 ownerValid=true,reviewValid=true,auditValid=true
}={}){
 const history={queries:[],bound:[],ownerCalls:0,
   reviewCalls:0,audits:[]};
 const pool={options:{max},query:async(sql)=>{
   history.queries.push(sql);
   if(dbError)throw Error("synthetic database network unavailable");
   return {rows:[role]};
 }};
 const ports={
   enabled,project:PHASE0_PROJECT,environment:"development",
   existingOtpPool:pool,
   bindExistingOwner:async(p)=>{
     history.bound.push(p);
     return {verifyHubOwner:async()=>{
       history.ownerCalls++;
       return ownerValid?{
         identitySource:"VERIFIED_CST_HUB_GOOGLE_SUPERADMIN",
         ownerLinked:true,ownerId:27,role:"owner",accountType:"internal",
         status:"active",mustChangePassword:false,verifiedAtMs:Date.now()
       }:null;
     }};
   },
   verifyCurrentGithubReview:async()=>{
     history.reviewCalls++;return reviewValid;
   },
   recordDurableIntent:async(payload,digest)=>{
     history.audits.push({payload,digest});
     return auditValid?{
       stored:true,exclusiveCreateSynced:true,purpose:PHASE0_PURPOSE,
       receiptId:randomUUID(),payloadSha256:digest
     }:null;
   },
   secretBase64url:key
 };
 return {history,pool,ports};
}
test("DEFAULT-OFF denies before querying any PostgreSQL role",async()=>{
 const f=setup({enabled:false});
 await assert.rejects(composePhase0WithLegacyOwnerPool(f.ports),
   /PHASE0_SHARED_OWNER_POOL_DEFAULT_OFF/);
 assert.deepEqual(f.history.queries,[]);
});
test("wrong environment or project never queries existing service pool",async()=>{
 for(const patch of [{environment:"production"},{project:"PROD"},
   {environment:"test"},{project:"different-project"}]){
   const f=setup();Object.assign(f.ports,patch);
   await assert.rejects(composePhase0WithLegacyOwnerPool(f.ports),
     /PHASE0_SHARED_OWNER_POOL_DEFAULT_OFF/);
   assert.equal(f.history.queries.length,0);
 }
});
test("pool MUST be existing max=1; second/writer/global pool refused",async()=>{
 for(const max of [0,2,10,-1]){
   const f=setup({max});
   await assert.rejects(composePhase0WithLegacyOwnerPool(f.ports),
     /PHASE0_SHARED_OWNER_POOL_TRUSTED_PORTS_REQUIRED/);
   assert.deepEqual(f.history.queries,[]);
 }
});
test("no pool or fake query function refuses before any side effect",async()=>{
 const f=setup();
 f.ports.existingOtpPool={options:{max:1},query:"not callable"};
 await assert.rejects(composePhase0WithLegacyOwnerPool(f.ports),
   /PHASE0_SHARED_OWNER_POOL_TRUSTED_PORTS_REQUIRED/);
});
test("the role-introspection query is ONLY SELECT and returns no passwords",async()=>{
 const f=setup();
 await composePhase0WithLegacyOwnerPool(f.ports);
 assert.equal(f.history.queries.length,1);
 const sql=f.history.queries[0];
 assert.match(sql,/^SELECT current_user AS db_role/);
 assert.doesNotMatch(sql,/\b(?:INSERT INTO|UPDATE ai_platform|DELETE FROM|CREATE ROLE|ALTER ROLE|DROP ROLE|SET ROLE)\b/i);
 // The permitted Owner metadata includes must_change_password (boolean).
 // Reject secret-bearing columns, not that allowed metadata column name.
 assert.doesNotMatch(sql,/\b(?:password_hash|private_key|receipt_mac|otp_hmac|access_token|session_secret)\b/i);
 assert.ok(sql.includes("rolconnlimit=1"));
 assert.ok(sql.includes("pg_policies"));
});
test("the actual existing pool identity is forwarded unchanged to Owner binding",async()=>{
 const f=setup();const core=await composePhase0WithLegacyOwnerPool(f.ports);
 assert.equal(f.history.bound.length,1);
 assert.equal(f.history.bound[0],f.pool);
 assert.deepEqual(Object.keys(core),["issue","confirm","status"]);
 assert.equal(core.status().canApplySchema,false);
});
test("postgres or changed current/session role cannot fake restricted legacy login",async()=>{
 for(const patch of [{db_role:"postgres"},{login_role:"postgres"},
   {db_role:"engineering_stage2_policy_b_dev_login"}]){
   const f=setup({role:{...row(),...patch}});
   await assert.rejects(composePhase0WithLegacyOwnerPool(f.ports),
     /PHASE0_SHARED_OWNER_POOL_RESTRICTED_LEGACY_ROLE_NOT_PROVEN/);
   assert.equal(f.history.bound.length,0);
 }
});
test("widened RLS or owner column access cannot pass startup",async()=>{
 for(const patch of [
  {role_restricted:false},{owner_rls_enabled:false},
  {owner_table_broad_select:true},{owner_column_insert:true},
  {owner_column_update:true},{owner_table_delete:true},
  {applicable_owner_policies:0},{applicable_owner_policies:2},
  {required_metadata_columns:5},{extra_owner_columns:1}
 ]){
   const f=setup({role:{...row(),...patch}});
   await assert.rejects(composePhase0WithLegacyOwnerPool(f.ports),
     /PHASE0_SHARED_OWNER_POOL_RESTRICTED_LEGACY_ROLE_NOT_PROVEN/);
   assert.equal(f.history.bound.length,0);
 }
});
test("DB error fails closed without binding a verifier",async()=>{
 const f=setup({dbError:true});
 await assert.rejects(composePhase0WithLegacyOwnerPool(f.ports),
   /PHASE0_SHARED_OWNER_POOL_ROLE_READ_UNAVAILABLE/);
 assert.equal(f.history.bound.length,0);
});
test("Owner adapter constructor errors are not treated as consent",async()=>{
 const f=setup();
 f.ports.bindExistingOwner=async()=>{throw Error("unavailable")};
 await assert.rejects(composePhase0WithLegacyOwnerPool(f.ports),
   /PHASE0_SHARED_OWNER_POOL_EXISTING_OWNER_BINDING_FAILED/);
});
test("invalid Owner adapter cannot construct Phase0 core",async()=>{
 const f=setup();
 f.ports.bindExistingOwner=async()=>({verifyHubOwner:true});
 await assert.rejects(composePhase0WithLegacyOwnerPool(f.ports),
   /PHASE0_SHARED_OWNER_POOL_EXISTING_OWNER_BINDING_INVALID/);
});
test("successful synthetic Owner issue+confirm records only bootstrap intent",async()=>{
 const f=setup();const core=await composePhase0WithLegacyOwnerPool(f.ports);
 const issue=await core.issue({bearerToken:token,origin:PHASE0_HOST});
 assert.equal(issue.code,"PHASE0_CHALLENGE_ISSUED");
 const receipt=await core.confirm({bearerToken:token,origin:PHASE0_HOST,
   nonce:issue.nonce,csrf:issue.csrf,contextSha256:issue.contextSha256,
   explicitAction:PHASE0_EXPLICIT_ACTION});
 assert.equal(receipt.code,"PHASE0_AUTHENTICATED_INTENT_RECORDED");
 assert.equal(receipt.bootstrapIntentRecorded,true);
 assert.equal(receipt.canApplySchema,false);
 assert.equal(receipt.canEnableLogin,false);
 assert.equal(receipt.releaseAuthorized,false);
 assert.equal(receipt.policyBOtpRecorded,false);
 assert.equal(receipt.prodAuthorized,false);
 assert.equal(f.history.audits.length,1);
 assert.equal(f.history.queries.length,1);
 assert.equal(f.history.ownerCalls,2);
 assert.equal(f.history.reviewCalls,2);
});
test("invalid Owner proof never writes receipt",async()=>{
 const f=setup({ownerValid:false});
 const core=await composePhase0WithLegacyOwnerPool(f.ports);
 const issue=await core.issue({bearerToken:token,origin:PHASE0_HOST});
 assert.equal(issue.code,"PHASE0_VERIFIED_OWNER_REQUIRED");
 assert.equal(f.history.audits.length,0);
});
test("revoked GitHub review denies issuing challenge with no audit",async()=>{
 const f=setup({reviewValid:false});
 const core=await composePhase0WithLegacyOwnerPool(f.ports);
 const issue=await core.issue({bearerToken:token,origin:PHASE0_HOST});
 assert.equal(issue.code,"PHASE0_CURRENT_REVIEW_REQUIRED");
 assert.equal(f.history.audits.length,0);
});
test("no permission to start another pool or schema executor is exported",async()=>{
 const f=setup();const core=await composePhase0WithLegacyOwnerPool(f.ports);
 for(const key of ["openPool","createPool","applyMigration","grantLogin",
  "dispatchWorker","sendOtp","release","merge","claimReceipt"]){
   assert.equal(core[key],undefined);
 }
});
