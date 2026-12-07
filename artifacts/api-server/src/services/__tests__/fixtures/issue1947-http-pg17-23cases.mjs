/**
 * CST-DEV #1947 — 23-case HTTP -> PostgreSQL17 disposition/replay QA
 * OPERATOR-ONLY, disposable, NOT used by CI or production.
 *
 * Run ONLY through issue1947-http-pg17-23cases.sh against temporary DB
 * qa_issue1947 in a Docker --network none container over Unix socket.
 * Synthesized Owner JWT, reviewer, role, CSRF. Never a human approval.
 */
import { createServer, request } from "node:http";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import {
  createEngineeringReviewOwnerHttpAdapterDraft,
  DRAFT_HTTP_ISSUE_PATH, DRAFT_HTTP_CONSUME_PATH,
} from "./http-run.ts";
import { createTrustedOwnerIntentBoundaryDraft } from "./trust-run.ts";
import { createPg17DisposableAtomicDraftStore } from "./pgadapter-run.ts";
import { OWNER_ATOMIC_DRAFT_INTENT } from "./atomic-run.ts";
const require=createRequire(import.meta.url);
const jwt=require("jsonwebtoken");
const { Pool } = require("/opt/cst-vps-dev-release/source/node_modules/.pnpm/pg@8.22.0/node_modules/pg");

const dbPass=process.env.ISSUE1947_QA_DB_PASSWORD;
const socketDir=process.env.ISSUE1947_QA_SOCKET_DIR;
if (typeof dbPass!=="string"||dbPass.length<32||
    typeof socketDir!=="string"||!socketDir.startsWith("/tmp/")) {
  throw Error("DISPOSABLE_QA_PG_CREDENTIAL_AND_SOCKET_REQUIRED");
}
const ORIGIN="https://dev.cstlogistic.co.id",HOST="dev.cstlogistic.co.id";
const COOKIE_SECRET="synthetic-owner-internal-session-secret-issue1947-only-20261204";
const CSRF_SECRET="synthetic-owner-csrf-binding-issue1947-test-only";
const SOURCE_SHA="6581745a9149ef5d6998b9f8ece11c697f5dba9c";
const DESIGN_SHA="aa89221bcecf25eef5a40a4fe1f964583cc159df3f0650cfb950d555d5cab741";
const sha=s=>createHash("sha256").update(s).digest("hex");
const goodToken=jwt.sign({sub:1001},COOKIE_SECRET,{algorithm:"HS256",expiresIn:"10m"});
const csrfOf=token=>sha("issue1947:"+token+CSRF_SECRET).slice(0,48);
const pg=new Pool({host:socketDir,database:"qa_issue1947",user:"qa_issue1947_caller",
  password:dbPass,ssl:false,max:4,connectionTimeoutMillis:3000,idleTimeoutMillis:1000});
const inspector=new Pool({host:socketDir,database:"qa_issue1947",user:"postgres",
  ssl:false,max:1,connectionTimeoutMillis:3000,idleTimeoutMillis:1000});

let ownerRole="owner",recommendation="APPROVED",tamperedReview=false;
const actualStore=createPg17DisposableAtomicDraftStore(pg);
const trust=createTrustedOwnerIntentBoundaryDraft({
  reviewId:"issue1947-repro23",
  devProjectId:"xssrfshdrtdfupgqwfdw",
  server:{
    nodeEnv:"development",appEnv:"development",featureEnabled:"true",
    allowedOrigin:ORIGIN,expectedOwnerId:1001,expectedSourceSha:SOURCE_SHA,
    expectedDesignSha256:DESIGN_SHA,protectedJobConflict:false,
  }
},{
  getServerSessionSecret:()=>COOKIE_SECRET,
  loadFreshInternalUser:async()=>({id:1001,role:ownerRole,status:"active",
    accountType:"internal",mustChangePassword:false}),
  loadVerifiedTechnicalReview:async()=>({
    reviewerAgent:"cst-engineering-reviewer",executorAgent:"gpt02-dev",
    recommendation,sourceSha:SOURCE_SHA,
    designSha256:tamperedReview?"d".repeat(64):DESIGN_SHA,
    evidenceDigest:"b".repeat(64),
  }),
  verifyIndependentTechnicalReview:async e=>
    e.reviewerAgent==="cst-engineering-reviewer" &&
    e.executorAgent==="gpt02-dev" &&
    e.recommendation==="APPROVED" &&
    e.sourceSha===SOURCE_SHA &&
    e.designSha256===DESIGN_SHA &&
    e.evidenceDigest==="b".repeat(64),
  verifySessionCsrf:async ({sessionToken,csrfToken,origin})=>
    origin===ORIGIN && sessionToken===goodToken && csrfToken===csrfOf(goodToken),
  store:actualStore,
});
const adapter=createEngineeringReviewOwnerHttpAdapterDraft(ORIGIN,trust);

