import test from "node:test";
import {createHash} from "node:crypto";
import assert from "node:assert/strict";
import {executeOwnerReviewMultipart} from "./owner-review-multipart.mjs";
const commitment="a".repeat(64),root="owner-review-root";
const work={commandId:"root-id",externalCommandId:root,claimToken:"claim",instruction:"NATIVE_OWNER_REVIEW_MULTIPART_V1",metadata:{ownerReviewMultipart:{mode:"OWNER_REVIEW_MULTIPART_V1",commitment,chunkCount:2}}};
const step=(ordinal)=>({commandId:work.commandId,commitment,chunkCount:2,ordinal,kind:ordinal===3?"SYNTHESIS":"CHUNK",externalCommandId:ordinal===3?root:"owner-review-auto-"+createHash("sha256").update(JSON.stringify(["OWNER_REVIEW_MULTIPART_V1",work.commandId,commitment,ordinal]),"utf8").digest("hex").slice(0,40),instruction:"Perform a read-only technical Owner review. "+ordinal});
test("executes bounded chunks then root synthesis under one lease",async()=>{
 const seen=[],calls=[];
 const answer=await executeOwnerReviewMultipart(work,{isLeaseValid:()=>true,request:async(route,payload)=>{
  calls.push(payload);return step(calls.length);
 },execute:async(w)=>{seen.push(w.externalCommandId);return {ok:true,message:"reply",details:{}};}});
 assert.equal(answer.ok,true);assert.deepEqual(seen,[step(1).externalCommandId,step(2).externalCommandId,root]);
 assert.equal(calls[1].output.ordinal,1);assert.equal(calls[2].output.ordinal,2);
 assert.ok(calls.every(c=>c.claimToken==="claim"));
});
test("rejects wrong step identity without browser work",async()=>{
 let executed=false;
 const answer=await executeOwnerReviewMultipart(work,{isLeaseValid:()=>true,request:async()=>({...step(1),commitment:"b".repeat(64)}),execute:async()=>{executed=true;}});
 assert.equal(answer.ok,false);assert.equal(executed,false);
});
test("does not submit browser response after lease loss",async()=>{
 let valid=true,calls=0;
 const answer=await executeOwnerReviewMultipart(work,{isLeaseValid:()=>valid,request:async()=>{calls++;return step(1)},execute:async()=>{valid=false;return {ok:true,message:"reply"};}});
 assert.equal(answer.ok,false);assert.equal(calls,1);
});
test("retries a lost callback without resubmitting the browser work",async()=>{
 let calls=0,execs=0;
 const answer=await executeOwnerReviewMultipart(work,{isLeaseValid:()=>true,request:async(_route,payload)=>{
  calls++;if(calls===1)return step(1);if(calls===2)throw Error("timeout");return step(payload.output.ordinal+1);
 },execute:async()=>{execs++;return {ok:true,message:"reply",details:{}};}});
 assert.equal(answer.ok,true);assert.equal(execs,3);assert.equal(calls,4);
});


test("rejects a cross-session chunk identity even if its syntax is valid",async()=>{
 let executed=false;
 const answer=await executeOwnerReviewMultipart(work,{isLeaseValid:()=>true,request:async()=>({...step(1),externalCommandId:"owner-review-auto-"+"f".repeat(40)}),execute:async()=>{executed=true;}});
 assert.equal(answer.ok,false);assert.equal(executed,false);
});
