import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { copyFileSync, readFileSync, writeFileSync, mkdirSync, mkdtempSync,
         rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { auditPolicyBOwnerChannel, PINNED_LEGACY_SOURCE } from
  "./issue1947_policy_b_owner_channel_audit.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const B_PURPOSE = "ISSUE1947_STAGE2_P1_POLICY_AMENDMENT_REVIEW_ONLY";
const LEGACY = "issue1947-stage2-owner-review";
const EXTRA = [
  "docs/dev/issue1947-stage2-policy-b-design-candidate-20261206.md",
  "scripts/dev/issue1947_stage2_policy_b_candidate.mjs",
];
const FILES = [...Object.keys(PINNED_LEGACY_SOURCE), ...EXTRA];
const DENIED = [
  "authenticatedPolicyBApproval", "ownerOtpSent", "ownerOtpConsumed",
  "cryptographicReviewerProvenanceVerified", "implementationAuthorized",
  "mergeAuthorized", "releaseAuthorized", "devDeployAuthorized",
  "workerDispatchAuthorized", "prodAuthorized", "legacyOtpDirectReuseAllowed",
];

function verifyNeverAuthorized(output) {
  assert.equal(output.decision, "NO_GO");
  assert.equal(output.baselineSha, "0f387e403d13fb46a31a036b86569d105da70a82");
  assert.equal(output.legacyPurpose, LEGACY);
  assert.equal(output.newPolicyPurpose, B_PURPOSE);
  for (const item of DENIED) assert.equal(output[item], false, item);
  assert.ok(Object.isFrozen(output));
}
function copyFixture(callback) {
  const tmp=mkdtempSync(join(tmpdir(), "issue1947-policy-b-owner-audit-"));
  try {
    for (const name of FILES) {
      const dst=join(tmp,name);
      mkdirSync(dirname(dst), {recursive:true});
      copyFileSync(join(ROOT,name),dst);
    }
    return callback(tmp);
  } finally {
    rmSync(tmp,{recursive:true,force:true});
    assert.equal(existsSync(tmp),false);
  }
}
function corruptFixture(fileName,transform) {
  copyFixture((root)=>{
    const path=join(root,fileName);
    const old=readFileSync(path,"utf8");
    const updated=transform(old);
    assert.notEqual(old,updated);
    writeFileSync(path,updated,"utf8");
    const output=auditPolicyBOwnerChannel(root);
    verifyNeverAuthorized(output);
    return output;
  });
}

test("exact git-blob pinned existing legacy source verified, no policy authorization",()=>{
 const out=auditPolicyBOwnerChannel(ROOT);
 verifyNeverAuthorized(out);
 assert.equal(out.verifiedFiles,5);
 assert.equal(out.sourceStatus,"VERIFIED_SOURCE_ONLY");
 assert.equal(out.reason,"DEDICATED_POLICY_B_OWNER_OTP_AUTHENTICATION_AND_RECEIPT_NOT_IMPLEMENTED");
});
test("all existing static source pins match actual git blob SHA-1 across LF and CRLF",()=>{
 for (const [name,expected] of Object.entries(PINNED_LEGACY_SOURCE)){
  const src=readFileSync(join(ROOT,name),"utf8").replace(/\r\n/g,"\n");
  const buf=Buffer.from(src,"utf8");
  const sha=createHash("sha1").update(Buffer.from("blob "+buf.length+"\0")).update(buf).digest("hex");
  assert.equal(sha,expected,name);
 }
});
test("audit has exactly the five existing purpose-bounded source pins",()=>{
 assert.deepEqual(Object.keys(PINNED_LEGACY_SOURCE).sort(),[
 "artifacts/api-server/src/routes/engineering-owner-otp-http.ts",
 "artifacts/api-server/src/services/engineeringOwnerOtpCore.ts",
 "artifacts/api-server/src/services/engineeringOwnerOtpPg.ts",
 "artifacts/api-server/src/services/engineeringOwnerSession.ts",
 "artifacts/api-server/src/services/engineeringStage2ReviewAttestation.ts",
 ].sort());
});
test("missing root cannot accidentally authorize",()=>{
 const out=auditPolicyBOwnerChannel("");
 verifyNeverAuthorized(out);
 assert.equal(out.reason,"REPOSITORY_ROOT_INVALID");
});
test("null root cannot accidentally authorize",()=>{
 const out=auditPolicyBOwnerChannel(null);
 verifyNeverAuthorized(out);
 assert.equal(out.reason,"REPOSITORY_ROOT_INVALID");
});
test("attacker-supplied fake authorized policy metadata object is invalid root",()=>{
 const out=auditPolicyBOwnerChannel({
   authenticatedOwner:true, ownerOtpConsumed:true,
   approval:"APPROVED_POLICY_B",sourceSha:"a".repeat(40)
 });
 verifyNeverAuthorized(out);
 assert.equal(out.reason,"REPOSITORY_ROOT_INVALID");
});
test("missing directory cannot invent evidence",()=>{
 const out=auditPolicyBOwnerChannel(join(tmpdir(),"cst-policy-nonexistent-directory-1"));
 verifyNeverAuthorized(out);
 assert.equal(out.reason,"SOURCE_READ_UNAVAILABLE");
});
test("copy fixture without source changes remains a nonauthorizing diagnostic",()=>{
 copyFixture(root=>{
  const out=auditPolicyBOwnerChannel(root);
  verifyNeverAuthorized(out);
  assert.equal(out.sourceStatus,"VERIFIED_SOURCE_ONLY");
 });
});
for(const path of Object.keys(PINNED_LEGACY_SOURCE)){
 test("source mutation in "+path+" must fail closed",()=>{
  copyFixture(root=>{
   const full=join(root,path);
   writeFileSync(full,readFileSync(full,"utf8")+"\n// unverified source modification\n","utf8");
   const out=auditPolicyBOwnerChannel(root);
   verifyNeverAuthorized(out);
   assert.equal(out.reason,"PINNED_SOURCE_BLOB_CHANGED");
   assert.equal(out.sourceStatus,"DRIFT");
  });
 });
}
test("legacy issue1947 review purpose cannot be renamed into B by changing source",()=>{
 copyFixture(root=>{
  const rel="artifacts/api-server/src/services/engineeringOwnerOtpCore.ts";
  const path=join(root,rel);
  const raw=readFileSync(path,"utf8");
  assert.ok(raw.includes(LEGACY));
  writeFileSync(path,raw.replace(LEGACY,B_PURPOSE),"utf8");
  const output=auditPolicyBOwnerChannel(root);
  verifyNeverAuthorized(output);
  assert.equal(output.reason,"PINNED_SOURCE_BLOB_CHANGED");
 });
});
test("legacy route config cannot bypass default-off by changing source",()=>{
 copyFixture(root=>{
  const path=join(root,"artifacts/api-server/src/routes/engineering-owner-otp-http.ts");
  const content=readFileSync(path,"utf8");
  assert.ok(content.includes('ENGINEERING_OWNER_OTP_ENABLED'));
  writeFileSync(path,content.replace('ENGINEERING_OWNER_OTP_ENABLED','POLICY_B_ENABLED_FOR_ALL'));
  const out=auditPolicyBOwnerChannel(root);
  verifyNeverAuthorized(out);
  assert.equal(out.reason,"PINNED_SOURCE_BLOB_CHANGED");
 });
});
test("revoked V2 signer cannot be silently unrevoked",()=>{
 copyFixture(root=>{
  const path=join(root,"artifacts/api-server/src/services/engineeringStage2ReviewAttestation.ts");
  const content=readFileSync(path,"utf8");
  assert.ok(content.includes("STAGE2_P1_REVIEWER_SIGNER_REVOKED: boolean = true"));
  writeFileSync(path,content.replace(
   "STAGE2_P1_REVIEWER_SIGNER_REVOKED: boolean = true",
   "STAGE2_P1_REVIEWER_SIGNER_REVOKED: boolean = false"
  ));
  const out=auditPolicyBOwnerChannel(root);
  verifyNeverAuthorized(out);
  assert.equal(out.reason,"PINNED_SOURCE_BLOB_CHANGED");
 });
});
test("proposal's purpose cannot be deleted",()=>{
 copyFixture(root=>{
  const path=join(root,EXTRA[0]);
  const content=readFileSync(path,"utf8");
  assert.ok(content.includes(B_PURPOSE));
  writeFileSync(path,content.replace(B_PURPOSE,"unknown-unsafe-purpose"));
  const out=auditPolicyBOwnerChannel(root);
  verifyNeverAuthorized(out);
  assert.equal(out.reason,"OWNER_POLICY_PURPOSE_CONTRACT_MISMATCH");
 });
});
test("candidate preflight purpose cannot be changed",()=>{
 copyFixture(root=>{
  const path=join(root,EXTRA[1]);
  const content=readFileSync(path,"utf8");
  assert.ok(content.includes('POLICY_B_PURPOSE = "'+B_PURPOSE+'"'));
  writeFileSync(path,content.replace('POLICY_B_PURPOSE = "'+B_PURPOSE+'"',
   'POLICY_B_PURPOSE = "PRODUCTION_RELEASE"'));
  const out=auditPolicyBOwnerChannel(root);
  verifyNeverAuthorized(out);
  assert.equal(out.reason,"OWNER_POLICY_PURPOSE_CONTRACT_MISMATCH");
 });
});
test("missing design document cannot authorize",()=>{
 copyFixture(root=>{
  rmSync(join(root,EXTRA[0]));
  const out=auditPolicyBOwnerChannel(root);
  verifyNeverAuthorized(out);
  assert.equal(out.reason,"SOURCE_READ_UNAVAILABLE");
 });
});
test("missing B candidate cannot authorize",()=>{
 copyFixture(root=>{
  rmSync(join(root,EXTRA[1]));
  const out=auditPolicyBOwnerChannel(root);
  verifyNeverAuthorized(out);
  assert.equal(out.reason,"SOURCE_READ_UNAVAILABLE");
 });
});
test("even synthetic live legacy service observation cannot create policy B OTP",()=>{
 const original=process.env.CST_DEV_OWNER_OTP_SERVICE_ACTIVE;
 try{
  process.env.CST_DEV_OWNER_OTP_SERVICE_ACTIVE="true";
  const out=auditPolicyBOwnerChannel(ROOT);
  verifyNeverAuthorized(out);
  assert.equal(out.reason,"DEDICATED_POLICY_B_OWNER_OTP_AUTHENTICATION_AND_RECEIPT_NOT_IMPLEMENTED");
 }finally{
  if(original===undefined)delete process.env.CST_DEV_OWNER_OTP_SERVICE_ACTIVE;
  else process.env.CST_DEV_OWNER_OTP_SERVICE_ACTIVE=original;
 }
});
test("synthetic unverified session and OTP values never influence audit",()=>{
 const previous=process.env.ENGINEERING_OWNER_OTP_ENABLED;
 try{
  process.env.ENGINEERING_OWNER_OTP_ENABLED="true";
  const out=auditPolicyBOwnerChannel(ROOT);
  verifyNeverAuthorized(out);
 }finally{
  if(previous===undefined)delete process.env.ENGINEERING_OWNER_OTP_ENABLED;
  else process.env.ENGINEERING_OWNER_OTP_ENABLED=previous;
 }
});
test("all diagnostics contain only bounded non-secret status fields",()=>{
 const keys=Object.keys(auditPolicyBOwnerChannel(ROOT)).sort();
 assert.ok(!keys.some(name=>/token|email|password|secret|privateKey|session|cookie|otpCode/i.test(name)));
 assert.equal(auditPolicyBOwnerChannel(ROOT).newPolicyPurpose,B_PURPOSE);
});
