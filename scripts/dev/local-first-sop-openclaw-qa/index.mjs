import {lstat,open} from "node:fs/promises";
import {constants} from "node:fs";
import {isAbsolute} from "node:path";
import {createNativeSopTransport,runNativeSopReceiver} from "./local-first-sop-native-client.mjs";
export async function isolatedAck(env=process.env){
 if(env.CST_SOP_READ_ONCE!=="1"||env.CST_SOP_READ_ROLE!=="receiver"||!isAbsolute(env.CST_SOP_READ_CONFIG??""))
   throw Error("OPENCLAW_SOP_QA_DISABLED");
 const path=env.CST_SOP_READ_CONFIG, stat=await lstat(path);
 if(!stat.isFile()||stat.isSymbolicLink()||stat.size>65536||(stat.mode&0o077)!==0)
   throw Error("OPENCLAW_QA_CONFIG_DENIED");
 const handle=await open(path,constants.O_RDONLY|(constants.O_NOFOLLOW??0));
 let cfg;
 try{const current=await handle.stat();if(!current.isFile()||current.size>65536||(current.mode&0o077)!==0||current.dev!==stat.dev||current.ino!==stat.ino)throw Error("OPENCLAW_QA_CONFIG_CHANGED");cfg=JSON.parse(await handle.readFile("utf8"))}finally{await handle.close()}
 if(cfg.role!=="receiver"||cfg.isolated!==true||cfg.binding?.environment!=="CST-DEV")
   throw Error("OPENCLAW_QA_ROLE_DENIED");
 const transport=createNativeSopTransport({endpoint:cfg.endpoint,approvedOrigin:cfg.approvedOrigin,role:"receiver",token:env.CST_SOP_READ_TOKEN,isolated:true});
 return runNativeSopReceiver({binding:cfg.binding,transport,expectedFingerprint:cfg.expectedFingerprint});
}
export default {id:"cst-sop-read-qa-receiver",register(api){
 api.registerCli(({program})=>{
   program.command("cst-sop-read-qa-ack").description("Read one isolated QA SOP_READ receipt").action(async()=>{
     try{const result=await isolatedAck();console.log(JSON.stringify({runtime:"OPENCLAW_NATIVE_CLI",...result}))}
     catch{console.error("OPENCLAW_SOP_QA_BLOCKED");process.exitCode=1}
   });
 },{commands:["cst-sop-read-qa-ack"]});
}};
