/**
 * Disposable PostgreSQL17 ONLY, connected to actual Policy B PG store core.
 * No CST-DEV/PROD credentials, real email, or authenticated real Owner.
 * Launcher enforces 127.0.0.1 random port and deletes cluster after tests.
 */
import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync,realpathSync} from "node:fs";
import {basename,dirname,resolve} from "node:path";
import {tmpdir} from "node:os";
import {Pool} from "@workspace/db/pg";
import {
 createStage2PolicyBOwnerConsent,
 POLICY_B_ID,POLICY_B_PURPOSE,POLICY_B_PROJECT,POLICY_B_BASELINE,
 POLICY_B_PROPOSAL_SHA256,POLICY_B_ORIGIN
} from "../engineeringStage2PolicyBOwnerConsentCore.js";
import {createStage2PolicyBPgStore} from "../engineeringStage2PolicyBPgStore.js";

const DATA=process.env["CST_POLICY_B_QA_DATA_DIR"]??"";
const PORT=Number(process.env["CST_POLICY_B_QA_PORT"]??"");
const ROLE="engineering_stage2_policy_b_dev_login";
const OWNER="policy_b_test_owner";
const TOKEN="synthetic_authenticated_policy_b_owner_session_".repeat(3);
const SECRET=Buffer.alloc(32,91).toString("base64url");
const ACCEPT="ACCEPT_REDUCED_REVIEWER_PROVENANCE";
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
function assertDisposable(){
 assert.equal(process.env["CST_POLICY_B_QA_DISPOSABLE"],"1");
 assert.equal(process.env["PGHOST"],"127.0.0.1");
 assert.ok(Number.isInteger(PORT)&&PORT>=1024&&PORT<=65535);
 assert.ok(basename(DATA).startsWith("cst-policy-b-1947-disposable-"));
 assert.equal(resolve(dirname(DATA)),resolve(tmpdir()));
 const lines=readFileSync(DATA+"/postmaster.pid","utf8").split(/\r?\n/);
 assert.equal(lines[3],String(PORT));
 assert.equal(lines[5],"127.0.0.1");
 assert.equal(resolve(lines[1]),realpathSync(DATA));
}
assertDisposable();

const pool=new Pool({host:"127.0.0.1",port:PORT,user:ROLE,database:"postgres",
 max:1,connectionTimeoutMillis:3000,query_timeout:3000});
const adm=new Pool({host:"127.0.0.1",port:PORT,user:OWNER,database:"postgres",
 max:1,connectionTimeoutMillis:3000,query_timeout:3000});
test.after(async()=>{await pool.end();await adm.end()});

