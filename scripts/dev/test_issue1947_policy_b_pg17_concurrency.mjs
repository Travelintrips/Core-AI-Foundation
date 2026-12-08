/**
 * Disposable local PostgreSQL17 concurrency proof. Never accepts remote DB.
 * Run ONLY from the isolated PowerShell launcher that starts its own cluster.
 */
import assert from "node:assert/strict";
import {spawn} from "node:child_process";

const psql=process.env.CST_POLICY_B_QA_PSQL;
const port=Number(process.env.CST_POLICY_B_QA_PORT);
const ready=process.env.CST_POLICY_B_QA_DISPOSABLE==="1" &&
  typeof psql==="string" && psql.toLowerCase().endsWith("psql.exe") &&
  Number.isInteger(port) && port>=1024 && port<=65535;
if(!ready)throw Error("DISPOSABLE_PG17_GUARD_REQUIRED");

const ROW="11111111-1111-4111-8111-111111111111";
const OTHER="22222222-2222-4222-8222-222222222222";
const BAD="33333333-3333-4333-8333-333333333333";
const ERR_ROLE="cst_policy_b_qa_executor";
const RECDOM="CST_DEV_STAGE2_POLICY_B_CONSENT_ONLY";
function run(statement){
 return new Promise(resolve=>{
  const p=spawn(psql,["-X","-qAt","-v","ON_ERROR_STOP=1","-c",statement],{
   env:{
    ...process.env,PGHOST:"127.0.0.1",PGPORT:String(port),
    PGUSER:"policy_b_test_owner",PGDATABASE:"postgres",
    PGCONNECT_TIMEOUT:"5"
   },windowsHide:true,
  });
  let out="",err="";
  p.stdout.on("data",x=>out+=x.toString());
  p.stderr.on("data",x=>err+=x.toString());
  p.on("error",e=>resolve({code:-1,stdout:"",stderr:String(e)}));
  p.on("close",code=>resolve({code,stdout:out.trim(),stderr:err.trim()}));
 });
}
async function ok(sql){
 const a=await run("SET ROLE "+ERR_ROLE+"; "+sql);
 assert.equal(a.code,0,a.stderr.slice(0,300));
 return a.stdout.trim().split(/\r?\n/).at(-1);
}
const s=x=>"'"+x+"'";
function consume(id,ownerId,ctx,otp,receipt){
 return "SELECT cst_policy_b_qa.consume_once("+[
  s(id),String(ownerId),s(ctx),s("c".repeat(64)),s("d".repeat(64)),
  s(otp),s(receipt),s("0".repeat(64)),s("1".repeat(64))
 ].join(",")+");";
}
let count=0;
function pass(label){count++;console.log(label+"=PASS")}
assert.equal(await ok("SELECT current_user;"),ERR_ROLE);
pass("EXECUTOR_ROLE_APPLIED");
assert.equal(await ok(consume(ROW,99,"b".repeat(64),"e".repeat(64),
 "33333333-3333-4333-8333-333333333333")),"CONTEXT_MISMATCH");
pass("WRONG_OWNER_REFUSED");
assert.equal(await ok(consume(ROW,27,"f".repeat(64),"e".repeat(64),
 "33333333-3333-4333-8333-333333333333")),"CONTEXT_MISMATCH");
pass("WRONG_CONTEXT_REFUSED");

const pair=await Promise.all([
 ok(consume(ROW,27,"b".repeat(64),"e".repeat(64),
  "33333333-3333-4333-8333-333333333333")),
 ok(consume(ROW,27,"b".repeat(64),"e".repeat(64),
  "44444444-4444-4444-8444-444444444444")),
]);
assert.deepEqual(pair.slice().sort(),["EXPIRED_OR_REPLAYED","RECORDED"]);
pass("TWO_CONCURRENT_CONSUMERS_EXACTLY_ONE_RECEIPT");
assert.equal(await ok(
 "SELECT count(*) FROM cst_policy_b_qa.receipts WHERE challenge_id="+s(ROW)
 ),"1");
pass("SINGLE_DURABLE_RECEIPT");
assert.equal(await ok(consume(ROW,27,"b".repeat(64),"e".repeat(64),
 "55555555-5555-4555-8555-555555555555")),"EXPIRED_OR_REPLAYED");
pass("ONE_TIME_REPLAY_DENIED");
assert.equal(await ok("SELECT count(*) FROM cst_policy_b_qa.challenges WHERE challenge_id="+s(ROW)+
 " AND status='CONSUMED' AND attempts=1"),"1");
pass("ATOMIC_UPDATE_VERIFIED");

