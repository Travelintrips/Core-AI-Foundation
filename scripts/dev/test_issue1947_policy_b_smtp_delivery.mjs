import test from "node:test";
import assert from "node:assert/strict";
import {
 createStage2PolicyBOtpMailPort
} from "../../artifacts/api-server/src/services/engineeringStage2PolicyBOtpMailPort.ts";
import {
 POLICY_B_PURPOSE,POLICY_B_PROPOSAL_SHA256,POLICY_B_RISK_NOTICE
} from "../../artifacts/api-server/src/services/engineeringStage2PolicyBOwnerConsentCore.ts";

const ADDRESS="owner@example.test",OTP="12345678";
const safeScope=()=>({
 purpose:POLICY_B_PURPOSE,
 decision:"ACCEPT_REDUCED_REVIEWER_PROVENANCE",
 proposalSha256:POLICY_B_PROPOSAL_SHA256,
 riskNotice:POLICY_B_RISK_NOTICE
});
function setup(opts={}){
 const messages=[];
 const sender=async(message)=>{
  messages.push(message);
  if(opts.failDelivery) return {ok:false};
  if(opts.throwDelivery)throw Error("mock SMTP error with private data");
  return {ok:true};
 };
 return {messages,create:()=>createStage2PolicyBOtpMailPort({
  enabled:opts.enabled??true,
  pinnedOwnerEmail:opts.address??ADDRESS,
  existingDelivery:opts.invalidDelivery?null:sender
 })};
}
test("one purpose-scoped email via existing sender contains OTP, no merge or deploy claims",async()=>{
 const x=setup(),p=x.create();
 assert.deepEqual(await p.sendOtp(ADDRESS,OTP,safeScope()),{ok:true});
 assert.equal(x.messages.length,1);
 const m=x.messages[0];
 assert.equal(m.to,ADDRESS);
 assert.ok(m.subject.includes("Policy B"));
 assert.ok(m.text.includes(OTP));
 assert.ok(m.text.includes(POLICY_B_PURPOSE));
 assert.ok(m.text.includes(POLICY_B_PROPOSAL_SHA256));
 assert.match(m.text,/TIDAK mengizinkan merge, deploy/);
 assert.ok(m.html.includes(OTP));
 assert.deepEqual(Object.keys(p),["sendOtp"]);
});
test("lowercase canonical email compares correctly",async()=>{
 const x=setup(),p=x.create();
 assert.deepEqual(await p.sendOtp("OWNER@example.test",OTP,safeScope()),{ok:true});
 assert.equal(x.messages.length,1);
});
function refuse(name,email,code,scope){
 test(name,async()=>{
  const x=setup(),p=x.create();
  assert.deepEqual(await p.sendOtp(email,code,scope()),{ok:false});
  assert.equal(x.messages.length,0);
 });
}
refuse("other recipient denied","other@example.test",OTP,safeScope);
refuse("header injection CRLF denied","owner@example.test\r\nBcc: attacker@example.test",OTP,safeScope);
refuse("invalid recipient including HTML denied","owner@example.test<attacker>",OTP,safeScope);
refuse("short OTP denied",ADDRESS,"12345",safeScope);
refuse("non-digit OTP denied",ADDRESS,"a2345678",safeScope);
refuse("long OTP denied",ADDRESS,"123456789",safeScope);
refuse("missing scope denied",ADDRESS,OTP,()=>null);
refuse("wrong purpose denied",ADDRESS,OTP,()=>({...safeScope(),purpose:"PROD_RELEASE"}));
refuse("legacy OTP scope denied",ADDRESS,OTP,()=>({...safeScope(),purpose:"issue1947-stage2-owner-review"}));
refuse("wrong digest denied",ADDRESS,OTP,()=>({...safeScope(),proposalSha256:"a".repeat(64)}));
refuse("wrong risk notice denied",ADDRESS,OTP,()=>({...safeScope(),riskNotice:"I approve deployment"}));
refuse("unknown decision denied",ADDRESS,OTP,()=>({...safeScope(),decision:"DEPLOY_NOW"}));
test("disabled until separate DEV policy bootstrap",()=>{
 const x=setup({enabled:false});
 assert.throws(()=>x.create(),/TRUST_BOUNDARY_REQUIRED/);
 assert.equal(x.messages.length,0);
});
test("invalid pinned Owner email denied before sender creation",()=>{
 const x=setup({address:"not-an-email"});
 assert.throws(()=>x.create(),/TRUST_BOUNDARY_REQUIRED/);
 assert.equal(x.messages.length,0);
});
test("missing existing standalone sender denied",()=>{
 const x=setup({invalidDelivery:true});
 assert.throws(()=>x.create(),/TRUST_BOUNDARY_REQUIRED/);
 assert.equal(x.messages.length,0);
});
test("SMTP rejection does not report code, email, or secrets to caller",async()=>{
 const x=setup({failDelivery:true});
 assert.deepEqual(await x.create().sendOtp(ADDRESS,OTP,safeScope()),{ok:false});
 assert.equal(x.messages.length,1);
});
test("SMTP exceptions are swallowed with fixed failure envelope",async()=>{
 const x=setup({throwDelivery:true});
 assert.deepEqual(await x.create().sendOtp(ADDRESS,OTP,safeScope()),{ok:false});
 assert.equal(x.messages.length,1);
});
test("sender cannot issue approval, mail port only delivers",()=>{
 const port=setup().create();
 for(const name of ["approve","confirm","deploy","merge","createSession","sendEmailRaw"])
  assert.equal(port[name],undefined);
});
