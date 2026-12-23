import test from 'node:test';
import assert from 'node:assert/strict';
import * as base from './base/aiCoreWorkloadRouterService.js';
import * as candidate from './candidate/aiCoreWorkloadRouterService.js';
const registry = Object.freeze([
  {project:'AI_TASK',aliases:['AI Task','AI-Task-Hub']},
  {project:'AI_CORE',aliases:['AI Core','Core AI Foundation']},
  {project:'SPORT_CENTER',aliases:['Sport Center','Sport-Center-Admin']},
  {project:'BIZPORTAL',aliases:['Bizportal']},
  {project:'TENANT',aliases:['Tenant','Tenant POS']},
].map(e=>Object.freeze({...e,aliases:Object.freeze(e.aliases)})));
const cases = [
  ['Apa itu AI Core?','AI_CORE','Q&A','ANSWER_ONLY'],
  ['What is Sport Center?','SPORT_CENTER','Q&A','ANSWER_ONLY'],
  ['Bagaimana AI Task bekerja?','AI_TASK','Q&A','ANSWER_ONLY'],
  ['Diskusi Bizportal','BIZPORTAL','DISKUSI','ANSWER_ONLY'],
  ['Discuss Tenant POS','TENANT','DISKUSI','ANSWER_ONLY'],
  ['Setuju AI Core','AI_CORE','KEPUTUSAN','ANSWER_ONLY'],
  ['I agree Sport Center','SPORT_CENTER','KEPUTUSAN','ANSWER_ONLY'],
  ['Status AI Task','AI_TASK','STATUS','ANSWER_ONLY'],
  ['Check status Bizportal','BIZPORTAL','STATUS','ANSWER_ONLY'],
  ['Buat draft AI Core','AI_CORE','INSTRUKSI_JOB','OFFICIAL_REVIEW_REQUIRED'],
  ['Please create draft Tenant','TENANT','INSTRUKSI_JOB','OFFICIAL_REVIEW_REQUIRED'],
  ['Lanjutkan AI Task','AI_TASK','CONTINUE_JOB','OFFICIAL_REVIEW_REQUIRED'],
  ['Continue Sport Center','SPORT_CENTER','CONTINUE_JOB','OFFICIAL_REVIEW_REQUIRED'],
  ['Lanjut','UNKNOWN','CONTINUE_JOB','CLARIFY'],
  ['Apa itu cuaca?','GENERAL','Q&A','ANSWER_ONLY'],
  ['Apa AI Core dan AI Task?','MULTI_PROJECT','Q&A','CLARIFY'],
  ['Status AI-Core','AI_CORE','STATUS','ANSWER_ONLY'],
  ['Status tenanting','UNKNOWN','STATUS','CLARIFY'],
  ['Status proyek lain','UNKNOWN','STATUS','CLARIFY'],
  ['','UNKNOWN','UNKNOWN','CLARIFY'],
  ['Jangan buat draft AI Core','AI_CORE','UNKNOWN','CLARIFY'],
  ['Buat draft AI Core tanpa perubahan','AI_CORE','INSTRUKSI_JOB','CLARIFY'],
  ['What if AI Core?','AI_CORE','Q&A','CLARIFY'],
  ['Status AI Core worker','AI_CORE','STATUS','OFFICIAL_REVIEW_REQUIRED'],
  ['Setuju AI Core approval','AI_CORE','KEPUTUSAN','OFFICIAL_REVIEW_REQUIRED'],
  ['Lanjutkan Task 900001 AI Task','AI_TASK','CONTINUE_JOB','OFFICIAL_REVIEW_REQUIRED'],
  ['ＡＩ Ｃｏｒｅ status','AI_CORE','UNKNOWN','CLARIFY'],
  ['Status AI Core, Sport Center','MULTI_PROJECT','STATUS','CLARIFY'],
  ['Buat draft AI Core?','AI_CORE','Q&A','ANSWER_ONLY'],
  ['Diskusi AI Task dengan contoh','AI_TASK','DISKUSI','CLARIFY'],
  ['Setuju, lanjutkan AI Core','AI_CORE','KEPUTUSAN','CLARIFY'],
  ['Status AI Task dan buat draft','AI_TASK','STATUS','CLARIFY'],
  ['Diskusi "buat draft AI Core"','AI_CORE','DISKUSI','CLARIFY'],
  ['Status AI Core; resume','AI_CORE','STATUS','CLARIFY'],
];
for (const [message,project,intent,next] of cases) {
  test('advisory '+JSON.stringify(message),()=>{
    const result=candidate.previewCcrConversation(message,registry);
    assert.deepEqual([result.project,result.intent,result.next],[project,intent,next]);
    assert.equal(result.authorization,'NOT_EVALUATED');
    assert.equal(result.automaticDispatch,false);
    assert.equal(result.registrationPerformed,false);
    assert.equal(result.continuationVerified,false);
    assert.deepEqual(candidate.classifyAiCoreWorkload(message),base.classifyAiCoreWorkload(message));
  });
}
test('existing project aliases are supplied, not hardcoded',()=>{
  assert.equal(candidate.previewCcrConversation('Status Alpha',[{project:'AI_CORE',aliases:['Alpha']}]).project,'AI_CORE');
  assert.equal(candidate.previewCcrConversation('Status AI Core',[]).project,'UNKNOWN');
});
test('conflicting aliases hold',()=>{
 const r=candidate.previewCcrConversation('Status Alpha',[{project:'AI_CORE',aliases:['Alpha']},{project:'AI_TASK',aliases:['Alpha']}]);
 assert.equal(r.project,'MULTI_PROJECT'); assert.equal(r.next,'CLARIFY');
});
test('topic changes on each invocation',()=>{
 assert.equal(candidate.previewCcrConversation('Status AI Core',registry).project,'AI_CORE');
 assert.equal(candidate.previewCcrConversation('Status Sport Center',registry).project,'SPORT_CENTER');
 assert.equal(candidate.previewCcrConversation('Status',registry).project,'UNKNOWN');
});
test('existing routing descriptions unchanged',()=>assert.deepEqual(candidate.describeAiCoreWorkloadRouting(),base.describeAiCoreWorkloadRouting()));
test('existing exports retained',()=>assert.deepEqual(Object.keys(candidate).sort(),[...Object.keys(base),'previewCcrConversation','previewCcrDocumentedProject'].sort()));

