import test from "node:test";
import assert from "node:assert/strict";
import {mkdtempSync,rmSync,chmodSync,readFileSync,writeFileSync,readdirSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {createHash} from "node:crypto";
import {createPhase0PrivateAudit} from "./issue1947_policy_b_phase0_private_file_audit.mjs";
import {
 createPolicyBPhase0BootstrapIntent,PHASE0_PURPOSE,PHASE0_PROJECT,
 PHASE0_SOURCE_SHA,PHASE0_MIGRATION_SHA256,PHASE0_HOST,PHASE0_EXPLICIT_ACTION
} from "./issue1947_policy_b_phase0_bootstrap_intent.mjs";
const NOW=1796600000000;
const goodKey=Buffer.alloc(32,99).toString("base64url");
const auditKey=Buffer.alloc(32,103).toString("base64url");
const TOKEN=["a".repeat(26),"b".repeat(37),"c".repeat(37)].join(".");
const hash=s=>createHash("sha256").update(s).digest("hex");
const dirs=[];
function dir(){
 const d=mkdtempSync(join(tmpdir(),"phase0-cst-private-"));
 chmodSync(d,0o700);dirs.push(d);return d;
}
const payload=(confirmed=NOW)=>({
 purpose:PHASE0_PURPOSE,project:PHASE0_PROJECT,
 sourceSha:PHASE0_SOURCE_SHA,migrationSha256:PHASE0_MIGRATION_SHA256,
 action:PHASE0_EXPLICIT_ACTION,roleState:"NOLOGIN",ownerId:27,
 sessionHash:"a".repeat(64),contextSha256:"b".repeat(64),
 nonceHash:"c".repeat(64),confirmedAtMs:confirmed,expiresAtMs:confirmed+60000
});
const owner=()=>({
 identitySource:"VERIFIED_CST_HUB_GOOGLE_SUPERADMIN",ownerLinked:true,
 ownerId:27,role:"owner",accountType:"internal",status:"active",
 mustChangePassword:false,verifiedAtMs:NOW
});

test("no audit file store without a pre-existing private directory",async()=>{
 await assert.rejects(createPhase0PrivateAudit({
  directory:join(dir(),"missing"),secretBase64url:auditKey,
  clock:()=>NOW
 }));
});
test("different key from Policy B consent is mandatory, rejects malformed key",async()=>{
 const d=dir();
 await assert.rejects(createPhase0PrivateAudit({
  directory:d,secretBase64url:"bad",clock:()=>NOW
 }),/PHASE0_AUDIT_KEY/);
});
test("cannot use relative directory",async()=>{
 await assert.rejects(createPhase0PrivateAudit({
  directory:"relative/path",secretBase64url:auditKey
 }),/PHASE0_AUDIT_CONFIGURATION/);
});
test("one durable write is exclusively created then read back",async()=>{
 const d=dir();
 const s=await createPhase0PrivateAudit({directory:d,
  secretBase64url:auditKey,clock:()=>NOW});
 const p=payload(),digest=hash(JSON.stringify(p));
 const out=await s.recordDurableIntent(p,digest);
 assert.equal(out.stored,true);
 assert.equal(out.exclusiveCreateSynced,true);
 assert.equal(out.purpose,PHASE0_PURPOSE);
 assert.equal(out.payloadSha256,digest);
 const files=readdirSync(d);
 assert.equal(files.length,1);
 assert.equal(files[0],`receipt-${out.receiptId}.json`);
 const v=await s.verifyReceipt(out.receiptId,digest);
 assert.equal(v.verified,true);
 assert.equal(v.canApplySchema,false);
 assert.equal(v.releaseAuthorized,false);
});
test("receipt remains verifiable beyond 2-min challenge but not after 15 minutes",async()=>{
 let time=NOW;
 const d=dir();
 const s=await createPhase0PrivateAudit({directory:d,
  secretBase64url:auditKey,clock:()=>time});
 const p=payload(),digest=hash(JSON.stringify(p));
 const out=await s.recordDurableIntent(p,digest);
 time=NOW+130000;assert.equal((await s.verifyReceipt(out.receiptId,digest)).verified,true);
 time=NOW+900000;assert.equal((await s.verifyReceipt(out.receiptId,digest)).verified,false);
});
test("file contents cannot be tampered without breaking audit MAC",async()=>{
 const d=dir(),s=await createPhase0PrivateAudit({directory:d,
   secretBase64url:auditKey,clock:()=>NOW});
 const p=payload(),digest=hash(JSON.stringify(p));
 const out=await s.recordDurableIntent(p,digest);
 const filename=join(d,`receipt-${out.receiptId}.json`);
 const obj=JSON.parse(readFileSync(filename,"utf8"));
 obj.core.payload.ownerId=99;
 writeFileSync(filename,JSON.stringify(obj));
 assert.equal((await s.verifyReceipt(out.receiptId,digest)).verified,false);
 await assert.rejects(s.claimOneTime(out.receiptId,digest),/PHASE0_AUDIT_/);
});
test("wrong expected digest never passes readback",async()=>{
 const d=dir(),s=await createPhase0PrivateAudit({directory:d,
  secretBase64url:auditKey,clock:()=>NOW});
 const p=payload(),digest=hash(JSON.stringify(p));
 const out=await s.recordDurableIntent(p,digest);
 assert.equal((await s.verifyReceipt(out.receiptId,"d".repeat(64))).verified,false);
 await assert.rejects(s.claimOneTime(out.receiptId,"d".repeat(64)),
  /PHASE0_AUDIT_CLAIM_CONTEXT/);
});
test("one-time claim creates private no-overwrite claim marker",async()=>{
 const d=dir(),s=await createPhase0PrivateAudit({directory:d,
  secretBase64url:auditKey,clock:()=>NOW});
 const p=payload(),digest=hash(JSON.stringify(p));
 const out=await s.recordDurableIntent(p,digest);
 const c=await s.claimOneTime(out.receiptId,digest);
 assert.equal(c.claimed,true);assert.equal(c.canApplySchema,false);
 assert.equal(c.policyBOtpRecorded,false);assert.equal(c.prodAuthorized,false);
 assert.equal(readdirSync(d).length,2);
 await assert.rejects(s.claimOneTime(out.receiptId,digest),/EEXIST/);
 assert.equal(readdirSync(d).length,2);
});
test("parallel claim attempts allow exactly one",async()=>{
 const d=dir(),s=await createPhase0PrivateAudit({directory:d,
  secretBase64url:auditKey,clock:()=>NOW});
 const p=payload(),digest=hash(JSON.stringify(p));
 const out=await s.recordDurableIntent(p,digest);
 const pair=await Promise.allSettled([
  s.claimOneTime(out.receiptId,digest),s.claimOneTime(out.receiptId,digest)
 ]);
 assert.equal(pair.filter(x=>x.status==="fulfilled").length,1);
 assert.equal(pair.filter(x=>x.status==="rejected").length,1);
});
test("wrong project and changed migration hash are denied before writing",async()=>{
 for(const diff of [{project:"PROD"},{migrationSha256:"f".repeat(64)},
  {roleState:"LOGIN"},{action:"PROD_DEPLOY"},{ownerId:0}]){
  const d=dir(),s=await createPhase0PrivateAudit({
   directory:d,secretBase64url:auditKey,clock:()=>NOW});
  const p={...payload(),...diff};
  await assert.rejects(s.recordDurableIntent(p,hash(JSON.stringify(p))),
   /PHASE0_AUDIT_PAYLOAD_SCOPE/);
  assert.equal(readdirSync(d).length,0);
 }
});
test("untrusted added payload keys are rejected, no receipt",async()=>{
 const d=dir(),s=await createPhase0PrivateAudit({
  directory:d,secretBase64url:auditKey,clock:()=>NOW});
 const p={...payload(),allowProd:true};
 await assert.rejects(s.recordDurableIntent(p,hash(JSON.stringify(p))),
  /PHASE0_AUDIT_PAYLOAD_KEYS/);
 assert.equal(readdirSync(d).length,0);
});
test("stale or future confirmation time is denied",async()=>{
 const d=dir(),s=await createPhase0PrivateAudit({
  directory:d,secretBase64url:auditKey,clock:()=>NOW});
 for(const time of [NOW-120001,NOW+30001]){
  const p=payload(time);
  await assert.rejects(s.recordDurableIntent(p,hash(JSON.stringify(p))),
   /PHASE0_AUDIT_PAYLOAD_SCOPE/);
 }
 assert.equal(readdirSync(d).length,0);
});
test("audit missing or wrong receipt filename fails closed",async()=>{
 const d=dir(),s=await createPhase0PrivateAudit({
  directory:d,secretBase64url:auditKey,clock:()=>NOW});
 for(const id of ["../secrets","invalid","0".repeat(40)]){
  assert.equal((await s.verifyReceipt(id,"a".repeat(64))).verified,false);
 }
});
test("full Phase-0 authenticated Owner intent -> private disk receipt -> single claim",async()=>{
 const d=dir();
 const s=await createPhase0PrivateAudit({directory:d,
  secretBase64url:auditKey,clock:()=>NOW});
 const core=createPolicyBPhase0BootstrapIntent({
  secretBase64url:goodKey,clock:()=>NOW,
  verifyHubOwner:async()=>owner(),
  verifyCurrentGithubReview:async()=>true,
  recordDurableIntent:s.recordDurableIntent
 });
 const c=await core.issue({bearerToken:TOKEN,origin:PHASE0_HOST});
 assert.equal(c.code,"PHASE0_CHALLENGE_ISSUED");
 const result=await core.confirm({
  bearerToken:TOKEN,origin:PHASE0_HOST,nonce:c.nonce,csrf:c.csrf,
  contextSha256:c.contextSha256,explicitAction:PHASE0_EXPLICIT_ACTION
 });
 assert.equal(result.code,"PHASE0_AUTHENTICATED_INTENT_RECORDED");
 assert.equal(result.bootstrapIntentRecorded,true);
 assert.equal(result.canApplySchema,false);
 assert.equal((await s.verifyReceipt(result.receiptId,result.payloadSha256)).verified,true);
 assert.equal((await s.claimOneTime(result.receiptId,result.payloadSha256)).claimed,true);
 await assert.rejects(s.claimOneTime(result.receiptId,result.payloadSha256),/EEXIST/);
 assert.equal(result.policyBOtpRecorded,false);
 assert.equal(result.releaseAuthorized,false);
});
test.after(()=>dirs.forEach(d=>rmSync(d,{recursive:true,force:true})));

test("receipt and spent-marker survive reopening private audit store",async()=>{
 const d=dir(),p=payload(),digest=hash(JSON.stringify(p));
 const a=await createPhase0PrivateAudit({directory:d,
  secretBase64url:auditKey,clock:()=>NOW});
 const receipt=await a.recordDurableIntent(p,digest);
 assert.equal((await a.claimOneTime(receipt.receiptId,digest)).claimed,true);
 const restarted=await createPhase0PrivateAudit({directory:d,
  secretBase64url:auditKey,clock:()=>NOW});
 assert.equal((await restarted.verifyReceipt(receipt.receiptId,digest)).verified,true);
 await assert.rejects(restarted.claimOneTime(receipt.receiptId,digest),/EEXIST/);
});
test("wrong audit signing key cannot verify or claim prior receipt",async()=>{
 const d=dir(),p=payload(),digest=hash(JSON.stringify(p));
 const good=await createPhase0PrivateAudit({directory:d,
  secretBase64url:auditKey,clock:()=>NOW});
 const receipt=await good.recordDurableIntent(p,digest);
 const other=await createPhase0PrivateAudit({directory:d,
  secretBase64url:Buffer.alloc(32,104).toString("base64url"),clock:()=>NOW});
 assert.equal((await other.verifyReceipt(receipt.receiptId,digest)).verified,false);
 await assert.rejects(other.claimOneTime(receipt.receiptId,digest),/PHASE0_AUDIT_/);
 assert.equal(readdirSync(d).filter(x=>x.startsWith("claim-")).length,0);
});
