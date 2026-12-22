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

const userPhrasingChecks = [
 ['Berapa hasil 2 + 3?', 'GENERAL', 'Q&A'],
 ['Berapa hasil 2 + 3 AI Task?', 'AI_TASK', 'Q&A'],
 ['Bagaimana status aitask?', 'AI_TASK', 'Q&A'],
 ['Apa fungsi aicore?', 'AI_CORE', 'Q&A'],
 ['Cek sampai mana AI Task', 'AI_TASK', 'STATUS'],
 ['Cek sudah sampai mana Sport Center', 'SPORT_CENTER', 'STATUS'],
 ['Status proyek Tenant', 'TENANT', 'STATUS'],
 ['Apa fungsi tenant?', 'UNKNOWN', 'Q&A'],
 ['Cek sampai mana', 'UNKNOWN', 'STATUS'],
 ['Status aitasking', 'UNKNOWN', 'STATUS'],
 ['Berapa biaya proyek tidak dikenal?', 'UNKNOWN', 'Q&A'],
 ['Lanjut aicore', 'AI_CORE', 'CONTINUE_JOB'],
 ['Apa itu aitask dan aicore?', 'MULTI_PROJECT', 'Q&A'],
];
for (const [message, project, intent] of userPhrasingChecks) {
 test('user phrasing '+JSON.stringify(message),()=>{
  const r=previewCcrDocumentedProject(message);
  assert.deepEqual([r.project,r.intent],[project,intent]);
  assert.equal(r.automaticDispatch,false);
  assert.equal(r.registrationPerformed,false);
  assert.equal(r.authorization,'NOT_EVALUATED');
  if(project==='UNKNOWN'||project==='MULTI_PROJECT') assert.equal(r.next,'CLARIFY');
 });
}

const independentReviewCases = [
 ['What is Project Zephyr?', 'UNKNOWN', 'CLARIFY'],
 ['Apa itu proyek Zephyr?', 'UNKNOWN', 'CLARIFY'],
 ['Status AI Task and Project Zephyr', 'MULTI_PROJECT', 'CLARIFY'],
 ['Status AI Task dan proyek Zephyr', 'MULTI_PROJECT', 'CLARIFY'],
 ['What is Tenant?', 'UNKNOWN', 'CLARIFY'],
 ['Apa itu tenant?', 'UNKNOWN', 'CLARIFY'],
 ['Status project AI Task', 'AI_TASK', 'ANSWER_ONLY'],
 ['Status proyek Tenant', 'TENANT', 'ANSWER_ONLY'],
 ['Status AI Task; implement AI Task', 'AI_TASK', 'CLARIFY'],
 ['Status AI Task. Continue AI Task', 'AI_TASK', 'CLARIFY'],
 ['Status AI Task! silakan siapkan AI Task', 'AI_TASK', 'CLARIFY'],
 ['Status AI Task dan tambahkan AI Task', 'AI_TASK', 'CLARIFY'],
 ['Status AI Task? prepare AI Task', 'AI_TASK', 'CLARIFY'],
 ['Status AI Task\nplease refactor AI Task', 'AI_TASK', 'CLARIFY'],
];
for (const [message,project,next] of independentReviewCases) {
 test('independent review regression '+JSON.stringify(message),()=>{
  const r=previewCcrDocumentedProject(message);
  assert.deepEqual([r.project,r.next],[project,next]);
  if(next==='CLARIFY') assert.equal(r.risk,'HOLD');
  assert.equal(r.authorization,'NOT_EVALUATED');
  assert.equal(r.automaticDispatch,false);
  assert.equal(r.registrationPerformed,false);
  assert.equal(r.continuationVerified,false);
 });
}

const reverseMixedCases = [
 ['Continue AI Task; check status AI Task', 'CLARIFY'],
 ['Check status AI Task; continue AI Task', 'CLARIFY'],
 ['Lanjut AI Task. Cek status AI Task', 'CLARIFY'],
 ['Cek status AI Task. Lanjut AI Task', 'CLARIFY'],
 ['Buat draft AI Task; diskusi AI Task', 'CLARIFY'],
 ['Diskusi AI Task; buat draft AI Task', 'CLARIFY'],
 ['Setuju AI Task; bagaimana AI Task bekerja?', 'CLARIFY'],
 ['Bagaimana AI Task bekerja? Setuju AI Task', 'CLARIFY'],
 ['Status AI Task; setuju AI Task', 'CLARIFY'],
 ['Setuju AI Task; status AI Task', 'CLARIFY'],
 ['Status AI Task; status AI Task', 'ANSWER_ONLY'],
 ['Apa itu AI Task?', 'ANSWER_ONLY'],
 ['Buat draft AI Task?', 'ANSWER_ONLY'],
];
for (const [message,next] of reverseMixedCases) {
 test('second independent review clause order '+JSON.stringify(message),()=>{
  const r=previewCcrDocumentedProject(message);
  assert.equal(r.project,'AI_TASK');
  assert.equal(r.next,next);
  if(next==='CLARIFY') assert.equal(r.risk,'HOLD');
  assert.equal(r.authorization,'NOT_EVALUATED');
  assert.equal(r.automaticDispatch,false);
  assert.equal(r.registrationPerformed,false);
  assert.equal(r.continuationVerified,false);
 });
}
