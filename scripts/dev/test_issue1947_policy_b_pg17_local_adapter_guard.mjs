import test from "node:test";
import assert from "node:assert/strict";
import {mkdtempSync,mkdirSync,writeFileSync,rmSync} from "node:fs";
import {join,resolve} from "node:path";
import {tmpdir} from "node:os";
import {randomUUID} from "node:crypto";
import {createIsolatedPolicyBPg17Adapter} from "./issue1947_policy_b_pg17_local_adapter.mjs";

const port=58492;
const dir=join(tmpdir(),"cst-policy-b-1947-disposable-"+randomUUID().replaceAll("-",""));
const psql="C:\\Program Files\\PostgreSQL\\17\\bin\\psql.exe";
const key=Buffer.alloc(32,11).toString("base64url");
const names=["CST_POLICY_B_QA_DISPOSABLE","PGHOST","PGPORT","PGUSER","PGDATABASE"];
const saved=Object.fromEntries(names.map(n=>[n,process.env[n]]));
const args=()=>({psqlExe:psql,port,keyBase64url:key,qaDataDir:dir});
const writePid=(changes={})=>{
 const pid=["1234",dir.replace(/\\/g,"/"),"1796500000",String(port),"","127.0.0.1"];
 for(const [n,value] of Object.entries(changes))pid[Number(n)]=value;
 writeFileSync(join(dir,"postmaster.pid"),pid.join("\n")+"\n");
};
test.before(()=>{
 mkdirSync(dir,{recursive:false});
 process.env.CST_POLICY_B_QA_DISPOSABLE="1";
 process.env.PGHOST="127.0.0.1";
 process.env.PGPORT=String(port);
 process.env.PGUSER="policy_b_test_owner";
 process.env.PGDATABASE="postgres";
 writePid();
});
test.after(()=>{
 for(const [k,v] of Object.entries(saved)){
  if(v===undefined)delete process.env[k];else process.env[k]=v;
 }
 rmSync(dir,{recursive:true,force:true});
});
test("verified temporary cluster shape creates adapter with typed inspection only",()=>{
 const a=createIsolatedPolicyBPg17Adapter(args());
 assert.deepEqual(Object.keys(a).sort(),["inspect","store"]);
 assert.deepEqual(Object.keys(a.inspect).sort(),[
  "challengeStatus","challengeAttempts","receiptCount",
  "totalReceiptCount","executorCanDeleteReceipts"].sort());
});
test("wrong actual postmaster port fails before psql starts",()=>{
 writePid({3:String(port+1)});
 assert.throws(()=>createIsolatedPolicyBPg17Adapter(args()),/POSTMASTER_IDENTITY_REQUIRED/);
 writePid();
});
test("wildcard listener fails before psql",()=>{
 writePid({5:"0.0.0.0"});
 assert.throws(()=>createIsolatedPolicyBPg17Adapter(args()),/POSTMASTER_IDENTITY_REQUIRED/);
 writePid();
});
test("postmaster points to another data directory fails",()=>{
 writePid({1:"C:/Windows/System32"});
 assert.throws(()=>createIsolatedPolicyBPg17Adapter(args()),/POSTMASTER_IDENTITY_REQUIRED/);
 writePid();
});
test("missing postmaster file fails",()=>{
 const bad=join(tmpdir(),"cst-policy-b-1947-disposable-"+randomUUID().replaceAll("-",""));
 mkdirSync(bad);
 try{assert.throws(()=>createIsolatedPolicyBPg17Adapter({...args(),qaDataDir:bad}),/POSTMASTER_IDENTITY_REQUIRED/)}
 finally{rmSync(bad,{recursive:true,force:true})}
});
test("not inside temporary root is refused",()=>{
 assert.throws(()=>createIsolatedPolicyBPg17Adapter({...args(),qaDataDir:"C:\\Windows\\cst-policy-b-1947-disposable-"+randomUUID().replaceAll("-","")}),
 /POSTMASTER_IDENTITY_REQUIRED/);
});
test("wrong environment PGHOST cannot select external DB",()=>{
 process.env.PGHOST="db.cst-dev.example";
 try{assert.throws(()=>createIsolatedPolicyBPg17Adapter(args()),/LOCAL_DISPOSABLE_DATABASE_GUARD_REQUIRED/)}
 finally{process.env.PGHOST="127.0.0.1"}
});
test("wrong PGUSER denied",()=>{
 process.env.PGUSER="postgres";
 try{assert.throws(()=>createIsolatedPolicyBPg17Adapter(args()),/LOCAL_DISPOSABLE_DATABASE_GUARD_REQUIRED/)}
 finally{process.env.PGUSER="policy_b_test_owner"}
});
test("missing disposable flag denied",()=>{
 delete process.env.CST_POLICY_B_QA_DISPOSABLE;
 try{assert.throws(()=>createIsolatedPolicyBPg17Adapter(args()),/LOCAL_DISPOSABLE_DATABASE_GUARD_REQUIRED/)}
 finally{process.env.CST_POLICY_B_QA_DISPOSABLE="1"}
});
test("invalid or missing local receipt key denied",()=>{
 assert.throws(()=>createIsolatedPolicyBPg17Adapter({...args(),keyBase64url:"synthetic"}),/KEY_FORMAT_INVALID/);
});
test("inspect refuses arbitrary SQL as there is no SQL execution method",async()=>{
 const a=createIsolatedPolicyBPg17Adapter(args());
 assert.equal(a.readOnlyQuery,undefined);
 assert.equal(a.qaQuery,undefined);
 await assert.rejects(a.inspect.receiptCount("1');DROP TABLE x;--"),/INVALID_INPUT/);
});
test("store insert with non-UUID challenge fails before DB query",async()=>{
 const a=createIsolatedPolicyBPg17Adapter(args());
 await assert.rejects(a.store.issue({
  challengeId:"not-a-uuid",ownerId:27,purpose:"ISSUE1947_STAGE2_P1_POLICY_AMENDMENT_REVIEW_ONLY",
  project:"xssrfshdrtdfupgqwfdw",decision:"ACCEPT_REDUCED_REVIEWER_PROVENANCE",
  proposalSha256:"a".repeat(64),prHeadSha:"b".repeat(40),
  contextSha256:"c".repeat(64),sessionSha256:"d".repeat(64),
  emailHmac:"e".repeat(64),otpHmac:"f".repeat(64),nonceSha256:"0".repeat(64)
 }),/INVALID_INPUT/);
});
