import {createHash} from "node:crypto";
// All steps use the root AI Core lease. Browser work receives a server-issued
// bounded instruction and unique per-chunk external identity. No local receipt.
export async function executeOwnerReviewMultipart(work,{request,execute,isLeaseValid}) {
 const session=work?.metadata?.ownerReviewMultipart;
 const fail=reason=>({ok:false,message:reason,details:{reason}});
 if(session?.mode!=="OWNER_REVIEW_MULTIPART_V1" ||
    !/^[a-f0-9]{64}$/.test(session.commitment||"") ||
    !Number.isSafeInteger(session.chunkCount)||session.chunkCount<1||session.chunkCount>44 ||
    work.instruction!=="NATIVE_OWNER_REVIEW_MULTIPART_V1")return fail("OWNER_REVIEW_MULTIPART_SCOPE_INVALID");
 const chunkId=ordinal=>"owner-review-auto-"+createHash("sha256").update(JSON.stringify([session.mode,work.commandId,session.commitment,ordinal]),"utf8").digest("hex").slice(0,40);
 const route="/ai/agent-runtime/work/"+encodeURIComponent(work.commandId)+"/owner-review-step";
 const payload={clientId:"cst-owner-reviewer",claimToken:work.claimToken};
 let step;
 async function fetchStep(output){
  for(let i=0;i<3;i++){
   if(!isLeaseValid())throw Error("OWNER_REVIEW_MULTIPART_LEASE_LOST");
   try{return await request(route,{...payload,...(output?{output}:{})});}
   catch(error){if(i===2)throw error;}
  }
 }
 try{
  step=await fetchStep();
  let previous=0;
  for(let i=0;i<=session.chunkCount;i++){
   if(!isLeaseValid())return fail("OWNER_REVIEW_MULTIPART_LEASE_LOST");
   if(step?.commandId!==work.commandId || step.commitment!==session.commitment ||
      step.chunkCount!==session.chunkCount || !Number.isSafeInteger(step.ordinal) ||
      step.ordinal<1 || step.ordinal>session.chunkCount+1 ||
      (previous!==0&&step.ordinal!==previous+1) ||
      typeof step.instruction!=="string" || step.instruction.length>20000 ||
      !step.instruction.startsWith("Perform a read-only technical Owner review."))return fail("OWNER_REVIEW_MULTIPART_STEP_INVALID");
   const synthesis=step.kind==="SYNTHESIS";
   if(synthesis ? step.ordinal!==session.chunkCount+1 || step.externalCommandId!==work.externalCommandId :
     step.kind!=="CHUNK" || step.ordinal>session.chunkCount || step.externalCommandId!==chunkId(step.ordinal) ||
     step.externalCommandId===work.externalCommandId)return fail("OWNER_REVIEW_MULTIPART_STEP_ID_INVALID");
   const answer=await execute({...work,instruction:step.instruction,externalCommandId:step.externalCommandId});
   if(!isLeaseValid())return fail("OWNER_REVIEW_MULTIPART_LEASE_LOST");
   if(!answer?.ok)return answer||fail("OWNER_REVIEW_MULTIPART_BROWSER_FAILED");
   if(synthesis)return answer;
   previous=step.ordinal;
   step=await fetchStep({ordinal:previous,message:answer.message,details:answer.details});
  }
 }catch{return fail(isLeaseValid()?"OWNER_REVIEW_MULTIPART_STEP_FAILED":"OWNER_REVIEW_MULTIPART_LEASE_LOST");}
 return fail("OWNER_REVIEW_MULTIPART_STEP_LIMIT");
}

