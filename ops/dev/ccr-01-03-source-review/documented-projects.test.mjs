import test from 'node:test';
import assert from 'node:assert/strict';
import { previewCcrDocumentedProject } from './candidate/aiCoreWorkloadRouterService.js';
import { CCR_DOCUMENTED_PROJECT_NAMES } from './candidate/ccrDocumentedProjectNames.js';
const checks = [
  ['Status AI Task','AI_TASK'],
  ['Status AI-Task-Hub','AI_TASK'],
  ['Status Core AI','AI_CORE'],
  ['Status AI Core','AI_CORE'],
  ['Status Core-AI-Foundation','AI_CORE'],
  ['Status Sport Center','SPORT_CENTER'],
  ['Status Sport-Center-Admin','SPORT_CENTER'],
  ['Status BizPortal','BIZPORTAL'],
  ['Status CST-BIZPORTAL','BIZPORTAL'],
  ['Status Tenant POS','TENANT'],
  ['What is Tenant POS?','TENANT'],
  ['Status Tenant','UNKNOWN'],
  ['Status Tenanting','UNKNOWN'],
  ['Status AI Task dan Core AI','MULTI_PROJECT'],
  ['Status Customer Portal','UNKNOWN'],
  ['Apa itu konsep umum?','GENERAL'],
  ['Status Fleet','UNKNOWN'],
  ['Status WA Gateway','UNKNOWN'],
  ['Status OpenClaw','UNKNOWN'],
  ['Apa itu Customer Portal?','UNKNOWN'],
  ['What is Fleet?','UNKNOWN'],
  ['Apa itu WA Gateway?','UNKNOWN'],
  ['What is OpenClaw?','UNKNOWN'],
  ['Status AI Task and Customer Portal','MULTI_PROJECT'],
  ['Status proyek lain','UNKNOWN'],
  ['Lanjutkan Task 900001 AI Task','AI_TASK'],
];
for (const [message, project] of checks) {
  test('documented vocabulary '+JSON.stringify(message),()=>{
    const result=previewCcrDocumentedProject(message);
    assert.equal(result.project,project);
    assert.equal(result.authorization,'NOT_EVALUATED');
    assert.equal(result.automaticDispatch,false);
    assert.equal(result.registrationPerformed,false);
    assert.equal(result.continuationVerified,false);
    if (project === 'UNKNOWN' || project === 'MULTI_PROJECT') assert.equal(result.next,'CLARIFY');
  });
}
test('mapping immutable; explicit preview does not modify official registry',()=>{
  assert.ok(Object.isFrozen(CCR_DOCUMENTED_PROJECT_NAMES));
  assert.ok(CCR_DOCUMENTED_PROJECT_NAMES.every(x=>Object.isFrozen(x)&&Object.isFrozen(x.aliases)));
});
test('documented project changes per message',()=>{
  assert.equal(previewCcrDocumentedProject('Status AI Core').project,'AI_CORE');
  assert.equal(previewCcrDocumentedProject('Status BizPortal').project,'BIZPORTAL');
  assert.equal(previewCcrDocumentedProject('Status').project,'UNKNOWN');
});
