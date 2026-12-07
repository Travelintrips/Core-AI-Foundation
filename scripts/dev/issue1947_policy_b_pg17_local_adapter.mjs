/**
 * Issue #1947 Policy B — LOCAL TEST ADAPTER ONLY.
 * Spawns psql against the disposable 127.0.0.1 PostgreSQL 17 cluster.
 * Never import into app.ts, APIs, workers, releases or production.
 *
 * Does not validate a real Owner session or GitHub review: those are
 * synthetic, injected by the isolated HTTP/Node test. This is NOT a
 * production-ready Pool adapter or Supabase migration.
 */
import {spawn} from "node:child_process";
import {createHash,createHmac,randomUUID} from "node:crypto";
import {basename,dirname,join,resolve,sep} from "node:path";
import {lstatSync,readFileSync,realpathSync} from "node:fs";
import {tmpdir} from "node:os";

const QA_ROLE="cst_policy_b_qa_executor";
const QA_PURPOSE="ISSUE1947_STAGE2_P1_POLICY_AMENDMENT_REVIEW_ONLY";
const RECEIPT_PURPOSE="CST_DEV_STAGE2_POLICY_B_CONSENT_ONLY";
const PROJECT="xssrfshdrtdfupgqwfdw";
const HEX64=/^[a-f0-9]{64}$/;
const SHA40=/^[a-f0-9]{40}$/;
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DECISIONS=new Set(["ACCEPT_REDUCED_REVIEWER_PROVENANCE","REVISE","REJECTED"]);
const safe=(value,regex)=>typeof value==="string"&&regex.test(value);
const literal=(s)=>"'"+s+"'";
const deny=()=>{throw Error("ISOLATED_PG17_ADAPTER_INVALID_INPUT")};
const assertRow=(r)=>{
 if(!r || !safe(r.challengeId,UUID) || !Number.isInteger(r.ownerId) ||
   r.ownerId<1 || r.ownerId>2147483647 || r.purpose!==QA_PURPOSE ||
   r.project!==PROJECT || !DECISIONS.has(r.decision) ||
   !safe(r.proposalSha256,HEX64) || !safe(r.prHeadSha,SHA40) ||
   !safe(r.contextSha256,HEX64) || !safe(r.sessionSha256,HEX64) ||
   !safe(r.emailHmac,HEX64) || !safe(r.otpHmac,HEX64) ||
   !safe(r.nonceSha256,HEX64))deny();
};
const assertConsume=(r)=>{
 if(!r || !safe(r.challengeId,UUID) || !Number.isInteger(r.ownerId) ||
   r.ownerId<1 || r.ownerId>2147483647 || !DECISIONS.has(r.decision) ||
   !safe(r.contextSha256,HEX64)|| !safe(r.sessionSha256,HEX64) ||
   !safe(r.emailHmac,HEX64) || !safe(r.otpHmac,HEX64))deny();
};
const hash=(s)=>createHash("sha256").update(s,"utf8").digest("hex");

