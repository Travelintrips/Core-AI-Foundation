// Separate native receiver read port; no job claim or execution. QA only.
import https from 'node:https';
import fs from 'node:fs';
import {timingSafeEqual} from 'node:crypto';
import {Pool} from 'pg';
const expected=JSON.parse(fs.readFileSync(new URL('./verified-binding.json',import.meta.url)));
const {binding:b,fingerprint}=expected;
const pool=new Pool({host:'qa-db',port:5432,database:'postgres',user:'native_reader_login',password:process.env.QA_READER_PASSWORD,max:1,connectionTimeoutMillis:2000,statement_timeout:2500});
const server=https.createServer({key:fs.readFileSync(new URL('./server.key',import.meta.url)),cert:fs.readFileSync(new URL('./server.crt',import.meta.url)),minVersion:'TLSv1.2'},async(req,res)=>{
  res.setHeader('Content-Type','application/json');res.setHeader('Cache-Control','no-store');
  const h=Buffer.from(req.headers.authorization||''), t=Buffer.from('Bearer '+process.env.QA_TOKEN);
  if(h.length!==t.length||!timingSafeEqual(h,t)){res.statusCode=401;return res.end('{}')}
  if(req.method!=='GET'||req.url!=='/ack/'+b.eventId){res.statusCode=404;return res.end('{}')}
  try{const x=await pool.query("SELECT payload FROM ai_task_bridge.job_events WHERE job_id=$1::uuid AND event_id=$2 AND kind='SOP_READ_QA_VERIFIED' AND sender='sop-qa-authority'",[b.jobId,'sop-read-verified:'+b.eventId]);
   if(x.rowCount!==1||x.rows[0].payload.fingerprint!==fingerprint||Date.now()>=expected.leaseExpiresAtMs){res.statusCode=409;return res.end('{}')}
   res.end(JSON.stringify({jobId:b.jobId,fingerprint}));}
  catch{res.statusCode=503;res.end('{}')}
});
server.listen(8443,'0.0.0.0',()=>console.log('NATIVE_RECEIVER_TLS_READY'));
