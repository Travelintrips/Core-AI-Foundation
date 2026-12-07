import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const sql=readFileSync(new URL("../migrations/20261201_dev_b00103_restrictive_guard_one_event.sql",import.meta.url),"utf8");

test("existing restrictive guard is pinned and original expressions preserved",()=>{
 assert.match(sql,/dev_dell_bound_commands_guard_20261020/);
 assert.equal((sql.match(/3c55b70816ae1d0faa48b7fce7dbf5b287594cc0f8714535490c9517f612e27c/g)||[]).length,2);
 assert.match(sql,/625fa8104d881e1e837671121aeca062e1166c6b7a69dd4bcf8d577908dab89d/);
 assert.match(sql,/polpermissive IS DISTINCT FROM false/);
 assert.match(sql,/polcmd <> '\*'/);
 assert.match(sql,/ALTER POLICY dev_dell_bound_commands_guard_20261020[\s\S]+USING \(\(%s\) OR \(%s\)\)[\s\S]+WITH CHECK \(\(%s\) OR \(%s\)\)/);
 assert.match(sql,/prior_using, narrow_select, prior_check, narrow_select/);
});

test("response insert/select/update bound to exactly one source event, owner and worker",()=>{
 assert.equal((sql.match(/CREATE POLICY dev_b00103_exact_response_/g)||[]).length,3);
 assert.equal((sql.match(/TO aicore_dev_runtime/g)||[]).length,3);
 assert.equal((sql.match(/dev-chatgpt-wake:4ecec1243b0748b1a627fd6ca7d2291fdcf097d934853886b67d7ee930366358/g)||[]).length,6);
 assert.equal((sql.match(/ac157495d33cc498fe033832c9ce9a146afbdd6d29e196b7ec2c941109a87ce9/g)||[]).length,5);
 assert.match(sql,/37550c80-4c24-4a11-9854-149e65a4fecb/);
 assert.match(sql,/AI_CORE_WAKE/);
 assert.match(sql,/B001-03/);
 assert.match(sql,/AND cmd\.metadata_json->>'assignedClientId'='openclaw-dell-chatgpt-wake-dev'/);
});

test("no blanket permissions, PROD, guard removal or invented receiver ACK",()=>{
 assert.doesNotMatch(sql,/\b(?:GRANT|REVOKE|BYPASSRLS|DROP POLICY|DISABLE ROW LEVEL SECURITY)\b/i);
 assert.doesNotMatch(sql,/TO\s+(?:PUBLIC|anon|authenticated|service_role)\b/i);
 assert.doesNotMatch(sql,/\b(?:UPDATE|INSERT INTO)\s+(?:public\.)?autonomous_batch_jobs\b/i);
 assert.doesNotMatch(sql,/CALLBACK_ACK|final_ack_verified\s*=\s*true/i);
 assert.match(sql,/END;\s*\$b00103_guard\$;/);
});