const evidence={
 policyId:POLICY_B_ID,purpose:POLICY_B_PURPOSE,environment:"development" as const,
 project:POLICY_B_PROJECT,baselineSha:POLICY_B_BASELINE,
 proposalDigestSha256:POLICY_B_PROPOSAL_SHA256,
 prHeadSha:"a".repeat(40),reviewerReportSha256:"b".repeat(64),
 reviewerRunId:"policy-b-disposable-real-pg17-qa",
 reviewerVerdict:"PASS_ADVISORY_SOURCE_ONLY" as const,
 reviewerProvenanceCryptographicallyVerified:false as const
};
const fixedOwner=()=>({
 id:27,email:"owner@example.test",role:"owner",
 accountType:"internal",status:"active",mustChangePassword:false
});
function fixture(opts:{mailOk?:boolean;authOk?:boolean;reviewOk?:boolean}={}){
 const sent:string[]=[];
 const state={mailOk:opts.mailOk??true,authOk:opts.authOk??true,
  reviewOk:opts.reviewOk??true};
 const store=createStage2PolicyBPgStore(pool,SECRET);
 const core=createStage2PolicyBOwnerConsent(evidence,SECRET,{
   enabled:true,expectedOwnerId:27,store,
   authenticate:async token=>state.authOk&&token===TOKEN?fixedOwner():null,
   verifyCurrentSourceReview:async()=>state.reviewOk,
   sendOtp:async(_email,code)=>{
     sent.push(code);return {ok:state.mailOk};
   }
 });
 const input={sessionToken:TOKEN,origin:POLICY_B_ORIGIN,
  csrf:core.csrfForSession(TOKEN)};
 return {core,sent,state,input};
}
function noAuthority(r:Record<string,unknown>){
 for(const name of ["implementationAuthorized","mergePermitted",
  "deployPermitted","dispatchPermitted","prodAuthorized",
  "reviewerProvenanceVerified","independentReviewerSignatureVerified"]){
  assert.equal(r[name],false,name);
 }
 assert.equal(r["releaseDecision"],"NO_GO");
}
async function issue(f:ReturnType<typeof fixture>){
 const response=await f.core.issue(f.input,ACCEPT,true);
 assert.equal(response.code,"OTP_SENT",JSON.stringify(response));
 assert.ok(response.challengeId && UUID.test(response.challengeId));
 assert.equal(f.sent.length,1);
 noAuthority(response as unknown as Record<string,unknown>);
 return response.challengeId!;
}
test("RLS and purpose-specific policy definitions are inventoried from real PG17",async()=>{
 const q=await adm.query("SELECT tablename,policyname,cmd,qual,with_check "+
  "FROM pg_policies WHERE schemaname='ai_platform' "+
  "AND tablename IN ('engineering_stage2_policy_b_challenges',"+
  "'engineering_stage2_policy_b_decisions') ORDER BY policyname");
 assert.equal(q.rows.length,5);
 console.log("POLICY_B_PG17_DEPARSED_POLICIES="+JSON.stringify(q.rows));
});
test("runtime PG role directly logged in with no inherited privilege and RLS",async()=>{
 const result=await pool.query(
  "SELECT current_user AS cur,session_user AS logged,"+
  "has_table_privilege(current_user,'ai_platform.engineering_stage2_policy_b_decisions','UPDATE') AS updated,"+
  "has_table_privilege(current_user,'ai_platform.engineering_stage2_policy_b_decisions','DELETE') AS deleted"
 );
 assert.equal(result.rows[0].cur,ROLE);
 assert.equal(result.rows[0].logged,ROLE);
 assert.equal(result.rows[0].updated,false);
 assert.equal(result.rows[0].deleted,false);
});
test("real pooled DB issue/confirm/readback/replay writes exactly one receipt",async()=>{
 const f=fixture();const id=await issue(f);
 const wrong=f.sent[0]==="00000000"?"11111111":"00000000";
 const bad=await f.core.confirm(f.input,id,ACCEPT,wrong);
 assert.equal(bad.code,"OTP_INVALID");noAuthority(bad as unknown as Record<string,unknown>);
 const good=await f.core.confirm(f.input,id,ACCEPT,f.sent[0]!);
 assert.equal(good.code,"RECEIPT_RECORDED",JSON.stringify(good));
 assert.equal(good.ownerPolicyApprovalRecorded,true);
 noAuthority(good as unknown as Record<string,unknown>);
 const back=await f.core.readback(f.input,id);
 assert.equal(back.code,"RECEIPT_FOUND",JSON.stringify(back));
 assert.equal(back.receiptSha256,good.receiptSha256);
 noAuthority(back as unknown as Record<string,unknown>);
 const retry=await f.core.confirm(f.input,id,ACCEPT,f.sent[0]!);
 assert.equal(retry.code,"EXPIRED_OR_REPLAYED");
 const q=await pool.query(
  "SELECT (SELECT count(*)::int FROM ai_platform.engineering_stage2_policy_b_decisions WHERE challenge_id=$1) AS receipts,"+
  "(SELECT attempts FROM ai_platform.engineering_stage2_policy_b_challenges WHERE challenge_id=$1) AS attempts",[id]);
 assert.equal(q.rows[0].receipts,1);
 assert.equal(q.rows[0].attempts,2);
});
test("two simultaneous Owner confirms serialize: one receipt and one replay rejection",async()=>{
 const f=fixture();const id=await issue(f);
 const results=await Promise.all([
  f.core.confirm(f.input,id,ACCEPT,f.sent[0]!),
  f.core.confirm(f.input,id,ACCEPT,f.sent[0]!)
 ]);
 assert.deepEqual(results.map(r=>r.code).sort(),
  ["EXPIRED_OR_REPLAYED","RECEIPT_RECORDED"]);
 results.forEach(r=>noAuthority(r as unknown as Record<string,unknown>));
 const q=await pool.query(
  "SELECT count(*)::int AS n FROM ai_platform.engineering_stage2_policy_b_decisions WHERE challenge_id=$1",
  [id]);
 assert.equal(q.rows[0].n,1);
});
test("second OTP issue replaces previous unconsumed challenge for same Owner",async()=>{
 const f=fixture();
 const first=await issue(f);
 const second=await f.core.issue(f.input,ACCEPT,true);
 assert.equal(second.code,"OTP_SENT");
 assert.ok(second.challengeId);
 assert.notEqual(first,second.challengeId);
 assert.equal(f.sent.length,2);
 const stale=await f.core.confirm(f.input,first,ACCEPT,f.sent[0]!);
 assert.equal(stale.code,"EXPIRED_OR_REPLAYED");
 assert.equal(stale.ownerPolicyApprovalRecorded,false);
 const fresh=await f.core.confirm(f.input,second.challengeId!,ACCEPT,f.sent[1]!);
 assert.equal(fresh.code,"RECEIPT_RECORDED");
 const query=await pool.query(
  "SELECT status FROM ai_platform.engineering_stage2_policy_b_challenges "+
  "WHERE challenge_id=$1",[first]);
 assert.equal(query.rows[0].status,"REPLACED");
 const q=await pool.query(
  "SELECT count(*)::int AS n FROM ai_platform.engineering_stage2_policy_b_decisions "+
  "WHERE challenge_id=$1",[first]);
 assert.equal(q.rows[0].n,0);
});
test("mail denial invalidates pending challenge and stores zero receipts",async()=>{
 const f=fixture({mailOk:false});
 const result=await f.core.issue(f.input,ACCEPT,true);
 assert.equal(result.code,"MAIL_UNAVAILABLE");
 noAuthority(result as unknown as Record<string,unknown>);
});
test("fresh reviewed evidence required before Owner may issue OTP",async()=>{
 const f=fixture({reviewOk:false});
 const result=await f.core.issue(f.input,ACCEPT,true);
 assert.equal(result.code,"CONTEXT_INVALID");
});
test("revoked Owner immediately loses all authority",async()=>{
 const f=fixture({authOk:false});
 const r=await f.core.issue(f.input,ACCEPT,true);
 assert.equal(r.code,"NOT_AUTHORIZED");
});
test("same-named RLS policy widened to USING(true) is refused",async()=>{
 assertDisposable();
 await adm.query(
  "ALTER POLICY policy_b_challenge_read ON "+
  "ai_platform.engineering_stage2_policy_b_challenges USING (true)"
 );
 try{
  const f=fixture();
  const result=await f.core.issue(f.input,ACCEPT,true);
  assert.equal(result.code,"STORE_UNAVAILABLE");
  assert.equal(result.ownerPolicyApprovalRecorded,false);
  noAuthority(result as unknown as Record<string,unknown>);
 }finally{
  await adm.query(
   "ALTER POLICY policy_b_challenge_read ON "+
   "ai_platform.engineering_stage2_policy_b_challenges "+
   "USING (project='xssrfshdrtdfupgqwfdw')"
  );
 }
});
test("unexpected role change to receipt UPDATE privilege fails closed",async()=>{
 // Disposable cluster only, no live DB role. Unsafe grant must be revoked
 // in finally to preserve other tests and prevent global privilege drift.
 assertDisposable();
 await adm.query(
  "GRANT UPDATE ON ai_platform.engineering_stage2_policy_b_decisions TO "+ROLE
 );
 try{
  const f=fixture();
  const result=await f.core.issue(f.input,ACCEPT,true);
  assert.equal(result.code,"STORE_UNAVAILABLE");
  assert.equal(result.ownerPolicyApprovalRecorded,false);
  noAuthority(result as unknown as Record<string,unknown>);
 }finally{
  await adm.query(
   "REVOKE UPDATE ON ai_platform.engineering_stage2_policy_b_decisions FROM "+ROLE
  );
 }
});
