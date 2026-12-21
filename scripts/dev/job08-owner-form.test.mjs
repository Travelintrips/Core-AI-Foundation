import { test } from "node:test";
import assert from "node:assert/strict";
import { ownerFormToken, validOwnerForm, ownerApprovalHtml, JOB08_CORE_APPROVAL_PATH, JOB08_HUB_LINK } from "../../artifacts/api-server/src/services/job08OwnerApprovalPage.ts";
import { JOB08_INTENT, exactJob08Scope } from "../../artifacts/api-server/src/services/job08DevOneJobScope.ts";
const job="12345678-1234-4234-9234-123456789abc", sha="a".repeat(40), secret="s".repeat(32);
test("new Owner form is exact session/job/SHA bound and rejects injected fields",()=>{
 const csrf=ownerFormToken(secret,"session",job,sha);
 const body={jobId:job,intent:JOB08_INTENT,csrf};
 assert.equal(validOwnerForm(body,job,csrf),true);
 for(const bad of [{...body,ownerApprovalRef:"x"},{...body,csrf:["x"]},{...body,intent:"dispatch"},{...body,jobId:"195"},{...body,csrf:ownerFormToken(secret,"other",job,sha)}]) assert.equal(validOwnerForm(bad,job,csrf),false);
 assert.notEqual(csrf,ownerFormToken(secret,"session",job,"b".repeat(40)));
});
test("mobile form is same-origin and does not serialize raw session/Hub approval reference",()=>{
 const html=ownerApprovalHtml("approve",job,ownerFormToken(secret,"raw-session",job,sha));
 assert.ok(html.includes(JOB08_CORE_APPROVAL_PATH)); assert.ok(html.includes(JOB08_HUB_LINK));
 assert.ok(!html.includes("raw-session")&&!html.includes("ownerApprovalRef")&&!html.includes("<script"));
 assert.ok(!ownerApprovalHtml("committed").includes('type="submit"'));
 assert.ok(!ownerApprovalHtml("hold").includes('type="submit"'));
 assert.throws(()=>ownerApprovalHtml("approve",'<script>',"c".repeat(64)));
});

test("Core isolated admission expires and fails closed without explicit global production-worker OFF",()=>{
 const project="xssrfshdrtdfupgqwfdw", now=Date.now(), expiry=new Date(now+600000).toISOString(), url="postgresql://aicore_dev_runtime."+project+":fixture@aws-1-ap-southeast-2.pooler.supabase.com:6543/postgres";
 const env={APP_ENV:"development",NODE_ENV:"development",JOB08_CORE_ADMISSION_ENABLED:"true",JOB08_CORE_ACTIVATION_EXPIRES_AT:expiry,AI_DEV_SAFE_WORKERS_ENABLED:"false",AI_DISPATCHER_ENABLED:"false",AI_PRODUCTION_WORKERS_ALLOWED:"false",B00106_REVIEWER_ISSUANCE_ENABLED:"false",SUPABASE_URL_DEV:"https://"+project+".supabase.co",JOB08_CORE_EXPECTED_JOB_ID:job,JOB08_CORE_REVIEWED_SHA:sha};
 assert.ok(exactJob08Scope(env,sha,"dev.cstlogistic.co.id",url,now));
 for(const patch of [{JOB08_CORE_ACTIVATION_EXPIRES_AT:undefined},{JOB08_CORE_ACTIVATION_EXPIRES_AT:new Date(now).toISOString()},{JOB08_CORE_ACTIVATION_EXPIRES_AT:new Date(now+900001).toISOString()},{AI_PRODUCTION_WORKERS_ALLOWED:"true"}])
 assert.equal(exactJob08Scope({...env,...patch},sha,"dev.cstlogistic.co.id",url,now),null);
});
