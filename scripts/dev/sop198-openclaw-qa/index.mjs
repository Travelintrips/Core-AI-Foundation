import { coordinateSop198 } from './coordinator.mjs';
import { lstat,readFile } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
async function run(e=process.env){
 if(e.CST_SOP198_NATIVE_COORDINATOR!=='1'||!isAbsolute(e.CST_SOP198_CONFIG??''))throw Error('SOP198_DISABLED');
 const st=await lstat(e.CST_SOP198_CONFIG);if(!st.isFile()||st.isSymbolicLink()||st.size>8192||(st.mode&0o077)!==0)throw Error('CONFIG_DENIED');
 const c=JSON.parse(await readFile(e.CST_SOP198_CONFIG,'utf8')),url=new URL(c.endpoint);
 if(c.taskId!==198||c.isolated!==true||url.protocol!=='https:'||!/^sop-qa-[a-f0-9]{12,32}$/.test(url.hostname)||url.port!=='8443'||
 url.pathname!=='/api/ai-tasks/198/sop-native-coordination-qa'||url.search||url.hash||url.username||url.password||!/^[a-f0-9]{64,128}$/.test(e.CST_SOP198_QA_TOKEN??''))throw Error('CONFIG_SCOPE_DENIED');
 async function request(method,part,body){const r=await fetch(url.href+part,{method,redirect:'error',cache:'no-store',signal:AbortSignal.timeout(8000),headers:{authorization:'Bearer '+e.CST_SOP198_QA_TOKEN,'content-type':'application/json'},...(body?{body:JSON.stringify(body)}:{})});if(!r.ok&&r.status!==409)throw Error('AUTHORITY_UNAVAILABLE');return r.json();}
 return coordinateSop198({env:e,readAuthority:()=>request('GET','/status'),submitNext:q=>request('POST','/reserve',{revision:q.expectedRevision,clearance:q.clearanceId,action:q.action})});
}
export default {id:'cst-sop198-coordinate-qa',register(api){
 api.registerCli(({program})=>{program.command('cst-sop198-coordinate-qa').description('One isolated native coordination step, reservation only').action(async()=>{try{const r=await run();console.log(JSON.stringify({runtime:'OPENCLAW_NATIVE_CLI',...r}));}catch{console.error('SOP198_NATIVE_COORDINATION_BLOCKED');process.exitCode=1;}});},{commands:['cst-sop198-coordinate-qa']});
}};
