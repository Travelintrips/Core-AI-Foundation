import test from "node:test";
import assert from "node:assert/strict";
import {createHash,generateKeyPairSync,sign} from "node:crypto";
import {verifyPersistedGpt02DeepSeekReview,readPersistedGpt02DeepSeekReviewBinding,verifyDeepSeekReviewAttestation,DEEPSEEK_REVIEW_WORKER_ID,DEEPSEEK_REVIEW_ATTESTATION_KEY_ID,DEEPSEEK_PCHP_WORKER_ID,DEEPSEEK_PCHP_ATTESTATION_KEY_ID} from "../../artifacts/api-server/src/services/deepSeekReviewAttestation.ts";
function fixture({decision="PASS",workerId=DEEPSEEK_REVIEW_WORKER_ID,browserProfile="deepseek-dev"}={}){
 const expected={commandId:"11111111-1111-4111-8111-111111111111",responseId:"33333333-3333-4333-8333-333333333333",taskId:"22222222-2222-4222-8222-222222222222",externalCommandId:"deepseek-review:22222222-2222-4222-8222-222222222222:1",sourceSha:"a".repeat(40),workerId,browserProfile};
 const {privateKey,publicKey}=generateKeyPairSync("ed25519");
 const publicKeyDerBase64=publicKey.export({type:"spki",format:"der"}).toString("base64");
 const message="decision="+decision+"\nsynthetic test advisory";
 const promptSha256="b".repeat(64),responseSha256=createHash("sha256").update(message).digest("hex");
 const promptMarker="CST_DEEPSEEK_REVIEW_1234567890ABCDEF";
 const attestation={keyId:workerId===DEEPSEEK_PCHP_WORKER_ID?DEEPSEEK_PCHP_ATTESTATION_KEY_ID:DEEPSEEK_REVIEW_ATTESTATION_KEY_ID,workerId,browserProfile,algorithm:"Ed25519",commandId:expected.commandId,taskId:expected.taskId,externalCommandId:expected.externalCommandId,sourceSha:expected.sourceSha,promptSha256,responseSha256,reviewDecision:decision,conversationUrl:"https://chat.deepseek.com/a/chat/mock-review",receivedAt:"2027-01-01T00:00:00.000Z"};
 const payload=["CST_DEEPSEEK_REVIEW_ATTESTATION_V2",...["keyId","workerId","browserProfile","commandId","taskId","externalCommandId","sourceSha","promptSha256","responseSha256","reviewDecision","conversationUrl","receivedAt"].map(k=>k+"="+attestation[k])].join("\n");
 attestation.signature=sign(null,Buffer.from(payload),privateKey).toString("base64url");
 const metadataJson={workflow:"GPT02_PARTIAL_CONTINUATION_V1",assignedClientId:workerId,completedBy:workerId,browserProfile,sourceSha:expected.sourceSha,capability:"deepseek:review",reviewType:"ADVISORY_READ_ONLY",devOnly:true,noTools:true,noApi:true,expectedPromptSha256:promptSha256,promptMarker};
 const responseDetails={reviewAttestationVerified:true,reviewerAttestation:attestation,workerId,capability:"deepseek:review",reviewType:"ADVISORY_READ_ONLY",browserProfile,apiUsed:false,searchUsed:false,browserObservedSubmission:true,browserObservedAssistantReply:true,reviewDecision:decision,sourceSha:expected.sourceSha,promptSha256,responseSha256,promptMarker,conversationUrl:attestation.conversationUrl};
 const state={callbackProcessingState:"COMPLETED",command:{id:expected.commandId,taskId:expected.taskId,externalCommandId:expected.externalCommandId,source:"ai-core-chat",commandType:"EXTERNAL_AGENT_WORK",status:"COMPLETED",metadataJson},latestResponse:{id:expected.responseId,commandId:expected.commandId,taskId:expected.taskId,kind:"COMPLETED",message,checkpointJson:{clientId:workerId,status:"COMPLETED"},metadataJson:responseDetails}};
 return {state,expected,publicKeyDerBase64};
}
function verifySynthetic(input){const bound=readPersistedGpt02DeepSeekReviewBinding(input);return bound!==null&&verifyDeepSeekReviewAttestation({...bound,publicKeyDerBase64:input.publicKeyDerBase64});}
for(const decision of ["PASS","REVISE"]){
 test("accepts only correlated canonical signed "+decision,()=>assert.equal(verifySynthetic(fixture({decision})),true));
}
for(const decision of ["CONTINUE","RETEST","BLOCKED"]){
 test("rejects legacy "+decision+" even when signed with synthetic key",()=>assert.equal(verifySynthetic(fixture({decision})),false));
}
test("preserves DELL/PCHP explicit worker/profile bindings",()=>{
 const f=fixture({workerId:DEEPSEEK_PCHP_WORKER_ID,browserProfile:"deepseek-vps-dev"});
 assert.equal(verifySynthetic(f),true);
 assert.equal(verifySynthetic({...f,expected:{...f.expected,workerId:DEEPSEEK_REVIEW_WORKER_ID}}),false);
 assert.equal(verifySynthetic(fixture({workerId:DEEPSEEK_PCHP_WORKER_ID,browserProfile:"deepseek-dev"})),false);
});
test("rejects wrong response ID, command, task, source commit, or external command",()=>{
 const f=fixture();
 for(const [key,value] of Object.entries({responseId:"44444444-4444-4444-8444-444444444444",commandId:"44444444-4444-4444-8444-444444444444",taskId:"44444444-4444-4444-8444-444444444444",sourceSha:"c".repeat(40),externalCommandId:"deepseek-review:wrong:1"})){
  assert.equal(verifySynthetic({...f,expected:{...f.expected,[key]:value}}),false,key);
 }
});
test("rejects stale or cross-source metadata, incomplete state, and spoofed verification marker",()=>{
 for(const mutate of [
  f=>f.state.command.source="ai-core",
  f=>f.state.command.status="PROCESSING",
  f=>f.state.callbackProcessingState="QUEUED",
  f=>f.state.command.metadataJson.workflow="OTHER",
  f=>f.state.command.metadataJson.devOnly=false,
  f=>f.state.command.metadataJson.noTools=false,
  f=>f.state.latestResponse.metadataJson.reviewAttestationVerified=false,
  f=>f.state.latestResponse.metadataJson.reviewerAttestation.signature="A".repeat(86),
  f=>f.state.latestResponse.message+=" altered",
  f=>f.state.latestResponse.checkpointJson.clientId="wrong-worker",
  f=>f.state.latestResponse.metadataJson.apiUsed=true,
  f=>f.state.latestResponse.metadataJson.browserObservedAssistantReply=false
 ]){
  const f=fixture();mutate(f);assert.equal(verifySynthetic(f),false);
 }
});
test("synthetic key is not accepted against the real pinned reviewer identity",()=>{
 const f=fixture();
 assert.equal(verifyPersistedGpt02DeepSeekReview(f),false);
});

test("rejects coordinated browser profile substitution after signing",()=>{
 const f=fixture();
 const profile="deepseek-vps-dev";
 f.expected.browserProfile=profile;
 f.state.command.metadataJson.browserProfile=profile;
 f.state.latestResponse.metadataJson.browserProfile=profile;
 f.state.latestResponse.metadataJson.reviewerAttestation.browserProfile=profile;
 assert.equal(verifySynthetic(f),false);
 assert.equal(verifySynthetic(fixture({browserProfile:profile})),true);
});
