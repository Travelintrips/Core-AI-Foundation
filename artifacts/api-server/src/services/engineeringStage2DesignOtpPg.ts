/**
 * CST-DEV Issue #1947. PostgreSQL 17 store with DB-time expiry and
 * transactional one-time OTP consumption + append-only decision receipt.
 * No singleton pool: dedicated least-privilege PG pool is injected by router.
 */
import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import type { PostgresPoolClient } from "@workspace/db";
import { engineeringStage2DesignContextDigest } from "./engineeringStage2DesignOtpCore.js";
import type {
  ConsumeCheck, ConsumeResult, IssueRow, OwnerOtpStore, ReadbackCheck, ReviewDecision, ReviewEvidence,
} from "./engineeringStage2DesignOtpCore.js";

type PoolLike = { connect(): Promise<PostgresPoolClient> };
type PendingRow = IssueRow & {
  status: string; attempts: number; otpSentAt: Date | null;
  expiresAt: Date; nonceSha256: string;
};
const PREFIX = "ai_platform";
const sha = (s: string) => createHash("sha256").update(s,"utf8").digest("hex");
function equalDigest(a:string,b:string):boolean {
  if(!/^[a-f0-9]{64}$/.test(a)||!/^[a-f0-9]{64}$/.test(b))return false;
  return timingSafeEqual(Buffer.from(a,"hex"),Buffer.from(b,"hex"));
}
/** All fields are flat, sorted, and serialized deterministically. */
function stableJson(v: Record<string,string|number>):string {
  const sorted:Record<string,string|number>={};
  for(const k of Object.keys(v).sort())sorted[k]=v[k] as string|number;
  return JSON.stringify(sorted);
}
async function guard(client:PostgresPoolClient):Promise<void>{
  // Fail closed when the runtime role, memberships, object ownership,
  // effective privileges or force-RLS policies drift. No credential logging.
  const r=await client.query(`
    SELECT r.rolname AS "name",r.rolcanlogin AS "canLogin",
      r.rolinherit AS "canInherit",r.rolconnlimit AS "connectionLimit",
      (r.rolvaliduntil > clock_timestamp()) AS "notExpired",
      r.rolbypassrls AS "bypassRls",r.rolcreaterole AS "createRole",
      r.rolcreatedb AS "createDb",r.rolsuper AS "superuser",
      (SELECT count(*)::integer FROM pg_auth_members m WHERE m.member=r.oid) AS "parentMemberships",
      (SELECT count(*)::integer FROM pg_namespace n
        WHERE n.nspname='ai_platform' AND n.nspowner=r.oid) AS "ownedSchemas",
      (SELECT count(*)::integer FROM pg_database d
        WHERE d.datname=current_database() AND d.datdba=r.oid) AS "ownedDatabases",
      has_schema_privilege(r.rolname,'ai_platform','CREATE') AS "canCreateInSchema",
      has_database_privilege(r.rolname,current_database(),'CREATE') AS "canCreateInDatabase",
      has_table_privilege(r.rolname,'ai_platform.engineering_stage2_design_challenges','SELECT') AS "canSelectChallenge",
      has_table_privilege(r.rolname,'ai_platform.engineering_stage2_design_challenges','INSERT') AS "canInsertChallenge",
      has_table_privilege(r.rolname,'ai_platform.engineering_stage2_design_challenges','UPDATE') AS "canUpdateChallenge",
      has_any_column_privilege(r.rolname,'ai_platform.engineering_stage2_design_challenges','UPDATE') AS "canUpdateAnyChallengeColumn",
      has_column_privilege(r.rolname,'ai_platform.engineering_stage2_design_challenges','status','UPDATE') AS "canUpdateStatus",
      has_column_privilege(r.rolname,'ai_platform.engineering_stage2_design_challenges','attempts','UPDATE') AS "canUpdateAttempts",
      has_column_privilege(r.rolname,'ai_platform.engineering_stage2_design_challenges','otp_sent_at','UPDATE') AS "canUpdateOtpSent",
      has_column_privilege(r.rolname,'ai_platform.engineering_stage2_design_challenges','consumed_at','UPDATE') AS "canUpdateConsumed",
      (SELECT COALESCE(bool_or(has_column_privilege(
        r.rolname,'ai_platform.engineering_stage2_design_challenges',c.column_name,'UPDATE'
      )),false) FROM information_schema.columns c
        WHERE c.table_schema='ai_platform'
          AND c.table_name='engineering_stage2_design_challenges'
          AND c.column_name NOT IN ('status','attempts','otp_sent_at','consumed_at')
      ) AS "canUpdateImmutableChallengeColumn",
      has_table_privilege(r.rolname,'ai_platform.engineering_stage2_design_challenges','DELETE') AS "canDeleteChallenge",
      has_table_privilege(r.rolname,'ai_platform.engineering_stage2_design_challenges','TRUNCATE') AS "canTruncateChallenge",
      has_table_privilege(r.rolname,'ai_platform.engineering_stage2_design_challenges','REFERENCES') AS "canReferenceChallenge",
      has_table_privilege(r.rolname,'ai_platform.engineering_stage2_design_challenges','TRIGGER') AS "canTriggerChallenge",
      has_table_privilege(r.rolname,'ai_platform.engineering_stage2_design_challenges','MAINTAIN') AS "canMaintainChallenge",
      has_table_privilege(r.rolname,'ai_platform.engineering_stage2_design_decisions','SELECT') AS "canSelectReceipt",
      has_table_privilege(r.rolname,'ai_platform.engineering_stage2_design_decisions','INSERT') AS "canInsertReceipt",
      has_table_privilege(r.rolname,'ai_platform.engineering_stage2_design_decisions','UPDATE') AS "canUpdateReceipt",
      has_any_column_privilege(r.rolname,'ai_platform.engineering_stage2_design_decisions','UPDATE') AS "canUpdateAnyReceiptColumn",
      has_table_privilege(r.rolname,'ai_platform.engineering_stage2_design_decisions','DELETE') AS "canDeleteReceipt",
      has_table_privilege(r.rolname,'ai_platform.engineering_stage2_design_decisions','TRUNCATE') AS "canTruncateReceipt",
      has_table_privilege(r.rolname,'ai_platform.engineering_stage2_design_decisions','REFERENCES') AS "canReferenceReceipt",
      has_table_privilege(r.rolname,'ai_platform.engineering_stage2_design_decisions','TRIGGER') AS "canTriggerReceipt",
      has_table_privilege(r.rolname,'ai_platform.engineering_stage2_design_decisions','MAINTAIN') AS "canMaintainReceipt",
      (SELECT count(*)::integer FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
        WHERE n.nspname='ai_platform'
          AND c.relname IN ('engineering_stage2_design_challenges','engineering_stage2_design_decisions')
          AND c.relrowsecurity AND c.relforcerowsecurity AND c.relowner<>r.oid) AS "forceRlsTables",
      (SELECT count(*)::integer FROM pg_policies p
        WHERE p.schemaname='ai_platform'
          AND p.tablename IN ('engineering_stage2_design_challenges','engineering_stage2_design_decisions')) AS "allPolicies",
      (SELECT count(*)::integer FROM pg_policies p
        WHERE p.schemaname='ai_platform'
          AND p.roles=ARRAY[r.rolname]::name[] AND p.permissive='PERMISSIVE'
          AND (
            (p.tablename='engineering_stage2_design_challenges' AND (
              (p.policyname='engineering_stage2_design_challenge_reader' AND p.cmd='SELECT' AND p.qual='true' AND p.with_check IS NULL) OR
              (p.policyname='engineering_stage2_design_challenge_insert' AND p.cmd='INSERT' AND p.qual IS NULL AND p.with_check='(project = ''xssrfshdrtdfupgqwfdw''::text)') OR
              (p.policyname='engineering_stage2_design_challenge_update' AND p.cmd='UPDATE' AND p.qual='(project = ''xssrfshdrtdfupgqwfdw''::text)' AND p.with_check='(project = ''xssrfshdrtdfupgqwfdw''::text)')
            )) OR
            (p.tablename='engineering_stage2_design_decisions' AND (
              (p.policyname='engineering_stage2_design_decision_reader' AND p.cmd='SELECT' AND p.qual='true' AND p.with_check IS NULL) OR
              (p.policyname='engineering_stage2_design_decision_insert' AND p.cmd='INSERT' AND p.qual IS NULL AND p.with_check='(decision = ANY (ARRAY[''APPROVED_DESIGN_ONLY''::text, ''REVISE''::text, ''REJECTED''::text]))')
            ))
          )) AS "exactPolicies",
       (SELECT count(*)::integer FROM information_schema.columns c
         WHERE c.table_schema='ai_platform' AND c.table_name='engineering_stage2_design_decisions'
         AND c.column_name='receipt_mac' AND c.is_nullable='NO'
         AND c.data_type='character' AND c.character_maximum_length=64) AS "receiptMacColumn",
       (SELECT count(*)::integer
         FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid
         JOIN pg_namespace n ON n.oid=c.relnamespace
         JOIN pg_proc f ON f.oid=t.tgfoid
         WHERE n.nspname='ai_platform' AND c.relname='engineering_stage2_design_challenges'
           AND t.tgname='engineering_stage2_design_transition_guard_v2'
           AND t.tgenabled='O' AND NOT t.tgisinternal
           AND f.proname='engineering_stage2_design_transition_guard_v2'
           AND t.tgtype & 4 = 4 AND t.tgtype & 16 = 16) AS "v2EnforcementTriggers"
    FROM pg_roles r WHERE r.rolname=current_user
  `);
  const x=r.rows[0] as Record<string,unknown>|undefined;
  if(!x || x["name"]!=="engineering_stage2_design_dev_login" ||
    x["canLogin"]!==true || x["canInherit"]!==false ||
    x["connectionLimit"]!==1 || x["notExpired"]!==true ||
    x["bypassRls"]!==false || x["createRole"]!==false ||
    x["createDb"]!==false || x["superuser"]!==false ||
    Number(x["parentMemberships"])!==0 || Number(x["ownedSchemas"])!==0 ||
    Number(x["ownedDatabases"])!==0 ||
    x["canCreateInSchema"]!==false || x["canCreateInDatabase"]!==false ||
    x["canSelectChallenge"]!==true || x["canInsertChallenge"]!==true ||
    x["canUpdateChallenge"]!==false || x["canUpdateAnyChallengeColumn"]!==true ||
    x["canUpdateStatus"]!==true || x["canUpdateAttempts"]!==true ||
    x["canUpdateOtpSent"]!==true || x["canUpdateConsumed"]!==true ||
    x["canUpdateImmutableChallengeColumn"]!==false || x["canDeleteChallenge"]!==false ||
    x["canTruncateChallenge"]!==false || x["canReferenceChallenge"]!==false ||
    x["canTriggerChallenge"]!==false || x["canMaintainChallenge"]!==false ||
    x["canSelectReceipt"]!==true || x["canInsertReceipt"]!==true ||
    x["canUpdateReceipt"]!==false || x["canUpdateAnyReceiptColumn"]!==false ||
    x["canDeleteReceipt"]!==false || x["canTruncateReceipt"]!==false ||
    x["canReferenceReceipt"]!==false || x["canTriggerReceipt"]!==false ||
    x["canMaintainReceipt"]!==false ||
    Number(x["forceRlsTables"])!==2 || Number(x["allPolicies"])!==5 ||
    Number(x["exactPolicies"])!==5 ||
    Number(x["receiptMacColumn"])!==1 ||
    Number(x["v2EnforcementTriggers"])!==1)
      throw new Error("CST_DEV_STAGE2_DESIGN_DB_ROLE_OR_RLS_DRIFT");
}

