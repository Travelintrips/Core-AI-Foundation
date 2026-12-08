import test from "node:test";
import assert from "node:assert/strict";
import {randomBytes,createHash,createHmac} from "node:crypto";
import {mkdtemp,rm,readdir,readFile,writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {createPhase0CutoverIntent,CUTOVER_ORIGIN,CUTOVER_ACTION} from
  "./issue1947_phase0_cutover_intent.mjs";
import {createPhase0CutoverPrivateStore} from
  "./issue1947_phase0_cutover_private_store.mjs";
const sha=x=>createHash("sha256").update(x,"utf8").digest("hex");
const auditKey=randomBytes(32).toString("base64url");
const receiptKey=randomBytes(32).toString("base64url");
const tok="a".repeat(40)+"."+"b".repeat(40)+"."+"c".repeat(40);
const owner={identitySource:"VERIFIED_CST_HUB_GOOGLE_SUPERADMIN",
  ownerLinked:true,role:"owner",accountType:"internal",status:"active",
  mustChangePassword:false,ownerId:27,email:"owner@example.test"};
const input=(patch={})=>({token:tok,origin:CUTOVER_ORIGIN,
  csrf:sha("CST_DEV_PHASE0_CUTOVER_CSRF_V1:"+tok),
  explicitAction:CUTOVER_ACTION,...patch});
const digest=sha("STAGED_RUNTIME_ONLY");
async function setup() {
  const dir=await mkdtemp(join(tmpdir(),"cst-phase0-cutover-"));
  let now=1796730000000,mail=null,enabled=true;
  const store=await createPhase0CutoverPrivateStore({
    directory:dir,secretBase64url:auditKey,
    receiptSecretBase64url:receiptKey,clock:()=>now});
  const core=createPhase0CutoverIntent({
    enabled:true,secretBase64url:receiptKey,expectedOwnerId:27,
    buildDigestSha256:digest,clock:()=>now,
    verifyHubOwner:async()=>({...owner,verifiedAtMs:now}),
    verifyCurrentGithubReview:async()=>enabled,
    store,sendOtp:async(email,otp,scope)=>{
      mail={email,otp,scope};return {ok:true};
    }
  });
  return {dir,store,core,mail:()=>mail,tick:n=>{now+=n},
    revoke:()=>{enabled=false},
    cleanup:()=>rm(dir,{recursive:true,force:true})};
}
test("real durable private file challenge, OTP and readback record only intent",async()=>{
  const x=await setup();try{
    const a=await x.core.issue(input());
    assert.equal(a.code,"CUTOVER_OTP_SENT");
    const b=await x.core.confirm(input({challengeId:a.challengeId,otp:x.mail().otp}));
    assert.equal(b.code,"CUTOVER_INTENT_RECORDED");
    assert.equal(b.cutoverIntentRecorded,true);
    for(const k of ["releaseAuthorized","schemaAuthorized","loginRoleAuthorized",
      "prodAuthorized","workerDispatchAuthorized","devRuntimeActivated"])
      assert.equal(b[k],false,k);
    const files=await readdir(x.dir);
    assert.equal(files.filter(f=>f.startsWith("challenge-")).length,1);
    assert.equal(files.filter(f=>f.startsWith("sent-")).length,1);
    assert.equal(files.filter(f=>f.startsWith("claim-")).length,1);
    assert.equal(files.filter(f=>f.startsWith("receipt-")).length,1);
    const contents=(await Promise.all(files.map(f=>readFile(join(x.dir,f),"utf8")))).join("\n");
    assert.equal(contents.includes(tok),false);
    assert.equal(contents.includes(x.mail().otp),false);
    assert.equal(contents.includes(owner.email),false);
  }finally{await x.cleanup()}
});
test("replayed real file receipt OTP refused after durable claim",async()=>{
  const x=await setup();try{
    const a=await x.core.issue(input()),c=input({challengeId:a.challengeId,otp:x.mail().otp});
    assert.equal((await x.core.confirm(c)).code,"CUTOVER_INTENT_RECORDED");
    assert.equal((await x.core.confirm(c)).code,"CUTOVER_OTP_OR_RECEIPT_DENIED");
  }finally{await x.cleanup()}
});
test("wrong OTP burns only one challenge even across concurrent confirmations",async()=>{
  const x=await setup();try{
    const a=await x.core.issue(input());
    const bad={...input(),challengeId:a.challengeId,otp:x.mail().otp==="11111111"?"22222222":"11111111"};
    assert.equal((await x.core.confirm(bad)).code,"CUTOVER_OTP_OR_RECEIPT_DENIED");
    assert.equal((await x.core.confirm(input({challengeId:a.challengeId,otp:x.mail().otp}))).code,
      "CUTOVER_OTP_OR_RECEIPT_DENIED");
  }finally{await x.cleanup()}
});
test("two simultaneous correct confirmations cannot both succeed",async()=>{
  const x=await setup();try{
    const a=await x.core.issue(input()),c=input({challengeId:a.challengeId,otp:x.mail().otp});
    const r=await Promise.all([x.core.confirm(c),x.core.confirm(c)]);
    assert.equal(r.filter(z=>z.code==="CUTOVER_INTENT_RECORDED").length,1);
    assert.equal(r.filter(z=>z.code==="CUTOVER_OTP_OR_RECEIPT_DENIED").length,1);
  }finally{await x.cleanup()}
});
test("expired private challenge rejects correct code and does not create receipt",async()=>{
  const x=await setup();try{
    const a=await x.core.issue(input());x.tick(300_001);
    assert.equal((await x.core.confirm(input({challengeId:a.challengeId,otp:x.mail().otp}))).code,
      "CUTOVER_OTP_OR_RECEIPT_DENIED");
    assert.equal((await readdir(x.dir)).filter(f=>f.startsWith("receipt-")).length,0);
  }finally{await x.cleanup()}
});
test("tampered stored challenge refuses consent",async()=>{
  const x=await setup();try{
    const a=await x.core.issue(input());
    const p=join(x.dir,"challenge-"+a.challengeId+".json");
    const doc=JSON.parse(await readFile(p,"utf8"));
    doc.row.ownerId=123;await writeFile(p,JSON.stringify(doc)+"\n");
    assert.equal((await x.core.confirm(input({challengeId:a.challengeId,otp:x.mail().otp}))).code,
      "CUTOVER_OTP_OR_RECEIPT_DENIED");
  }finally{await x.cleanup()}
});
test("tampered on-disk receipt readback cannot become release intent",async()=>{
  const x=await setup();try{
    const a=await x.core.issue(input());
    // First prove a REAL readback succeeds; then tamper disk and verify denial.
    const good=await x.core.confirm(input({challengeId:a.challengeId,otp:x.mail().otp}));
    assert.equal(good.code,"CUTOVER_INTENT_RECORDED");
    const persisted=JSON.parse(await readFile(join(x.dir,"challenge-"+a.challengeId+".json"),"utf8"));
    const {expiresAtMs,...check}=persisted.row;
    assert.equal((await x.store.receiptReadback(check)).code,"RECORDED");
    const p=join(x.dir,"receipt-"+a.challengeId+".json");
    const doc=JSON.parse(await readFile(p,"utf8"));
    doc.receipt.receiptSha256="0".repeat(64);await writeFile(p,JSON.stringify(doc)+"\n");
    assert.equal((await x.store.receiptReadback(check)).code,"CONTEXT_MISMATCH");
  }finally{await x.cleanup()}
});
test("revoked GitHub review prevents writing a file challenge",async()=>{
  const x=await setup();try{
    x.revoke();
    assert.equal((await x.core.issue(input())).code,"CUTOVER_CURRENT_REVIEW_REQUIRED");
    assert.equal((await readdir(x.dir)).length,0);
  }finally{await x.cleanup()}
});
test("invalid store root must not be auto-created",async()=>{
  const p=join(tmpdir(),"does-not-exist-issue1947-"+randomBytes(8).toString("hex"));
  await assert.rejects(createPhase0CutoverPrivateStore({
    directory:p,secretBase64url:auditKey,
    receiptSecretBase64url:receiptKey}),/ENOENT|CUTOVER_PRIVATE_STORE_UNAVAILABLE/);
});

test("durable receipt readback expires after 15 minutes and cannot be reused",async()=>{
  const x=await setup();try{
    const a=await x.core.issue(input());
    assert.equal((await x.core.confirm(input({challengeId:a.challengeId,otp:x.mail().otp}))).code,
      "CUTOVER_INTENT_RECORDED");
    const persisted=JSON.parse(await readFile(join(x.dir,"challenge-"+a.challengeId+".json"),"utf8"));
    const {expiresAtMs,...check}=persisted.row;
    assert.equal((await x.store.receiptReadback(check)).code,"RECORDED");
    x.tick(900_001);
    assert.equal((await x.store.receiptReadback(check)).code,"CONTEXT_MISMATCH");
  }finally{await x.cleanup()}
});

test("separate receipt signing key is required and cannot be audit key",async()=>{
  const dir=await mkdtemp(join(tmpdir(),"cst-phase0-keys-"));
  try {
    for(const args of [
      {directory:dir,secretBase64url:auditKey},
      {directory:dir,secretBase64url:auditKey,receiptSecretBase64url:auditKey},
      {directory:dir,secretBase64url:auditKey,receiptSecretBase64url:""},
      {directory:dir,secretBase64url:auditKey,receiptSecretBase64url:"x".repeat(43)},
    ]){
      await assert.rejects(createPhase0CutoverPrivateStore(args),
        /CUTOVER_PRIVATE_STORE_UNAVAILABLE/);
    }
  }finally{await rm(dir,{recursive:true,force:true})}
});
test("real file receipt MAC uses distinct intent key, never audit key",async()=>{
  const x=await setup();
  try {
    const issued=await x.core.issue(input());
    assert.equal(issued.code,"CUTOVER_OTP_SENT");
    const confirmed=await x.core.confirm(input({
      challengeId:issued.challengeId,otp:x.mail().otp
    }));
    assert.equal(confirmed.code,"CUTOVER_INTENT_RECORDED");
    const doc=JSON.parse(await readFile(
      join(x.dir,"receipt-"+issued.challengeId+".json"),"utf8"));
    const values=[
      "CST_DEV_PHASE0_CUTOVER_RECEIPT_V1",doc.row.challengeId,
      doc.row.ownerId,doc.row.purpose,doc.row.sourceSha,
      doc.row.buildDigestSha256,doc.row.contextSha256,
      doc.row.sessionSha256,doc.row.emailHmac,
      doc.receipt.receiptId,doc.receipt.receiptSha256
    ];
    const sign=(secret)=>createHmac("sha256",Buffer.from(secret,"base64url"))
      .update(JSON.stringify(values),"utf8").digest("hex");
    assert.equal(doc.receipt.receiptMacSha256,sign(receiptKey));
    assert.notEqual(doc.receipt.receiptMacSha256,sign(auditKey));
    assert.equal(confirmed.releaseAuthorized,false);
    assert.equal(confirmed.workerDispatchAuthorized,false);
    assert.equal(confirmed.prodAuthorized,false);
  }finally{await x.cleanup()}
});