export function createIsolatedPolicyBPg17Adapter({psqlExe,port,keyBase64url,qaDataDir}){
 if(process.env.CST_POLICY_B_QA_DISPOSABLE!=="1"||
    typeof psqlExe!=="string" || !/^[A-Za-z]:\\.*\\psql\.exe$/i.test(psqlExe) ||
    !Number.isInteger(port)||port<1024||port>65535||
    typeof qaDataDir!=="string"||
    !/^[A-Za-z]:\\.*\\cst-policy-b-1947-disposable-[a-f0-9]{32}$/i.test(qaDataDir)||
    process.env.PGHOST!=="127.0.0.1"||
    process.env.PGPORT!==String(port) ||
    process.env.PGUSER!=="policy_b_test_owner"||
    process.env.PGDATABASE!=="postgres") {
   throw Error("LOCAL_DISPOSABLE_DATABASE_GUARD_REQUIRED");
 }
 // Validate the actual running disposable cluster, not just user-supplied
 // port/environment. Never contact an existing local PostgreSQL service.
 const verifyCluster=()=>{
   try{
     const stat=lstatSync(qaDataDir);
     if(!stat.isDirectory()||stat.isSymbolicLink())
       throw Error("NOT_ISOLATED_DIRECTORY");
     const actual=realpathSync(qaDataDir),temp=realpathSync(tmpdir());
     const norm=(s)=>resolve(s).toLowerCase();
     if(!norm(actual).startsWith(norm(temp)+sep)||
        !/^cst-policy-b-1947-disposable-[a-f0-9]{32}$/i.test(basename(actual)))
       throw Error("NOT_QA_TEMP_ROOT");
     const pid=readFileSync(join(actual,"postmaster.pid"),"utf8").split(/\r?\n/);
     if(pid.length<6 || !/^[1-9][0-9]{0,9}$/.test(pid[0]) ||
       norm(pid[1])!==norm(actual) || pid[3]!==String(port) ||
       pid[5]!=="127.0.0.1") throw Error("NOT_QA_CLUSTER");
     return true;
   }catch{
     throw Error("LOCAL_DISPOSABLE_POSTMASTER_IDENTITY_REQUIRED");
   }
 };
 verifyCluster();
 const key=Buffer.from(keyBase64url??"","base64url");
 if(key.length!==32 || key.toString("base64url")!==keyBase64url)
   throw Error("LOCAL_RECEIPT_KEY_FORMAT_INVALID");
 const hmac=(s)=>createHmac("sha256",key).update(s,"utf8").digest("hex");
 const exec=async(sql)=>{
   verifyCluster();
   if(typeof sql!=="string"||sql.length>16000)deny();
   const query="SET ROLE "+QA_ROLE+";\nSET TIME ZONE 'UTC';\n"+sql+"\n";
   return await new Promise((fulfill,reject)=>{
     const child=spawn(psqlExe,["-X","-qAt","-v","ON_ERROR_STOP=1","-f","-"],{
       env:{...process.env,PGHOST:"127.0.0.1",PGPORT:String(port),
         PGUSER:"policy_b_test_owner",PGDATABASE:"postgres",
         PGOPTIONS:"-c statement_timeout=10000 -c lock_timeout=5000"},
       windowsHide:true,stdio:["pipe","pipe","pipe"]
     });
     let out="",err="",finished=false;
     const complete=(error,answer)=>{
       if(finished)return;finished=true;
       clearTimeout(timer);
       if(error)reject(error);else fulfill(answer);
     };
     const timer=setTimeout(()=>{
       child.kill();
       complete(Error("DISPOSABLE_PG17_QUERY_TIMEOUT"));
     },13000);
     child.stdout.on("data",chunk=>{
       out+=chunk.toString("utf8");
       if(out.length>16000){child.kill();complete(Error("DISPOSABLE_PG17_RESPONSE_TOO_LARGE"))}
     });
     child.stderr.on("data",chunk=>{
       err+=chunk.toString("utf8");
       if(err.length>16000){child.kill();complete(Error("DISPOSABLE_PG17_STDERR_TOO_LARGE"))}
     });
     child.on("error",()=>complete(Error("DISPOSABLE_PG17_SPAWN_ERROR")));
     child.on("close",code=>{
       if(code!==0)return complete(Error("DISPOSABLE_PG17_QUERY_REFUSED"));
       const lines=out.trim().split(/\r?\n/).map(s=>s.trim()).filter(Boolean);
       complete(null,lines.at(-1)??"");
     });
     child.stdin.on("error",()=>{});
     child.stdin.end(query);
   });
 };
 const store={
  async issue(row){
   assertRow(row);
   const sql="INSERT INTO cst_policy_b_qa.challenges "+
    "(challenge_id,owner_id,project,purpose,decision,proposal_sha256,"+
    "context_sha256,session_sha256,email_hmac,otp_hmac,nonce_sha256,"+
    "status,created_at,expires_at) VALUES ("+
    [literal(row.challengeId),String(row.ownerId),literal(row.project),
     literal(row.purpose),literal(row.decision),literal(row.proposalSha256),
     literal(row.contextSha256),literal(row.sessionSha256),literal(row.emailHmac),
     literal(row.otpHmac),literal(row.nonceSha256),literal("PENDING"),
     "clock_timestamp()","clock_timestamp()+interval '4 minutes'"].join(",")+
    ") RETURNING round(extract(epoch from expires_at)*1000)::bigint;";
   const out=await exec(sql);
   const millis=Number(out);
   if(!Number.isFinite(millis)||millis<=Date.now()||millis>Date.now()+300000)
     throw Error("DISPOSABLE_CHALLENGE_EXPIRY_INVALID");
   return {expiresAt:new Date(millis).toISOString()};
  },
  async markSent(id){
   if(!safe(id,UUID))deny();
   return (await exec("UPDATE cst_policy_b_qa.challenges "+
      "SET status='SENT',otp_sent_at=clock_timestamp() WHERE challenge_id="+literal(id)+
      " AND status='PENDING' AND expires_at>clock_timestamp() RETURNING 1;"))==="1";
  },
  async invalidate(id){
   if(!safe(id,UUID))deny();
   await exec("UPDATE cst_policy_b_qa.challenges SET status='INVALIDATED'"+
    " WHERE challenge_id="+literal(id)+" AND status IN ('PENDING','SENT');");
  },
  async consumeOnce(row){
   assertConsume(row);
   const receiptId=randomUUID();
   const storedPayload=hash(JSON.stringify([
     RECEIPT_PURPOSE,row.challengeId,row.ownerId,row.decision,
     row.contextSha256,row.sessionSha256,row.emailHmac,receiptId]));
   const signed=JSON.stringify([RECEIPT_PURPOSE,row.challengeId,row.ownerId,
     row.decision,row.contextSha256,row.sessionSha256,row.emailHmac,
     receiptId,storedPayload]);
   const mac=hmac(signed);
   const sql="SELECT cst_policy_b_qa.consume_once("+[
     literal(row.challengeId),String(row.ownerId),literal(row.contextSha256),
     literal(row.sessionSha256),literal(row.emailHmac),literal(row.otpHmac),
     literal(receiptId),literal(storedPayload),literal(mac)
   ].join(",")+");";
   const code=await exec(sql);
   if(code==="RECORDED")return {code,receiptId,receiptSha256:storedPayload,
      receiptMacSha256:mac,decision:row.decision,purpose:RECEIPT_PURPOSE};
   if(["OTP_INVALID","EXPIRED_OR_REPLAYED","CONTEXT_MISMATCH"].includes(code))
     return {code};
   return {code:"STORE_UNAVAILABLE"};
  },
  async receiptReadback(row){
   if(!row||!safe(row.challengeId,UUID)||!Number.isInteger(row.ownerId)||
      row.ownerId<=0||row.ownerId>2147483647||
      row.purpose!==QA_PURPOSE||row.project!==PROJECT||
      !safe(row.proposalSha256,HEX64) || !safe(row.prHeadSha,SHA40) ||
      !safe(row.contextSha256,HEX64)||!safe(row.sessionSha256,HEX64)||
      !safe(row.emailHmac,HEX64))deny();
   // The original PR head SHA is bound via contextSha256 (from the core's
   // canonical policy evidence). This isolated schema stores that context.
   const sql="SELECT r.receipt_id::text,r.payload_sha256,r.receipt_mac_sha256,"+
    "r.decision,r.purpose FROM cst_policy_b_qa.receipts r JOIN "+
    "cst_policy_b_qa.challenges c ON c.challenge_id=r.challenge_id WHERE "+
    "r.challenge_id="+literal(row.challengeId)+" AND r.owner_id="+row.ownerId+
    " AND c.owner_id="+row.ownerId+" AND c.purpose="+literal(row.purpose)+
    " AND c.project="+literal(row.project)+
    " AND c.proposal_sha256="+literal(row.proposalSha256)+
    " AND c.context_sha256="+literal(row.contextSha256)+
    " AND c.session_sha256="+literal(row.sessionSha256)+
    " AND c.email_hmac="+literal(row.emailHmac)+
    " AND c.status='CONSUMED';";
   // PostgreSQL text output separator is specified and all returned fields
   // have fixed formats; no secrets, emails or token text are returned.
   const parts=(await exec(sql)).split("|");
   if(parts.length!==5)return {code:"EXPIRED_OR_REPLAYED"};
   const [receiptId,digest,receiptMacSha256,decision,purpose]=parts;
   if(!safe(receiptId,UUID)||!safe(digest,HEX64)||!safe(receiptMacSha256,HEX64)||
      !DECISIONS.has(decision)||purpose!==RECEIPT_PURPOSE)
     return {code:"STORE_UNAVAILABLE"};
   return {code:"RECORDED",receiptId,receiptSha256:digest,
     receiptMacSha256,decision,purpose};
  }
 };
 // No arbitrary SQL API. The only exposed readback methods are typed,
 // bounded QA introspection queries. Test callers cannot inject functions,
 // PSQL meta commands, or try to write through a SELECT expression.
 const inspect=Object.freeze({
   challengeStatus:async(id)=>{
     if(!safe(id,UUID))deny();
     return exec("SELECT status FROM cst_policy_b_qa.challenges WHERE challenge_id="+literal(id)+";");
   },
   challengeAttempts:async(id)=>{
     if(!safe(id,UUID))deny();
     return Number(await exec("SELECT attempts FROM cst_policy_b_qa.challenges WHERE challenge_id="+literal(id)+";"));
   },
   receiptCount:async(id)=>{
     if(!safe(id,UUID))deny();
     return Number(await exec("SELECT count(*) FROM cst_policy_b_qa.receipts WHERE challenge_id="+literal(id)+";"));
   },
   totalReceiptCount:async()=>
     Number(await exec("SELECT count(*) FROM cst_policy_b_qa.receipts;")),
   executorCanDeleteReceipts:async()=>
     (await exec("SELECT has_table_privilege(current_user,'cst_policy_b_qa.receipts','DELETE');"))==="t",
 });
 return Object.freeze({store,inspect});
}