const tests=[];
const record=(name,ok,actual)=>{
  const pass=ok===true;
  tests.push({name,pass,actual});
  console.log((pass?"PASS ":"FAIL ")+name+" status="+String(actual));
};
function blocked(r){return r?.body?.ownerApprovalRecorded===false &&
  r?.body?.implementationAuthorized===false &&
  r?.body?.mergePermitted===false && r?.body?.dispatchPermitted===false &&
  r?.body?.releaseDecision==="NO_GO";}
function status(r,expected){return r?.status===expected&&blocked(r);}
const server=createServer(async(req,res)=>{
  try{
    const chunks=[];let n=0;
    for await(const chunk of req){
      const b=Buffer.isBuffer(chunk)?chunk:Buffer.from(chunk);
      n+=b.length;
      if(n>2048){
        res.writeHead(413,{"cache-control":"no-store","content-type":"application/json"});
        res.end(JSON.stringify({code:"QA_MAX_BODY",releaseDecision:"NO_GO"}));
        return;
      }
      chunks.push(b);
    }
    let body;
    try{body=JSON.parse(Buffer.concat(chunks).toString("utf8"));}
    catch{
      res.writeHead(400,{"content-type":"application/json","cache-control":"no-store"});
      res.end(JSON.stringify({code:"QA_BAD_JSON",releaseDecision:"NO_GO"}));
      return;
    }
    const out=await adapter.handle({method:req.method??"",path:req.url??"",
      rawHeaders:req.rawHeaders,rawBodyBytes:n,body});
    res.writeHead(out.statusCode,out.headers);
    res.end(JSON.stringify(out.body));
  }catch(e){
    console.log("QA_SERVER_ERROR="+String(e?.message??e).slice(0,140));
    if(!res.headersSent)res.writeHead(503,{
      "content-type":"application/json","cache-control":"no-store"
    });
    res.end(JSON.stringify({code:"QA_INTERNAL_ERROR",releaseDecision:"NO_GO"}));
  }
});
let port=0;
async function send({
  token=goodToken, origin=ORIGIN, csrfToken=csrfOf(token),
  host=HOST, body={}, path=DRAFT_HTTP_ISSUE_PATH, extraHeaders={},
}={}){
  const raw=Buffer.from(JSON.stringify(body));
  const headers={Host:host,Origin:origin,"Content-Type":"application/json",
    "Content-Length":String(raw.length),
    ...(token===null?{}:{Cookie:"internal_session="+token}),
    "X-CST-Owner-CSRF":csrfToken,...extraHeaders};
  return await new Promise((resolve,reject)=>{
    const q=request({
      host:"127.0.0.1",port,method:"POST",path,headers,
    },r=>{
      const parts=[];
      r.on("data",x=>parts.push(x));
      r.once("end",()=>{
        try{resolve({status:r.statusCode,body:JSON.parse(Buffer.concat(parts).toString("utf8"))});}
        catch(e){reject(e);}
      });
      r.once("error",reject);
    });
    q.once("error",reject);
    q.setTimeout(5000,()=>q.destroy(Error("QA_HTTP_TIMEOUT")));
    q.end(raw);
  });
}
async function auditCount(){
  const r=await inspector.query("SELECT count(*)::int AS n FROM qa_issue1947.intent_events");
  return r.rows[0]?.n;
}
let nonce=null;
try{
  await new Promise((resolve,reject)=>{
    server.once("error",reject);server.listen(0,"127.0.0.1",resolve);
  });
  const bind=server.address();
  port=bind.port;
  record("01_loopback_only",bind.address==="127.0.0.1",bind.address);
  const db=await pg.query("SELECT session_user,current_user,current_database(),inet_server_addr() IS NULL AS socket");
  record("02_scram_direct_pg_caller",
    db.rows[0]?.session_user==="qa_issue1947_caller" &&
    db.rows[0]?.current_user==="qa_issue1947_caller" &&
    db.rows[0]?.current_database==="qa_issue1947" &&
    db.rows[0]?.socket===true,
    db.rows[0]?.current_user);
  const rights=await pg.query("SELECT has_table_privilege(current_user,'qa_issue1947.nonces','UPDATE') AS can_update");
  record("03_caller_no_direct_table_update",rights.rows[0]?.can_update===false,rights.rows[0]?.can_update);
  let r=await send({token:null});
  record("04_missing_cookie_401",status(r,401),r.status+":"+r.body?.code);
  r=await send({origin:"https://malicious.invalid"});
  record("05_bad_origin_403",status(r,403),r.status+":"+r.body?.code);
  r=await send({csrfToken:"x".repeat(48)});
  record("06_bad_csrf_403",status(r,403),r.status+":"+r.body?.code);
  r=await send({token:jwt.sign({sub:1001,purpose:"magic_login"},COOKIE_SECRET,
    {algorithm:"HS256",expiresIn:"10m"})});
  record("07_magic_login_token_403",status(r,403),r.status+":"+r.body?.code);
  r=await send({token:jwt.sign({sub:1001,purpose:"password_reset",passwordChangedAt:null},COOKIE_SECRET,
    {algorithm:"HS256",expiresIn:"10m"})});
  record("08_password_reset_token_403",status(r,403),r.status+":"+r.body?.code);
  r=await send({token:jwt.sign({sub:1002},COOKIE_SECRET,{algorithm:"HS256",expiresIn:"10m"})});
  record("09_wrong_owner_subject_403",status(r,403),r.status+":"+r.body?.code);
  ownerRole="manager";r=await send();ownerRole="owner";
  record("10_demoted_owner_403",status(r,403),r.status+":"+r.body?.code);
  recommendation="REVISE";r=await send();recommendation="APPROVED";
  record("11_review_revise_403",status(r,403),r.status+":"+r.body?.code);
  tamperedReview=true;r=await send();tamperedReview=false;
  record("12_changed_review_digest_403",status(r,403),r.status+":"+r.body?.code);
  r=await send({extraHeaders:{Authorization:"Bearer fake-machine-key"}});
  record("13_machine_bearer_header_400",status(r,400),r.status+":"+r.body?.code);
  r=await send({body:{ownerId:1001,approved:true}});
  record("14_browser_owner_approval_400",status(r,400),r.status+":"+r.body?.code);
  const pre=await auditCount();
  record("15_no_early_db_intent",pre===0,pre);
  r=await send();
  if(r.status===202 && typeof r.body?.nonce==="string")nonce=r.body.nonce;
  record("16_issue_http202_real_postgres",status(r,202)&&r.body?.code==="DRAFT_NONCE_ISSUED"&&
    /^[a-f0-9]{48}$/.test(nonce??""),r.status+":"+r.body?.code);
  const body={nonce:nonce??"a".repeat(48),intent:OWNER_ATOMIC_DRAFT_INTENT};
  r=await send({path:DRAFT_HTTP_CONSUME_PATH,body:{nonce:body.nonce,intent:"APPROVE_REAL"}});
  record("17_wrong_approval_intent_400",status(r,400),r.status+":"+r.body?.code);
  recommendation="REVISE";
  r=await send({path:DRAFT_HTTP_CONSUME_PATH,body});recommendation="APPROVED";
  record("18_revoked_review_blocks_consume",status(r,403),r.status+":"+r.body?.code);
  ownerRole="manager";r=await send({path:DRAFT_HTTP_CONSUME_PATH,body});ownerRole="owner";
  record("19_demoted_owner_blocks_consume",status(r,403),r.status+":"+r.body?.code);
  const race=await Promise.all([send({path:DRAFT_HTTP_CONSUME_PATH,body}),
    send({path:DRAFT_HTTP_CONSUME_PATH,body})]);
  record("20_real_pg_atomic_concurrent_one_winner",
    race.filter(x=>status(x,202)&&x.body?.code==="DRAFT_INTENT_CAPTURED").length===1 &&
    race.filter(x=>status(x,403)).length===1,
    race.map(x=>x.status+":"+x.body?.code).join("|"));
  r=await send({path:DRAFT_HTTP_CONSUME_PATH,body});
  record("21_pg_replay_403",status(r,403),r.status+":"+r.body?.code);
  const post=await auditCount();
  record("22_exactly_one_pg_draft_intent",post===1,post);
  const approvals=await inspector.query("SELECT count(*)::int AS n FROM qa_issue1947.intent_events WHERE action<>'DRAFT_INTENT_ONLY'");
  record("23_no_approval_event",approvals.rows[0]?.n===0,approvals.rows[0]?.n);
}finally{
  server.closeAllConnections();
  await new Promise(resolve=>server.close(()=>resolve()));
  await Promise.all([pg.end(),inspector.end()]);
}
const passed=tests.filter(x=>x.pass).length,failed=tests.filter(x=>!x.pass).length;
console.log("CST_DEV_1947_REPRO_23_SUMMARY PASS="+passed+" FAIL="+failed+
  " PG=17_SOCKET_ONLY DB=qa_issue1947 HTTP=127.0.0.1 ONLY_TEST_INTENT=true "+
  "OWNER_APPROVAL=false PROD_DB=false LIVE_DEV_DB=false RELEASE=NO_GO");
if(failed)process.exitCode=2;
