import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { CCR_DOCUMENTED_PROJECT_NAMES } from './candidate/ccrDocumentedProjectNames.js';
import { previewCcrDocumentedProject } from './candidate/aiCoreWorkloadRouterService.js';
// Parse the pinned reference's mapping as inert text only; never load the route.
const source = readFileSync(resolve(import.meta.dirname,'reference.txt'),'utf8');
const match = source.match(/export const CST_CONTINUATION_PROJECTS = \{([\s\S]*?)\} as const;/);
assert.ok(match,'Existing source declaration missing');
const values = new Map([...match[1].matchAll(/^\s*"([a-z-]+)":\s*"([^"]+)",?\s*$/gm)].map(m=>[m[1],m[2]]));
for (const [key, project] of [
  ['ai-task-hub','AI_TASK'], ['ai-core','AI_CORE'], ['sport-center','SPORT_CENTER'],
  ['bizportal','BIZPORTAL'], ['tenant-pos','TENANT'],
]) {
  test('existing documented reference '+key,()=>{
    const alias = values.get(key);
    assert.ok(alias,'Existing mapping missing');
    assert.ok(CCR_DOCUMENTED_PROJECT_NAMES.find(e=>e.project===project)?.aliases.includes(alias));
    const result = previewCcrDocumentedProject('Status '+alias);
    assert.equal(result.project,project);
    assert.equal(result.authorization,'NOT_EVALUATED');
    assert.equal(result.automaticDispatch,false);
    assert.equal(result.continuationVerified,false);
  });
}
test('outside existing CCR scope not promoted to general answer',()=>{
  for (const key of ['fleet-intelligence','wa-gateway','customer-portal']) {
    const alias = values.get(key);
    assert.ok(alias);
    const out = previewCcrDocumentedProject('Status '+alias);
    assert.equal(out.project,'UNKNOWN');
    assert.equal(out.next,'CLARIFY');
  }
});
