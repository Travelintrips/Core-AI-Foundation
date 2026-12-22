// Dedicated isolated recovery transport; no shared route or dispatch.
import https from 'node:https';
import fs from 'node:fs';
import {timingSafeEqual} from 'node:crypto';
import {Pool} from 'pg';
const v=JSON.parse(fs.readFileSync(new URL('./verified-binding.json',import.meta.url))), b=v.binding;
const pool=new Pool({host:'qa-db',port:5432,database:'postgres',user:'internal_executor_login',password:process.env.QA_EXECUTOR_PASSWORD,max:1,connectionTimeoutMillis:2000,statement_timeout:2500});
https.createServer({key:fs.readFileSync(new URL('./server.key',import.meta.url)),cert:fs.readFileSync(new URL('./server.crt',import.meta.url)),minVersion:'TLSv1.2'},async(req,res)=>{
 res.setHeader('Content-Type','application/json');res.setHeader('Cache-Control','no-store');
 const h=Buffer.from(req.headers.authorization||''),t=Buffer.from('Bearer '+process.env.QA_TOKEN);
 if(h.length!==t.length||!timingSafeEqual(h,t)){res.statusCode=401;return res.end('{}')}
 if(req.method!=='POST'||req.url!=='/consume'||Date.now()>=v.leaseExpiresAtMs){res.statusCode=403;return res.end('{}')}
 try {
  let body='';for await(const x of req){body+=x;if(body.length>2048){res.statusCode=413;return res.end('{}')}}
  const q=JSON.parse(body);if(Object.keys(q).sort().join(',')!=='attempt,jobId,workerId'||q.jobId!==b.internalJobId||q.workerId!==b.internalWorkerId||q.attempt!==b.internalAttemptId){res.statusCode=403;return res.end('{}')}
  const r=await pool.query('SELECT sop_internal_qa.consume_attempt($1::int,$2::int,$3::uuid) AS admitted',[q.jobId,q.workerId,q.attempt]);res.end(JSON.stringify({admitted:r.rows[0]?.admitted===true}));
 }catch{res.statusCode=503;res.end('{}')}
}).listen(8443,'0.0.0.0',()=>console.log('RESTORE_AUTHORITY_TLS_READY'));
