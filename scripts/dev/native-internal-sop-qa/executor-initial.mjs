// Run the exact reviewed Core execution boundary in isolation; no real worker.
import fs from 'node:fs';
import assert from 'node:assert/strict';
import {Pool} from 'pg';
import {requireInternalSopRead} from './internalSopReadGate.ts';
const v=JSON.parse(fs.readFileSync(new URL('./verified-binding.json',import.meta.url)));
const b=v.binding;
const pool=new Pool({host:'qa-db',port:5432,database:'postgres',user:'internal_executor_login',password:process.env.QA_EXECUTOR_PASSWORD,max:1,connectionTimeoutMillis:2000,statement_timeout:2500});
try{
const job={id:b.internalJobId,jobCode:'SOP-READ-INTERNAL-QA',jobType:'noop',payloadJson:{_devSmoke:true,_claimedByWorkerId:b.internalWorkerId,_sopReadAttemptId:b.internalAttemptId}};
await requireInternalSopRead(job,b.internalWorkerId,async ({jobId,workerId,attempt})=>{
 const result=await pool.query('SELECT sop_internal_qa.consume_attempt($1::int,$2::int,$3::uuid) AS admitted',[jobId,workerId,attempt]);
 return result.rows[0]?.admitted;
});
assert.equal(job.jobType,'noop');
console.log(JSON.stringify({stage:'CORE_INTERNAL_NATIVE_RECEIPT_ADMITTED_QA_NOOP',jobId:b.jobId,eventId:b.eventId,attempt:b.internalAttemptId,fingerprint:v.fingerprint}));
}finally{await pool.end()}