const createWrong="INSERT INTO cst_policy_b_qa.challenges "+
"(challenge_id,owner_id,purpose,decision,proposal_sha256,context_sha256,"+
"session_sha256,email_hmac,otp_hmac,nonce_sha256,status,expires_at,otp_sent_at) VALUES ("+
[s(OTHER),"27",s("ISSUE1947_STAGE2_P1_POLICY_AMENDMENT_REVIEW_ONLY"),
 s("ACCEPT_REDUCED_REVIEWER_PROVENANCE"),s("a".repeat(64)),s("b".repeat(64)),
 s("c".repeat(64)),s("d".repeat(64)),s("e".repeat(64)),
 s("0".repeat(64)),s("SENT"),"clock_timestamp()+interval '4 minutes'","clock_timestamp()"].join(",")+");";
await ok(createWrong);
assert.equal(await ok(consume(OTHER,27,"b".repeat(64),"f".repeat(64),
 "66666666-6666-4666-8666-666666666666")),"OTP_INVALID");
pass("BAD_OTP_CONSUMES_ATTEMPT");
assert.equal(await ok("SELECT attempts FROM cst_policy_b_qa.challenges WHERE challenge_id="+s(OTHER)),"1");
pass("FAILED_ATTEMPT_PERSISTS");
for(let i=0;i<4;i++){
 const bad=await ok(consume(OTHER,27,"b".repeat(64),"f".repeat(64),
  "77777777-7777-4777-8777-777777777777"));
 assert.equal(bad,"OTP_INVALID");
}
assert.equal(await ok("SELECT attempts FROM cst_policy_b_qa.challenges WHERE challenge_id="+s(OTHER)),"5");
assert.equal(await ok(consume(OTHER,27,"b".repeat(64),"e".repeat(64),
 "88888888-8888-4888-8888-888888888888")),"EXPIRED_OR_REPLAYED");
pass("BRUTE_FORCE_ATTEMPT_LIMIT");
assert.equal(await ok("SELECT count(*) FROM cst_policy_b_qa.receipts WHERE challenge_id="+s(OTHER)),"0");
pass("NO_RECEIPT_AFTER_FAILED_ATTEMPTS");

await ok("INSERT INTO cst_policy_b_qa.challenges "+
 "(challenge_id,owner_id,purpose,decision,proposal_sha256,context_sha256,"+
 "session_sha256,email_hmac,otp_hmac,nonce_sha256,status,expires_at,otp_sent_at) VALUES ("+
 [s(BAD),"27",s("ISSUE1947_STAGE2_P1_POLICY_AMENDMENT_REVIEW_ONLY"),
  s("ACCEPT_REDUCED_REVIEWER_PROVENANCE"),s("a".repeat(64)),s("b".repeat(64)),
  s("c".repeat(64)),s("d".repeat(64)),s("e".repeat(64)),
  s("1".repeat(64)),s("SENT"),"clock_timestamp()-interval '1 second'","clock_timestamp()"].join(",")+");");
assert.equal(await ok(consume(BAD,27,"b".repeat(64),"e".repeat(64),
 "99999999-9999-4999-8999-999999999999")),"EXPIRED_OR_REPLAYED");
pass("DATABASE_CLOCK_EXPIRY_DENIED");
const deleteAttempt=await run("SET ROLE "+ERR_ROLE+
 "; DELETE FROM cst_policy_b_qa.receipts;");
assert.notEqual(deleteAttempt.code,0);
pass("EXECUTOR_DELETE_RECEIPTS_REJECTED");
const updateAttempt=await run("SET ROLE "+ERR_ROLE+
 "; UPDATE cst_policy_b_qa.receipts SET owner_id=999;");
assert.notEqual(updateAttempt.code,0);
pass("EXECUTOR_EDIT_RECEIPTS_REJECTED");
const sourceEdit=await run("SET ROLE "+ERR_ROLE+
 "; UPDATE cst_policy_b_qa.challenges SET owner_id=999;");
assert.notEqual(sourceEdit.code,0);
pass("EXECUTOR_UPDATE_IMMUTABLE_SOURCE_REJECTED");
const perms=await ok("SELECT (SELECT count(*) FROM pg_policies "+
 "WHERE schemaname='cst_policy_b_qa')||','||"+
 "(SELECT rolbypassrls FROM pg_roles WHERE rolname="+s(ERR_ROLE)+");");
assert.equal(perms,"5,false");
pass("RLS_POLICIES_AND_NO_BYPASS");
assert.equal(await ok("SELECT count(*) FROM cst_policy_b_qa.receipts "+
"WHERE purpose="+s(RECDOM)),"1");
pass("RECEIPT_PURPOSE_BOUND");
console.log("DISPOSABLE_PG17_REAL_SQL="+count+"/"+count+"_PASS");
