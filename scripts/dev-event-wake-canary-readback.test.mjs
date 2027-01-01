import test from 'node:test';
import assert from 'node:assert/strict';
import { assessReadback, observeDevWake, DEV_BASE } from './dev-event-wake-canary-readback.mjs';
const commandId='11111111-1111-4111-8111-111111111111';
const responseId='22222222-2222-4222-8222-222222222222';
const expected={commandId,responseId};
const row={source:'DEV_DB_RESPONSE_BY_ID',id:responseId,commandId,kind:'COMPLETED',
  e2eCode:'E2E_VERIFIED',deliveryCode:'DELIVERY_CONFIRMED',verifiedAssistantReply:true,
  browserPairingVerified:true,acknowledgedAt:'2027-01-01T00:00:00Z'};
test('positive readback never promotes final ACK',()=>assert.equal(assessReadback(row,expected),'RESPONSE_ACK_READBACK_VERIFIED_FINAL_ACK_UNVERIFIED'));
test('rejects other command, response, source or kind',()=>{
  for(const patch of [{commandId:responseId},{id:commandId},{source:'local-canary'},{kind:'ACK'}])
    assert.equal(assessReadback({...row,...patch},expected),'RESPONSE_IDENTITY_MISMATCH');
});
test('rejects missing attestation or delivery',()=>{
  for(const patch of [{e2eCode:null},{deliveryCode:null},{verifiedAssistantReply:false},{browserPairingVerified:'true'}])
    assert.equal(assessReadback({...row,...patch},expected),'WAKE_EVIDENCE_INCOMPLETE');
});
test('rejects missing or invalid ACK timestamp',()=>{
  for(const timestamp of [null,'invalid',123])
    assert.equal(assessReadback({...row,acknowledgedAt:timestamp},expected),'RESPONSE_ACK_PENDING');
});
test('no network without exact DEV host, identifiers and key',async()=>{
  const fetchImpl=()=>{throw Error('must not call');};
  assert.equal(await observeDevWake({...expected,base:'https://aicore.cstlogistic.co.id/api',readbackKey:'fixture',fetchImpl}),'DEV_HOST_REQUIRED');
  assert.equal(await observeDevWake({...expected,responseId:'vps-local-canary',readbackKey:'fixture',fetchImpl}),'INVALID_OFFICIAL_IDENTIFIERS');
  assert.equal(await observeDevWake({...expected,fetchImpl}),'DEV_AUTH_NOT_PROVISIONED');
});
test('one GET only, rejects redirect, no POST or ACK',async()=>{
  let calls=0;
  const result=await observeDevWake({...expected,readbackKey:'fixture',fetchImpl:async(url,opt)=>{
    calls++;
    assert.equal(url,DEV_BASE+'/ai/coding/bridge/responses/'+responseId+'/readback');
    assert.equal(opt.method,'GET'); assert.equal(opt.redirect,'error');
    return {ok:true,json:async()=>row};
  }});
  assert.equal(calls,1);
  assert.equal(result,'RESPONSE_ACK_READBACK_VERIFIED_FINAL_ACK_UNVERIFIED');
});
test('denied and unavailable fail closed, no retry',async()=>{
  for(const status of [401,403,404,503]){
    let calls=0;
    const result=await observeDevWake({...expected,readbackKey:'fixture',fetchImpl:async()=>{calls++;return {ok:false,status};}});
    assert.equal(calls,1);
    assert.equal(result,[401,403].includes(status)?'DEV_AUTH_DENIED':'DEV_READBACK_UNAVAILABLE');
  }
});
test('transport or invalid JSON fails without exposing error',async()=>{
  assert.equal(await observeDevWake({...expected,readbackKey:'fixture',fetchImpl:async()=>{throw Error('private details');}}),'DEV_READBACK_UNAVAILABLE');
});
