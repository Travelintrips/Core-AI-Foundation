/**
 * CST-DEV Policy B: separate, least-privilege PostgreSQL store candidate.
 * NOT connected to running DEV, app.ts, workers, or PROD. A purpose-specific
 * migration and authenticated Owner policy decision are separate gates.
 */
import {createHash,createHmac,randomUUID,timingSafeEqual} from "node:crypto";
import type {PostgresPoolClient} from "@workspace/db";
import {
 POLICY_B_PROJECT,POLICY_B_PURPOSE,POLICY_B_PROPOSAL_SHA256,
 type PolicyBOwnerStore,type PolicyBIssueRow,type PolicyBConsumeInput,
 type PolicyBReadbackInput,type PolicyBStoreReceipt,type PolicyBDecision,
} from "./engineeringStage2PolicyBOwnerConsentCore.js";

const ROLE="engineering_stage2_policy_b_dev_login";
const CHALLENGES="ai_platform.engineering_stage2_policy_b_challenges";
const RECEIPTS="ai_platform.engineering_stage2_policy_b_decisions";
const RECEIPT_SCOPE="CST_DEV_STAGE2_POLICY_B_CONSENT_ONLY";
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEX64=/^[a-f0-9]{64}$/;
const SHA40=/^[a-f0-9]{40}$/;
const DECISIONS=new Set(["ACCEPT_REDUCED_REVIEWER_PROVENANCE","REVISE","REJECTED"]);
const valid=(value:unknown,re:RegExp):value is string=>
 typeof value==="string" && re.test(value);
const decision=(value:unknown):value is PolicyBDecision=>
 typeof value==="string" && DECISIONS.has(value);
const sha=(s:string)=>createHash("sha256").update(s,"utf8").digest("hex");
const same=(a:unknown,b:unknown):boolean=>
 valid(a,HEX64)&&valid(b,HEX64)&&
 timingSafeEqual(Buffer.from(a,"hex"),Buffer.from(b,"hex"));
type PgClient=Pick<PostgresPoolClient,"query"|"release">;
export type PolicyBPgPool={connect():Promise<PgClient>};
type Row=Record<string,unknown>;

function checkIssue(r:PolicyBIssueRow):void {
 if(!r||!valid(r.challengeId,UUID)||!Number.isSafeInteger(r.ownerId)||
    r.ownerId<=0||r.project!==POLICY_B_PROJECT||r.purpose!==POLICY_B_PURPOSE||
    !decision(r.decision)||r.proposalSha256!==POLICY_B_PROPOSAL_SHA256||
    !valid(r.prHeadSha,SHA40)||!valid(r.contextSha256,HEX64)||
    !valid(r.sessionSha256,HEX64)||!valid(r.emailHmac,HEX64)||
    !valid(r.otpHmac,HEX64)||!valid(r.nonceSha256,HEX64))
  throw Error("POLICY_B_DB_ISSUE_INPUT_DENIED");
}
function checkConsume(r:PolicyBConsumeInput):void {
 if(!r||!valid(r.challengeId,UUID)||!Number.isSafeInteger(r.ownerId)||
    r.ownerId<=0||!decision(r.decision)||!valid(r.contextSha256,HEX64)||
    !valid(r.sessionSha256,HEX64)||!valid(r.emailHmac,HEX64)||
    !valid(r.otpHmac,HEX64))
  throw Error("POLICY_B_DB_CONSUME_INPUT_DENIED");
}
function checkReadback(r:PolicyBReadbackInput):void {
 if(!r||!valid(r.challengeId,UUID)||!Number.isSafeInteger(r.ownerId)||
    r.ownerId<=0||r.project!==POLICY_B_PROJECT||r.purpose!==POLICY_B_PURPOSE||
    r.proposalSha256!==POLICY_B_PROPOSAL_SHA256||
    !valid(r.prHeadSha,SHA40)||!valid(r.contextSha256,HEX64)||
    !valid(r.sessionSha256,HEX64)||!valid(r.emailHmac,HEX64))
  throw Error("POLICY_B_DB_READBACK_INPUT_DENIED");
}
const payload=(base:{
 challengeId:string;ownerId:number;decision:PolicyBDecision;
 contextSha256:string;sessionSha256:string;emailHmac:string;
},receiptId:string)=>sha(JSON.stringify([
 RECEIPT_SCOPE,base.challengeId,base.ownerId,base.decision,
 base.contextSha256,base.sessionSha256,base.emailHmac,receiptId
]));
const sign=(key:Buffer,base:{
 challengeId:string;ownerId:number;decision:PolicyBDecision;
 contextSha256:string;sessionSha256:string;emailHmac:string;
},receiptId:string,payloadSha256:string)=>
 createHmac("sha256",key).update(JSON.stringify([
 RECEIPT_SCOPE,base.challengeId,base.ownerId,base.decision,
 base.contextSha256,base.sessionSha256,base.emailHmac,receiptId,payloadSha256
 ]),"utf8").digest("hex");