async function transact<T>(
  pool:PoolLike,fn:(c:PostgresPoolClient)=>Promise<T>,
  mode:"write"|"readOnly"="write",
):Promise<T>{
  const client=await pool.connect();
  let started=false,discard=false;
  try{
    // Guard and operation MUST observe one transactional snapshot.
    // In particular, receipt readback must not check privileges outside
    // the transaction that subsequently reads the immutable receipt.
    try{
      await client.query(mode==="readOnly"
        ? "BEGIN ISOLATION LEVEL REPEATABLE READ, READ ONLY" : "BEGIN");
      started=true;
    }catch{
      discard=true;
      throw new Error("CST_DEV_STAGE2_DESIGN_TRANSACTION_BEGIN_FAILED");
    }
    await guard(client);
    const result=await fn(client);
    await client.query("COMMIT");
    started=false;
    return result;
  }catch(e){
    if(started){
      try{await client.query("ROLLBACK")}catch{discard=true}
    }
    throw e;
  }finally{
    // A connection with an unverified transaction reset must not be
    // handed back to the singleton least-privilege PostgreSQL pool.
    client.release(discard?new Error("CST_DEV_STAGE2_DESIGN_TRANSACTION_RESET_FAILED"):undefined);
  }
}
export function createEngineeringStage2DesignPgStore(pool:PoolLike, secretBase64url:string):OwnerOtpStore {
  const receiptKey=Buffer.from(secretBase64url,"base64url");
  if(receiptKey.length!==32 || receiptKey.toString("base64url")!==secretBase64url)
    throw new Error("CST_DEV_OTP_RECEIPT_KEY_INVALID");
  const signReceipt=(payload:string,challengeId:string,ownerId:number):string =>
    createHmac("sha256",receiptKey).update(
      "CST_DEV_STAGE2_DESIGN_RECEIPT_AUTH_V1:"+challengeId+":"+ownerId+":"+payload,"utf8",
    ).digest("hex");
  return {
    async issue(r:IssueRow){
      return transact(pool,async c=>{
        // Cross-process serialization of (Owner ID, review ID).
        await c.query("SELECT pg_advisory_xact_lock(hashtext($1),$2)",[r.reviewId,r.ownerId]);
        await c.query(
          "UPDATE "+PREFIX+".engineering_stage2_design_challenges SET status='REPLACED' WHERE owner_id=$1 AND review_id=$2 AND status='PENDING'",
          [r.ownerId,r.reviewId],
        );
        const q=await c.query(
          "INSERT INTO "+PREFIX+".engineering_stage2_design_challenges ("+
          "challenge_id,owner_id,decision,review_id,project,source_sha,manifest_sha256,"+
          "reviewer_report_sha256,reviewer_run_id,reviewer_verdict,"+
          "session_sha256,email_hmac,context_sha256,otp_hmac,nonce_sha256,"+
          "status,attempts,expires_at) "+
          "SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,'PENDING',0,"+
          "LEAST(clock_timestamp()+interval '5 minutes',$16::timestamptz) "+
          "WHERE $16::timestamptz>clock_timestamp() RETURNING expires_at",
          [r.challengeId,r.ownerId,r.decision,r.reviewId,r.project,r.sourceSha,
            r.manifestSha256,r.reviewerReportSha256,r.reviewerRunId,r.reviewerVerdict,
            r.sessionSha256,r.emailHmac,r.contextSha256,r.otpHmac,r.nonceSha256,
            r.reviewerProofExpiresAtUtc],
        );
        return q.rows.length===1 ? {expiresAt:new Date(q.rows[0].expires_at).toISOString()}:null;
      });
    },
    async markSent(challengeId:string){
      return transact(pool,async c=>{
        const q=await c.query(
          "UPDATE "+PREFIX+".engineering_stage2_design_challenges SET otp_sent_at=clock_timestamp() "+
          "WHERE challenge_id=$1 AND status='PENDING' AND expires_at>clock_timestamp() "+
          "AND otp_sent_at IS NULL RETURNING challenge_id",[challengeId]);
        return q.rows.length===1;
      });
    },
    async invalidate(challengeId:string){
      await transact(pool,async c=>{
        await c.query(
          "UPDATE "+PREFIX+".engineering_stage2_design_challenges SET status='INVALIDATED' "+
          "WHERE challenge_id=$1 AND status='PENDING'",[challengeId]);
      });
    },
    async consumeOnce(input:ConsumeCheck):Promise<ConsumeResult>{
      return transact(pool,async c=>{
        const q=await c.query(
          "SELECT challenge_id AS \"challengeId\",owner_id AS \"ownerId\",decision,"+
          "review_id AS \"reviewId\",project,source_sha AS \"sourceSha\","+
          "manifest_sha256 AS \"manifestSha256\",reviewer_report_sha256 AS \"reviewerReportSha256\","+
          "reviewer_run_id AS \"reviewerRunId\",reviewer_verdict AS \"reviewerVerdict\","+
          "session_sha256 AS \"sessionSha256\",email_hmac AS \"emailHmac\","+
          "context_sha256 AS \"contextSha256\",otp_hmac AS \"otpHmac\","+
          "nonce_sha256 AS \"nonceSha256\",status,attempts,"+
          "otp_sent_at AS \"otpSentAt\",expires_at AS \"expiresAt\" "+
          "FROM "+PREFIX+".engineering_stage2_design_challenges "+
          "WHERE challenge_id=$1 AND owner_id=$2 FOR UPDATE",
          [input.challengeId,input.ownerId],
        );
        const row=q.rows[0] as PendingRow|undefined;
        if(!row||row.status!=="PENDING"||!row.otpSentAt||row.attempts>=5)
          return {code:"EXPIRED_OR_REPLAYED"};
        const t=await c.query("SELECT clock_timestamp() AS current_time");
        const dbTime=new Date(t.rows[0].current_time);
        if(!(row.expiresAt instanceof Date)||dbTime.getTime()>=row.expiresAt.getTime())
          return {code:"EXPIRED_OR_REPLAYED"};
        // The stored context must match the exact immutable challenge fields.
        // Refuse any role-level mutation of decision/review before OTP consumption.
        const derivedEvidence:ReviewEvidence={
          reviewId:row.reviewId as ReviewEvidence["reviewId"],
          project:row.project as ReviewEvidence["project"],environment:"development",
          sourceSha:row.sourceSha,manifestSha256:row.manifestSha256,
          reviewerReportSha256:row.reviewerReportSha256,
          reviewerRunId:row.reviewerRunId,
          reviewerVerdict:row.reviewerVerdict as ReviewEvidence["reviewerVerdict"],
        };
        if(row.decision!==input.decision ||
          !equalDigest(engineeringStage2DesignContextDigest(derivedEvidence,row.decision),
            row.contextSha256) ||
          (row.decision==="APPROVED_DESIGN_ONLY"&&row.reviewerVerdict!=="APPROVED"))
          return {code:"CONTEXT_MISMATCH"};
        if(!equalDigest(row.sessionSha256,input.sessionSha256)||
          !equalDigest(row.emailHmac,input.emailHmac)||
          !equalDigest(row.contextSha256,input.contextSha256))
          return {code:"CONTEXT_MISMATCH"};
        // Increment attempts within the same row lock, even for wrong OTP.
        await c.query(
          "UPDATE "+PREFIX+".engineering_stage2_design_challenges SET attempts=attempts+1 WHERE challenge_id=$1",
          [row.challengeId],
        );
        if(!equalDigest(row.otpHmac,input.otpHmac))return {code:"OTP_INVALID"};
        const receiptId=randomUUID();
        const payload=stableJson({
          protocol:"CST_DEV_STAGE2_P1_DESIGN_OTP_V1",
          receiptId,challengeId:row.challengeId,reviewId:row.reviewId,
          ownerId:row.ownerId,decision:row.decision,project:row.project,
          environment:"development",sourceSha:row.sourceSha,
          manifestSha256:row.manifestSha256,
          reviewerReportSha256:row.reviewerReportSha256,
          reviewerRunId:row.reviewerRunId,reviewerVerdict:row.reviewerVerdict,
          sessionSha256:row.sessionSha256,emailHmac:row.emailHmac,
          nonceSha256:row.nonceSha256,verifiedAt:dbTime.toISOString(),
          purpose:"P1_TERMINAL_E2E_DESIGN_ONLY",verifierVersion:1,
        });
        const digest=sha(payload);
        // The database login has no access to this application-only key.
        const receiptMac=signReceipt(payload,row.challengeId,row.ownerId);
        // Atomic DB-clock freshness gate before persisting the receipt:
        // a request admitted earlier cannot consume an expired challenge.
        const transition=await c.query(
          "UPDATE "+PREFIX+".engineering_stage2_design_challenges SET status='CONSUMED',consumed_at=$2 "+
          "WHERE challenge_id=$1 AND status='PENDING' AND expires_at>clock_timestamp() "+
          "RETURNING challenge_id",[row.challengeId,dbTime],
        );
        if(transition.rows.length!==1)return {code:"EXPIRED_OR_REPLAYED"};
        await c.query(
          "INSERT INTO "+PREFIX+".engineering_stage2_design_decisions "+
          "(receipt_id,challenge_id,owner_id,decision,payload_text,payload_sha256,receipt_mac,recorded_at) "+
          "VALUES ($1,$2,$3,$4,$5,$6,$7,$8)",
          [receiptId,row.challengeId,row.ownerId,row.decision,payload,digest,receiptMac,dbTime],
        );
        return {code:"RECORDED",receiptId,receiptSha256:digest,
          decision:row.decision as ReviewDecision};
      });
    },
    async receiptReadback(expected:ReadbackCheck):Promise<ConsumeResult>{
      // Verified role/RLS guard and receipt SELECT share one read-only
      // REPEATABLE READ snapshot. A readback cannot mutate the ledger.
      return transact(pool,async client=>{
        const q=await client.query(
          "SELECT d.receipt_id,d.challenge_id,d.owner_id,d.decision,d.payload_text,"+
          "d.payload_sha256,d.receipt_mac,d.recorded_at,c.review_id,c.project,c.source_sha,"+
          "c.decision AS challenge_decision,c.status AS challenge_status,"+
          "c.consumed_at AS challenge_consumed_at,"+
          "c.nonce_sha256 AS challenge_nonce_sha256,"+
          "c.manifest_sha256,c.reviewer_report_sha256,c.reviewer_run_id,"+
          "c.reviewer_verdict,c.session_sha256,c.email_hmac FROM "+
          PREFIX+".engineering_stage2_design_decisions d JOIN "+
          PREFIX+".engineering_stage2_design_challenges c ON c.challenge_id=d.challenge_id "+
          "AND c.owner_id=d.owner_id WHERE d.challenge_id=$1 AND d.owner_id=$2",
          [expected.challengeId,expected.ownerId],
        );
        const row=q.rows[0] as Record<string,unknown>|undefined;
        if(!row)return {code:"EXPIRED_OR_REPLAYED"};
        if(typeof row["payload_text"]!=="string" ||
          !equalDigest(sha(row["payload_text"]),String(row["payload_sha256"]??"")) ||
          !equalDigest(
            signReceipt(row["payload_text"],String(row["challenge_id"]??""),Number(row["owner_id"])),
            String(row["receipt_mac"]??"")
          ))
          return {code:"STORE_UNAVAILABLE"};
        let payload:Record<string,unknown>;
        try{
          const parsed:unknown=JSON.parse(row["payload_text"]);
          if(!parsed||typeof parsed!=="object"||Array.isArray(parsed))
            return {code:"STORE_UNAVAILABLE"};
          payload=parsed as Record<string,unknown>;
        }catch{return {code:"STORE_UNAVAILABLE"}}
        const bindings:[string,string][]=[
          ["reviewId","review_id"],["project","project"],["sourceSha","source_sha"],
          ["manifestSha256","manifest_sha256"],
          ["reviewerReportSha256","reviewer_report_sha256"],
          ["reviewerRunId","reviewer_run_id"],["reviewerVerdict","reviewer_verdict"],
          ["sessionSha256","session_sha256"],["emailHmac","email_hmac"],
        ];
        // A self-consistent SHA is insufficient if the receipt contradicts
        // its own SQL columns or the original immutable challenge.
        if(payload["protocol"]!=="CST_DEV_STAGE2_P1_DESIGN_OTP_V1" ||
          payload["purpose"]!=="P1_TERMINAL_E2E_DESIGN_ONLY" || payload["environment"]!=="development" ||
          payload["verifierVersion"]!==1 ||
          payload["receiptId"]!==row["receipt_id"] ||
          payload["challengeId"]!==row["challenge_id"] ||
          payload["ownerId"]!==row["owner_id"] ||
          payload["decision"]!==row["decision"] ||
          row["challenge_decision"]!==row["decision"] ||
          row["challenge_status"]!=="CONSUMED" ||
          payload["nonceSha256"]!==row["challenge_nonce_sha256"] ||
          (row["decision"]==="APPROVED_DESIGN_ONLY"&&row["reviewer_verdict"]!=="APPROVED") ||
          !["APPROVED_DESIGN_ONLY","REVISE","REJECTED"].includes(String(row["decision"]??"")) ||
          !(row["recorded_at"] instanceof Date) ||
          !(row["challenge_consumed_at"] instanceof Date) ||
          payload["verifiedAt"]!==row["recorded_at"].toISOString() ||
          payload["verifiedAt"]!==row["challenge_consumed_at"].toISOString() ||
          bindings.some(([key,col])=>payload[key]!==row[col]))
          return {code:"STORE_UNAVAILABLE"};
        // Return no Owner approval for receipts bound to an older source,
        // reviewer report, session or registered email.
        const expectedBindings:[keyof ReadbackCheck,string][]=[
          ["reviewId","review_id"],["project","project"],["sourceSha","source_sha"],
          ["manifestSha256","manifest_sha256"],
          ["reviewerReportSha256","reviewer_report_sha256"],
          ["reviewerRunId","reviewer_run_id"],["reviewerVerdict","reviewer_verdict"],
          ["sessionSha256","session_sha256"],["emailHmac","email_hmac"],
        ];
        if(row["owner_id"]!==expected.ownerId || row["challenge_id"]!==expected.challengeId ||
          expectedBindings.some(([key,col])=>expected[key]!==row[col]))
          return {code:"CONTEXT_MISMATCH"};
        return {code:"RECORDED",receiptId:String(row["receipt_id"]),
          receiptSha256:String(row["payload_sha256"]),decision:row["decision"] as ReviewDecision};
      },"readOnly");

    },
  };
}
