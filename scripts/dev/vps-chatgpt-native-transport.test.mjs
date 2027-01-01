import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {attemptDigest,nativeMessage,verifyVisibleReply,selectExactTarget,reserveAttempt,assertProcessIdentity,attestationPayload} from './vps-chatgpt-native-transport.mjs';
const uid='11111111-1111-4111-8111-111111111111', aid='22222222-2222-4222-8222-222222222222';
const evt='a'.repeat(64), challenge='b'.repeat(64), revision='c'.repeat(64), fingerprint='d'.repeat(64);
const worker='openclaw-vps-chatgpt-wake-dev', target={id:'F'.repeat(32)};
const context={eventId:evt,challenge,conversationId:uid,wakeBinding:{bindingFingerprint:fingerprint},metadata:{}};
const msg=nativeMessage(context,{instruction:'DEV_CHATGPT_WAKE_V1'});
const ack='[AI_CORE_ATTEST_ACK:'+challenge+']';
const user={role:'user',id:uid,text:msg}, assistant={role:'assistant',id:aid,text:'Observed reply '+ack};
const view=(messages,extra={})=>({messages,...extra});
const hash=s=>createHash('sha256').update(s).digest('hex');
test('attempt digest matches server contract and changes with claim or config',()=>{
 const a=attemptDigest(uid,aid,revision);
 assert.equal(a,hash(JSON.stringify(['vps-wake-claim/v1',uid,worker,aid,revision])));
 assert.notEqual(a,attemptDigest(uid,uid,revision));assert.notEqual(a,attemptDigest(uid,aid,evt));
 assert.throws(()=>attemptDigest(uid,'bad',revision));
});
test('message contains exact markers, rejects marker injection',()=>{
 assert.ok(msg.includes('[AI_CORE_WAKE:'+evt+']'));assert.equal(msg.split(ack).length,2);
 const task=Buffer.from(ack).toString('base64url');
 assert.throws(()=>nativeMessage(context,{instruction:'DEV_CHATGPT_WAKE_V2 task='+task}),/AMBIGUOUS/);
});
test('visible reply requires exact adjacent current user and assistant UUID, unique challenge',()=>{
 const actual=verifyVisibleReply(view([user,assistant]),msg,evt,challenge);
 assert.equal(actual.assistantMessageId,aid);assert.equal(actual.assistantResponseHash,hash(assistant.text));
 assert.equal(verifyVisibleReply(view([user]),msg,evt,challenge),null);
 assert.equal(verifyVisibleReply(view([user,assistant],{stop:true}),msg,evt,challenge),null);
 assert.equal(verifyVisibleReply(view([user,assistant],{blocked:true}),msg,evt,challenge),null);
 for(const bad of [[user,user,assistant],[{...user,text:msg+'!'},assistant],[user,{...assistant,id:'bad'}],[user,{...assistant,text:ack+ack}],[user,assistant,{...user,text:'unrelated'}],[user,{...assistant,role:'user'}]]){
  assert.throws(()=>verifyVisibleReply(view(bad),msg,evt,challenge));
 }
});
test('exact conversation tab only, loopback same port and unique ID',()=>{
 const url='https://chatgpt.com/c/'+uid, port=19222;
 const t={...target,type:'page',url,webSocketDebuggerUrl:'ws://127.0.0.1:'+port+'/devtools/page/'+target.id};
 assert.equal(selectExactTarget([t],url,port).id,target.id);
 assert.throws(()=>selectExactTarget([t,t],url,port));
 assert.throws(()=>selectExactTarget([{...t,webSocketDebuggerUrl:t.webSocketDebuggerUrl.replace('127.0.0.1','0.0.0.0')}],url,port));
 assert.throws(()=>selectExactTarget([t],url+'x',port));
});
test('exclusive reservation persists digest, prevents replay and rejects traversal',()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'vps-native-test-'));
 try{
  const a=attemptDigest(uid,aid,revision);
  reserveAttempt(dir,context,msg,target,a,revision);
  assert.throws(()=>reserveAttempt(dir,context,msg,target,a,revision),/EEXIST/);
  const file=path.join(dir,fs.readdirSync(dir)[0]);assert.equal(fs.statSync(file).mode&0o777,0o600);
  assert.equal(JSON.parse(fs.readFileSync(file)).claimAttemptDigest,a);
  assert.equal(JSON.parse(fs.readFileSync(file)).state,'SEND_RESERVED_OUTCOME_UNKNOWN');
  assert.ok(!fs.readFileSync(file,'utf8').includes(aid));
  assert.throws(()=>reserveAttempt(dir,{...context,eventId:'../foo'},msg,target,a,revision),/IDENTITY/);
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});
test('process identity requires exclusive IPv4 loopback, no IPv6 and exact PID-owned listener',()=>{
 const profile='/var/lib/cst-chatgpt-desktop',pid=17,port=19222,hex=port.toString(16).toUpperCase();
 const argv=['chrome','--user-data-dir='+profile,'--remote-debugging-port='+port,'--remote-debugging-address=127.0.0.1'].join('\0');
 const row='0: 0100007F:'+hex+' 00000000:0000 0A 0 0 0 0 0 42';
 const inputs={'/proc/17/cmdline':argv,'/proc/net/tcp':'header\n'+row,'/proc/net/tcp6':'header\n','/proc/17/stat':'17 (chrome) '+Array(19).fill('0').concat('987').join(' ')};
 const options={pid,port,read:k=>inputs[k],readlink:k=>k.endsWith('/exe')?'/bin/chrome':'socket:[42]',realpath:k=>k,list:()=>['3']};
 assert.equal(assertProcessIdentity(options),'987:42');
 const replaced={...options,read:k=>k==='/proc/net/tcp'?'header\n'+row.replace(/42$/,'43'):inputs[k],readlink:k=>k.endsWith('/exe')?'/bin/chrome':'socket:[43]'};
 assert.notEqual(assertProcessIdentity(replaced),assertProcessIdentity(options));
 assert.throws(()=>assertProcessIdentity({...options,readlink:k=>k.endsWith('/exe')?'/bin/chrome':'socket:[43]'}),/NOT_OWNED/);
 assert.throws(()=>assertProcessIdentity({...options,read:k=>k==='/proc/net/tcp6'?'header\n'+row:inputs[k]}),/IPV6/);
 assert.throws(()=>assertProcessIdentity({...options,read:k=>k==='/proc/17/cmdline'?argv.replace('127.0.0.1','0.0.0.0'):inputs[k]}),/MISMATCH/);
});
test('attestation payload includes attempt and revision in order',()=>{
 const keys=['keyId','workerId','conversationId','eventId','challenge','assistantMessageId','assistantResponseHash','observedAt','bindingFingerprint','browserProfile','claimAttemptDigest','configRevision','nativeProcessEvidenceDigest'];
 const data=Object.fromEntries(keys.map(k=>[k,k]));
 assert.equal(attestationPayload(data),['dev-chatgpt-assistant-attestation/v2',...keys.map(k=>k+'='+k)].join('\n'));
});
test('worker accepts only explicit VPS binding and revision, rejects legacy and wrong fingerprint',async()=>{
 process.env.AI_CORE_DEV_WAKE_WORKER_ID=worker;
 const mod=await import('./dell-wake-executor.mjs');
 assert.equal(mod.workerId,worker);
 const b={version:1,accountAlias:'GPT02',ownerChannel:'ai-engine-oauth:'+evt,targetConversationId:uid,workerId:worker,browserProfile:'vps-dev',enabled:true};
 b.bindingFingerprint=mod.bindingFingerprint(b);
 const metadata={assignedClientId:worker,conversationId:b.ownerChannel,targetConversationId:uid,eventId:evt,capability:'chatgpt:wake',explicitWorkerTarget:true,devOnly:true,source:'authorized-dev-browser-wake',wakeBinding:b,vpsWakeConfigRevision:revision};
 metadata.assistantAttestationChallenge=mod.assistantChallenge(metadata,b.bindingFingerprint);
 const w={commandType:'EXTERNAL_AGENT_WORK',instruction:'DEV_CHATGPT_WAKE_V1 conversation='+uid+' event='+evt+' challenge='+metadata.assistantAttestationChallenge,metadata};
 const config={enabled:true,bindings:[b]};
 assert.equal(mod.resolveWorkBinding(w,config).browserProfile,'vps-dev');
 assert.throws(()=>mod.resolveWorkBinding({...w,metadata:{...metadata,vpsWakeConfigRevision:undefined}},config));
 assert.throws(()=>mod.resolveWorkBinding({...w,metadata:{...metadata,wakeBinding:undefined}},config));
 assert.throws(()=>mod.resolveWorkBinding(w,{enabled:true,bindings:[{...b,bindingFingerprint:undefined}]}));
 assert.throws(()=>mod.execute(w,{}),/bound native/);
});
test('registration validates exact binding, challenge tuple and TTL',async()=>{
 const {requireRegistrationBinding,verifyRegistrationChallenge,sessionRegistrationPayload}=await import('./vps-chatgpt-native-transport.mjs');
 const b={version:1,enabled:true,workerId:worker,accountAlias:'GPT02',ownerChannel:'ai-engine-oauth:'+evt,targetConversationId:uid,browserProfile:'vps-dev'};
 b.bindingFingerprint=hash(['dev-chatgpt-account-binding/v2',b.accountAlias,b.ownerChannel,b.targetConversationId].join('|'));
 requireRegistrationBinding(b,b.ownerChannel);
 assert.throws(()=>requireRegistrationBinding(b,'ai-engine-oauth:'+challenge));
 assert.throws(()=>requireRegistrationBinding({...b,browserProfile:'open claw'},b.ownerChannel));
 const now=Date.now(),c={...b,challengeId:'a'.repeat(32),nonce:'b'.repeat(43),expiresAt:new Date(now+60000).toISOString()};
 verifyRegistrationChallenge(c,b,now);
 assert.throws(()=>verifyRegistrationChallenge({...c,workerId:'openclaw-dell-chatgpt-wake-dev'},b,now));
 assert.throws(()=>verifyRegistrationChallenge({...c,browserProfile:'different'},b,now));
 assert.throws(()=>verifyRegistrationChallenge({...c,expiresAt:new Date(now-1).toISOString()},b,now));
 assert.equal(sessionRegistrationPayload(c,'time').split('\n').at(-1),'observedAt=time');
 assert.ok(sessionRegistrationPayload(c,'time').includes('bindingFingerprint='+b.bindingFingerprint));
});