const SQL_GUARD=[
 "SELECT current_user AS role_name,session_user AS login_role,",
 "r.rolcanlogin AS can_login,r.rolinherit AS inherits,",
 "r.rolbypassrls AS bypass_rls,r.rolsuper AS superuser,",
 "r.rolcreaterole AS create_role,r.rolcreatedb AS create_db,",
 "r.rolreplication AS replication,r.rolconnlimit AS connection_limit,",
 "(r.rolvaliduntil>clock_timestamp()) AS not_expired,",
 "(SELECT count(*)::int FROM pg_auth_members m WHERE m.member=r.oid) AS memberships,",
 "(SELECT count(*)::int FROM pg_class c WHERE c.relowner=r.oid AND",
 " c.oid IN ('"+CHALLENGES+"'::regclass,'"+RECEIPTS+"'::regclass)) AS owned_tables,",
 "(SELECT count(*)::int FROM pg_namespace n WHERE n.nspname='ai_platform'",
 " AND n.nspowner=r.oid) AS owned_schemas,",
 "has_schema_privilege(r.rolname,'ai_platform','CREATE') AS can_create_schema,",
 "has_database_privilege(r.rolname,current_database(),'CREATE') AS can_create_db,",
 "has_table_privilege(r.rolname,'"+CHALLENGES+"','SELECT') AS can_read_challenge,",
 "has_table_privilege(r.rolname,'"+CHALLENGES+"','INSERT') AS can_insert_challenge,",
 "has_table_privilege(r.rolname,'"+CHALLENGES+"','UPDATE') AS can_update_whole_challenge,",
 "has_table_privilege(r.rolname,'"+CHALLENGES+"','DELETE') AS can_delete_challenge,",
 "(has_column_privilege(r.rolname,'"+CHALLENGES+"','status','UPDATE')",
 " AND has_column_privilege(r.rolname,'"+CHALLENGES+"','attempts','UPDATE')",
 " AND has_column_privilege(r.rolname,'"+CHALLENGES+"','otp_sent_at','UPDATE')",
 " AND has_column_privilege(r.rolname,'"+CHALLENGES+"','consumed_at','UPDATE')) AS allowed_updates,",
 "(SELECT COALESCE(bool_or(has_column_privilege(r.rolname,'"+CHALLENGES+"',",
 " c.column_name,'UPDATE')),false) FROM information_schema.columns c",
 " WHERE c.table_schema='ai_platform'",
 " AND c.table_name='engineering_stage2_policy_b_challenges'",
 " AND c.column_name NOT IN ('status','attempts','otp_sent_at','consumed_at'))",
 " AS immutable_updates,",
 "has_table_privilege(r.rolname,'"+RECEIPTS+"','SELECT') AS can_read_receipt,",
 "has_table_privilege(r.rolname,'"+RECEIPTS+"','INSERT') AS can_insert_receipt,",
 "has_table_privilege(r.rolname,'"+RECEIPTS+"','UPDATE') AS can_update_receipt,",
 "has_any_column_privilege(r.rolname,'"+RECEIPTS+"','UPDATE') AS update_receipt_columns,",
 "has_table_privilege(r.rolname,'"+RECEIPTS+"','DELETE') AS can_delete_receipt,",
 "(SELECT count(*)::int FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace",
 " WHERE n.nspname='ai_platform' AND c.relname IN",
 " ('engineering_stage2_policy_b_challenges','engineering_stage2_policy_b_decisions')",
 " AND c.relrowsecurity AND c.relforcerowsecurity) AS forced_rls,",
 "(SELECT count(*)::int FROM pg_policies p WHERE p.schemaname='ai_platform'",
 " AND p.tablename IN",
 " ('engineering_stage2_policy_b_challenges','engineering_stage2_policy_b_decisions')) AS policies,",
 "(SELECT count(*)::int FROM pg_policies p WHERE p.schemaname='ai_platform'",
 " AND p.permissive='PERMISSIVE' AND p.roles=ARRAY[r.rolname]::name[]",
 " AND p.policyname IN ('policy_b_challenge_read','policy_b_challenge_insert',",
 " 'policy_b_challenge_update','policy_b_decision_read','policy_b_decision_insert'))",
 " AS exact_policies",
 "FROM pg_roles r WHERE r.rolname=current_user"
].join(" ");

