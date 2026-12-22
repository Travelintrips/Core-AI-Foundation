import fs from 'node:fs';
import {requireInternalSopRead} from './internalSopReadGate.ts';
const v=JSON.parse(fs.readFileSync(new URL('./verified-binding.json',import.meta.url))), b=v.binding;
const job={id:b.internalJobId,jobCode:'SOP-READ-INTERNAL-QA',jobType:'noop',payloadJson:{_devSmoke:true,_claimedByWorkerId:b.internalWorkerId,_sopReadAttemptId:b.internalAttemptId}};
await requireInternalSopRead(job,b.internalWorkerId,async binding=>{
 const r=await fetch(process.env.QA_ORIGIN+'/consume',{method:'POST',redirect:'error',cache:'no-store',signal:AbortSignal.timeout(8000),headers:{authorization:'Bearer '+process.env.QA_TOKEN,'Content-Type':'application/json'},body:JSON.stringify(binding)});
 if(!r.ok)throw Error('QA_AUTHORITY_UNAVAILABLE');
 return (await r.json()).admitted;
});
console.log(JSON.stringify({stage:'CORE_INTERNAL_NATIVE_RECEIPT_ADMITTED_QA_NOOP',jobId:b.jobId,eventId:b.eventId,attempt:b.internalAttemptId,fingerprint:v.fingerprint,restoredFromActualIndependentAck:true}));