for (const [message,project,next] of [
 ['What is Project Zephyr?', 'UNKNOWN', 'CLARIFY'],
 ['Status AI Task and Project Zephyr', 'MULTI_PROJECT', 'CLARIFY'],
 ['Status AI Task; implement AI Task', 'AI_TASK', 'CLARIFY'],
 ['Status AI Task. Continue AI Task', 'AI_TASK', 'CLARIFY'],
 ['Status AI Task; please prepare AI Task', 'AI_TASK', 'CLARIFY'],
 ['Status Project AI Task', 'AI_TASK', 'ANSWER_ONLY'],
]) {
 test('independent review integration '+JSON.stringify(message),()=>{
  const result=candidate.previewCcrConversation(message,registry);
  assert.deepEqual([result.project,result.next],[project,next]);
  if(next==='CLARIFY') assert.equal(result.risk,'HOLD');
  assert.equal(result.authorization,'NOT_EVALUATED');
  assert.equal(result.automaticDispatch,false);
  assert.equal(result.registrationPerformed,false);
  assert.equal(result.continuationVerified,false);
  assert.deepEqual(candidate.classifyAiCoreWorkload(message),base.classifyAiCoreWorkload(message));
 });
}

for (const [message,next] of [
 ['Continue AI Task; check status AI Task','CLARIFY'],
 ['Check status AI Task; continue AI Task','CLARIFY'],
 ['Lanjut AI Task. Cek status AI Task','CLARIFY'],
 ['Buat draft AI Task; diskusi AI Task','CLARIFY'],
 ['Status AI Task; status AI Task','ANSWER_ONLY'],
 ['Apa itu AI Task?','ANSWER_ONLY'],
]) {
 test('second independent review integration '+JSON.stringify(message),()=>{
  const result=candidate.previewCcrConversation(message,registry);
  assert.equal(result.project,'AI_TASK');
  assert.equal(result.next,next);
  if(next==='CLARIFY') assert.equal(result.risk,'HOLD');
  assert.equal(result.authorization,'NOT_EVALUATED');
  assert.equal(result.automaticDispatch,false);
  assert.equal(result.registrationPerformed,false);
  assert.equal(result.continuationVerified,false);
  assert.deepEqual(candidate.classifyAiCoreWorkload(message),base.classifyAiCoreWorkload(message));
 });
}

// Exercise every ordered pair of different supported intent families,
// including both Indonesian and English representatives and separators.
const supportedClauses = [
 ['Q&A','Apa itu AI Task?'],['Q&A','What is AI Task?'],
 ['DISKUSI','Diskusi AI Task'],['DISKUSI','Discuss AI Task'],
 ['KEPUTUSAN','Setuju AI Task'],['KEPUTUSAN','I agree AI Task'],
 ['INSTRUKSI_JOB','Buat draft AI Task'],['INSTRUKSI_JOB','Create draft AI Task'],
 ['STATUS','Cek status AI Task'],['STATUS','Check status AI Task'],
 ['CONTINUE_JOB','Lanjut AI Task'],['CONTINUE_JOB','Continue AI Task'],
];
for (const [i,[firstType,first]] of supportedClauses.entries()) {
 for (const [j,[secondType,second]] of supportedClauses.entries()) {
  if(firstType===secondType) continue;
  const separator=['; ','. ',' dan ',' and ','\n'][(i+j)%5];
  const message=first+separator+second;
  test('ordered mixed intent matrix '+i+'/'+j+' '+JSON.stringify(message),()=>{
   const result=candidate.previewCcrConversation(message,registry);
   assert.equal(result.project,'AI_TASK');
   assert.equal(result.next,'CLARIFY');
   assert.equal(result.risk,'HOLD');
   assert.equal(result.authorization,'NOT_EVALUATED');
   assert.equal(result.automaticDispatch,false);
   assert.equal(result.registrationPerformed,false);
   assert.equal(result.continuationVerified,false);
   assert.deepEqual(candidate.classifyAiCoreWorkload(message),base.classifyAiCoreWorkload(message));
  });
 }
}
