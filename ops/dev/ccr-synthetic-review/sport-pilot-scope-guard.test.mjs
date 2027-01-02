import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID,generateKeyPairSync} from 'node:crypto';
import {createCcrSportPilotComposition} from './ccrSportPilotComposition.mjs';
const pub=()=>generateKeyPairSync('ed25519').publicKey.export({type:'spki',format:'pem'});
const now=Date.now();
const scope={ownerId:'fixture',ownerAuthId:randomUUID(),companyId:'5',projectId:'CCR_SPORT_CENTER_DEV_PILOT',
 consentId:'fixture',topic:'SPORT_CENTER',optIn:true,testDataOnly:true,policyVersion:'v1',
 approvalRef:'fixture',approvedAt:now-1000,expiresAt:now+60000};
for(const [name,patch] of Object.entries({wrong_company:{companyId:'999'},wrong_project:{projectId:'other'},wrong_type:{companyId:5},missing_synthetic:{testDataOnly:undefined},not_synthetic:{testDataOnly:false},wrong_topic:{topic:'GENERAL'}})){
 test(name+' is disabled before any dependency call',async()=>{
  let calls=0; const fail=async()=>{calls++;throw Error('unexpected')};
  const p=createCcrSportPilotComposition({environment:'CST-DEV',enabled:true,approvedScopes:[{...scope,...patch}],currentPolicyVersion:'v1',
    verifyIdentity:fail,readSignedEvent:fail,readSignedReview:fail,eventPublicKey:pub(),reviewPublicKey:pub(),runtimePool:{connect:fail},lifecyclePool:{connect:fail}});
  const s={projectId:scope.projectId,taskId:null,eventId:randomUUID()};
  assert.equal((await p.capture({},s)).code,'DISABLED');
  assert.equal((await p.read({},s)).code,'DISABLED');
  assert.equal(calls,0);
 });
}
test('matching scope is not authorization; identity denial prevents DB checkout',async()=>{
 let identityCalls=0,poolCalls=0;
 const connect=async()=>{poolCalls++;throw Error('unexpected')};
 const p=createCcrSportPilotComposition({environment:'CST-DEV',enabled:true,approvedScopes:[scope],currentPolicyVersion:'v1',
   verifyIdentity:async()=>{identityCalls++;throw Error('no authenticated owner')},
   readSignedEvent:async()=>{throw Error('unexpected')},readSignedReview:async()=>{throw Error('unexpected')},
   eventPublicKey:pub(),reviewPublicKey:pub(),runtimePool:{connect},lifecyclePool:{connect}});
 assert.equal((await p.capture({}, {projectId:scope.projectId,taskId:null,eventId:randomUUID()})).code,'DENY_AUTHORITY');
 assert.equal(identityCalls,1);assert.equal(poolCalls,0);
});