async function guard(client:PgClient):Promise<void>{
 const x=await client.query(SQL_GUARD);
 const r=x.rows[0] as Row|undefined;
 if(!r||r["role_name"]!==ROLE||r["login_role"]!==ROLE||
    r["can_login"]!==true||r["inherits"]!==false||
    r["bypass_rls"]!==false||r["superuser"]!==false||
    r["create_role"]!==false||r["create_db"]!==false||
    r["replication"]!==false||Number(r["connection_limit"])!==1||
    r["not_expired"]!==true||Number(r["memberships"])!==0||
    Number(r["owned_tables"])!==0||Number(r["owned_schemas"])!==0||
    r["can_create_schema"]!==false||r["can_create_db"]!==false||
    r["can_read_challenge"]!==true||r["can_insert_challenge"]!==true||
    r["can_update_whole_challenge"]!==false||
    r["can_delete_challenge"]!==false||r["allowed_updates"]!==true||
    r["immutable_updates"]!==false||r["can_read_receipt"]!==true||
    r["can_insert_receipt"]!==true||r["can_update_receipt"]!==false||
    r["update_receipt_columns"]!==false||r["can_delete_receipt"]!==false||
    Number(r["forced_rls"])!==2||Number(r["policies"])!==5||
    Number(r["exact_policies"])!==5)
  throw Error("CST_DEV_POLICY_B_DB_ROLE_OR_RLS_DRIFT");
 // Name-count checks are insufficient: a policy of the SAME NAME could be
 // widened to USING(true). Compare PostgreSQL17's exact deparsed predicates
 // and the sole target role, and deny any unexpected policy expression.
 const p=await client.query(
   "SELECT tablename,policyname,cmd,qual,with_check,permissive, "+
   "(roles=ARRAY[$1]::name[]) AS scoped_roles "+
   "FROM pg_policies WHERE schemaname='ai_platform' AND tablename IN "+
   "('engineering_stage2_policy_b_challenges','engineering_stage2_policy_b_decisions')",[ROLE]);
 const project="(project = 'xssrfshdrtdfupgqwfdw'::text)";
 const scope="(purpose = 'CST_DEV_STAGE2_POLICY_B_CONSENT_ONLY'::text)";
 const expected=new Map<string,[string,string,string|null,string|null]>([
   ["policy_b_challenge_read",["engineering_stage2_policy_b_challenges","SELECT",project,null]],
   ["policy_b_challenge_insert",["engineering_stage2_policy_b_challenges","INSERT",null,project]],
   ["policy_b_challenge_update",["engineering_stage2_policy_b_challenges","UPDATE",project,project]],
   ["policy_b_decision_read",["engineering_stage2_policy_b_decisions","SELECT","true",null]],
   ["policy_b_decision_insert",["engineering_stage2_policy_b_decisions","INSERT",null,scope]],
 ]);
 if(p.rows.length!==expected.size)
   throw Error("CST_DEV_POLICY_B_DB_POLICY_EXPRESSION_DRIFT");
 for(const raw of p.rows){
   const policy=raw as Row;
   const spec=expected.get(String(policy["policyname"]??""));
   if(!spec||policy["tablename"]!==spec[0]||policy["cmd"]!==spec[1]||
      policy["qual"]!==spec[2]||policy["with_check"]!==spec[3]||
      policy["permissive"]!=="PERMISSIVE"||
      policy["scoped_roles"]!==true)
     throw Error("CST_DEV_POLICY_B_DB_POLICY_EXPRESSION_DRIFT");
 }
}
async function transact<T>(pool:PolicyBPgPool,readOnly:boolean,fn:(c:PgClient)=>Promise<T>):Promise<T>{
 const c=await pool.connect();
 let opened=false,discard=false;
 try{
   await c.query(readOnly?
     "BEGIN ISOLATION LEVEL REPEATABLE READ, READ ONLY":"BEGIN");
   opened=true;
   await guard(c);
   const result=await fn(c);
   await c.query("COMMIT");
   opened=false;
   return result;
 }catch(err){
   if(opened)try{await c.query("ROLLBACK")}catch{discard=true}
   throw err;
 }finally{
   c.release(discard?Error("CST_POLICY_B_DB_ROLLBACK_FAILED"):undefined);
 }
}
export function createStage2PolicyBPgStore(
 pool:PolicyBPgPool,secretBase64url:string
):PolicyBOwnerStore{
 const key=Buffer.from(secretBase64url,"base64url");
 if(key.length!==32||key.toString("base64url")!==secretBase64url)
  throw Error("CST_POLICY_B_DB_RECEIPT_KEY_INVALID");
 if(!pool||typeof pool.connect!=="function")
  throw Error("CST_POLICY_B_DB_DEDICATED_POOL_REQUIRED");
 return {
  async issue(row){
   checkIssue(row);
   return transact(pool,false,async c=>{
     await c.query("SELECT pg_advisory_xact_lock(hashtext($1),$2)",
       [POLICY_B_PURPOSE,row.ownerId]);
     await c.query("UPDATE "+CHALLENGES+" SET status='REPLACED' "+
       "WHERE owner_id=$1 AND purpose=$2 AND status IN ('PENDING','SENT')",
       [row.ownerId,POLICY_B_PURPOSE]);
     const q=await c.query("INSERT INTO "+CHALLENGES+" "+
       "(challenge_id,owner_id,project,purpose,decision,proposal_sha256,pr_head_sha,"+
       "context_sha256,session_sha256,email_hmac,otp_hmac,nonce_sha256,status,created_at,expires_at) "+
       "VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'PENDING',"+
       "statement_timestamp(),statement_timestamp()+interval '5 minutes') RETURNING expires_at",[
       row.challengeId,row.ownerId,row.project,row.purpose,row.decision,
       row.proposalSha256,row.prHeadSha,row.contextSha256,row.sessionSha256,
       row.emailHmac,row.otpHmac,row.nonceSha256
     ]);
     const expiry=(q.rows[0] as Row|undefined)?.["expires_at"];
     const date=expiry instanceof Date?expiry:new Date(String(expiry??""));
     if(!Number.isFinite(date.getTime())||date.getTime()<=Date.now()||
        date.getTime()>Date.now()+301000)throw Error("POLICY_B_DB_EXPIRY_INVALID");
     return {expiresAt:date.toISOString()};
   });
  },
  async markSent(id){
   if(!valid(id,UUID))throw Error("POLICY_B_DB_CHALLENGE_INVALID");
   return transact(pool,false,async c=>{
     const q=await c.query("UPDATE "+CHALLENGES+" SET status='SENT',"+
       "otp_sent_at=clock_timestamp() WHERE challenge_id=$1 AND status='PENDING' "+
       "AND expires_at>clock_timestamp() RETURNING challenge_id",[id]);
     return q.rows.length===1;
   });
  },
  async invalidate(id){
   if(!valid(id,UUID))throw Error("POLICY_B_DB_CHALLENGE_INVALID");
   await transact(pool,false,async c=>{
     await c.query("UPDATE "+CHALLENGES+" SET status='INVALIDATED' "+
       "WHERE challenge_id=$1 AND status IN ('PENDING','SENT')",[id]);
   });
  },
  async consumeOnce(input){
   checkConsume(input);
   return transact(pool,false,async c=>{
     const q=await c.query("SELECT challenge_id,owner_id,project,purpose,decision, "+
       "proposal_sha256,pr_head_sha,context_sha256,session_sha256,email_hmac,otp_hmac,"+
       "status,attempts,(expires_at>clock_timestamp()) AS unexpired "+
       "FROM "+CHALLENGES+" WHERE challenge_id=$1 AND owner_id=$2 FOR UPDATE",
       [input.challengeId,input.ownerId]);
     const r=q.rows[0] as Row|undefined;
     if(!r||r["status"]!=="SENT"||r["unexpired"]!==true||
       Number(r["attempts"])>=5)return {code:"EXPIRED_OR_REPLAYED"};
     if(r["project"]!==POLICY_B_PROJECT||r["purpose"]!==POLICY_B_PURPOSE||
       r["proposal_sha256"]!==POLICY_B_PROPOSAL_SHA256||
       r["decision"]!==input.decision||
       !same(r["context_sha256"],input.contextSha256)||
       !same(r["session_sha256"],input.sessionSha256)||
       !same(r["email_hmac"],input.emailHmac))
       return {code:"CONTEXT_MISMATCH"};
     if(!same(r["otp_hmac"],input.otpHmac)){
       await c.query("UPDATE "+CHALLENGES+" SET attempts=attempts+1 "+
         "WHERE challenge_id=$1 AND status='SENT' AND attempts<5",[input.challengeId]);
       return {code:"OTP_INVALID"};
     }
     const updated=await c.query("UPDATE "+CHALLENGES+
       " SET status='CONSUMED',attempts=attempts+1,consumed_at=clock_timestamp() "+
       "WHERE challenge_id=$1 AND status='SENT' AND attempts<5 "+
       "AND expires_at>clock_timestamp() RETURNING challenge_id",[input.challengeId]);
     if(updated.rows.length!==1)return {code:"EXPIRED_OR_REPLAYED"};
     const receiptId=randomUUID();
     const base={challengeId:input.challengeId,ownerId:input.ownerId,
       decision:input.decision,contextSha256:input.contextSha256,
       sessionSha256:input.sessionSha256,emailHmac:input.emailHmac};
     const receiptSha256=payload(base,receiptId);
     const receiptMacSha256=sign(key,base,receiptId,receiptSha256);
     await c.query("INSERT INTO "+RECEIPTS+
       " (receipt_id,challenge_id,owner_id,decision,purpose,payload_sha256,receipt_mac_sha256) "+
       "VALUES ($1,$2,$3,$4,$5,$6,$7)",[
       receiptId,input.challengeId,input.ownerId,input.decision,
       RECEIPT_SCOPE,receiptSha256,receiptMacSha256
     ]);
     return {code:"RECORDED",receiptId,receiptSha256,receiptMacSha256,
       purpose:RECEIPT_SCOPE,decision:input.decision};
   });
  },
  async receiptReadback(expected){
   checkReadback(expected);
   return transact(pool,true,async c=>{
     const q=await c.query("SELECT r.receipt_id,r.challenge_id,r.owner_id,r.decision,"+
       "r.purpose,r.payload_sha256,r.receipt_mac_sha256,c.project,"+
       "c.purpose AS challenge_purpose,c.decision AS challenge_decision,"+
       "c.proposal_sha256,c.pr_head_sha,c.context_sha256,c.session_sha256,"+
       "c.email_hmac,c.status,c.consumed_at FROM "+RECEIPTS+" r JOIN "+
       CHALLENGES+" c ON c.challenge_id=r.challenge_id AND c.owner_id=r.owner_id "+
       "WHERE r.challenge_id=$1 AND r.owner_id=$2",[expected.challengeId,expected.ownerId]);
     const r=q.rows[0] as Row|undefined;
     if(!r)return {code:"EXPIRED_OR_REPLAYED"};
     if(r["project"]!==expected.project||
        r["challenge_purpose"]!==expected.purpose||
        r["proposal_sha256"]!==expected.proposalSha256||
        r["pr_head_sha"]!==expected.prHeadSha||
        !same(r["context_sha256"],expected.contextSha256)||
        !same(r["session_sha256"],expected.sessionSha256)||
        !same(r["email_hmac"],expected.emailHmac))
       return {code:"CONTEXT_MISMATCH"};
     if(r["status"]!=="CONSUMED"||!decision(r["decision"])||
       r["challenge_decision"]!==r["decision"]||
       r["purpose"]!==RECEIPT_SCOPE||
       !(r["consumed_at"] instanceof Date)||!valid(r["receipt_id"],UUID)||
       !valid(r["payload_sha256"],HEX64)||!valid(r["receipt_mac_sha256"],HEX64))
       return {code:"STORE_UNAVAILABLE"};
     const base={challengeId:expected.challengeId,ownerId:expected.ownerId,
       decision:r["decision"],contextSha256:expected.contextSha256,
       sessionSha256:expected.sessionSha256,emailHmac:expected.emailHmac};
     const receiptId=r["receipt_id"];
     const expectedPayload=payload(base,receiptId);
     const expectedMac=sign(key,base,receiptId,expectedPayload);
     if(!same(r["payload_sha256"],expectedPayload)||
        !same(r["receipt_mac_sha256"],expectedMac))
       return {code:"STORE_UNAVAILABLE"};
     return {code:"RECORDED",receiptId,receiptSha256:expectedPayload,
       receiptMacSha256:expectedMac,purpose:RECEIPT_SCOPE,decision:base.decision};
   });
  }
 };
}
