import test from "node:test";
import assert from "node:assert/strict";
import {mkdtemp,cp,writeFile,rm,chmod} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {pathToFileURL} from "node:url";
const stage=async()=>{
 const root=await mkdtemp(join(tmpdir(),"openclaw-sop-source-"));
 const source=new URL("./local-first-sop-openclaw-qa/",import.meta.url);
 await cp(source,root,{recursive:true});
 for(const f of ["local-first-sop-native-client.mjs","local-first-sop-native-public-github.mjs","local-first-sop-pilot.mjs","validate-sop-read.mjs"])await cp(new URL("./"+f,import.meta.url),join(root,f));
 return {root,mod:await import(pathToFileURL(join(root,"index.mjs")))}
};
test("OpenClaw QA receiver default OFF and exact role required",async()=>{
 const {root,mod}=await stage();try{
 await assert.rejects(mod.isolatedAck({}),/OPENCLAW_SOP_QA_DISABLED/);
 await assert.rejects(mod.isolatedAck({CST_SOP_READ_ONCE:"1",CST_SOP_READ_ROLE:"producer",CST_SOP_READ_CONFIG:"/qa/config.json"}),/OPENCLAW_SOP_QA_DISABLED/);
 let registered;
 mod.default.register({registerCli:(fn,options)=>{registered=options.commands;assert.equal(typeof fn,"function")}});
 assert.deepEqual(registered,["cst-sop-read-qa-ack"]);
 }finally{await rm(root,{recursive:true,force:true})}
});
test("OpenClaw receiver rejects nonisolated config and permissive file",async()=>{
 const {root,mod}=await stage();try{
 const file=join(root,"config.json");await writeFile(file,JSON.stringify({role:"receiver",isolated:false,binding:{environment:"CST-DEV"}}),{mode:0o600});
 const env={CST_SOP_READ_ONCE:"1",CST_SOP_READ_ROLE:"receiver",CST_SOP_READ_CONFIG:file};
 await assert.rejects(mod.isolatedAck(env),/OPENCLAW_QA_ROLE_DENIED/);
 await chmod(file,0o644);
 await assert.rejects(mod.isolatedAck(env),/OPENCLAW_QA_CONFIG_DENIED/);
 }finally{await rm(root,{recursive:true,force:true})}
});
