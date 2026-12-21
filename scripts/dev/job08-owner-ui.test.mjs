import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
const code=readFileSync(new URL('../../artifacts/ai-platform/src/pages/job08-owner-admission.tsx',import.meta.url),'utf8');
test('Core owner page authenticates same-origin exact admission and does not retry',()=>{
 assert.ok(code.includes('dev.cstlogistic.co.id'));
 assert.ok(code.includes('user?.role === "owner"'));
 assert.ok(code.includes('user.accountType === "internal"'));
 assert.ok(code.includes('credentials:"same-origin"'));
 assert.ok(code.includes('ADMIT_EXACTLY_ONE_JOB08_DEV_NO_MODEL'));
 assert.ok(code.includes('setSubmitted(true)'));
 assert.ok(code.includes('setApprovalRef("")'));
 assert.ok(!code.includes('localStorage')&&!code.includes('sessionStorage'));
});
