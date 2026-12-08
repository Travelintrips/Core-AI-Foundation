/**
 * Source-only Phase-0 infrastructure intent audit.
 * No Policy B schema, no API listener, no app DB pool, SMTP, or dispatch.
 *
 * On Linux deploy only with a precreated owner-only (0700) directory
 * under a dedicated service identity. Windows tests validate file logic,
 * but cannot attest Linux owner/group filesystem confinement.
 */
import {randomUUID,createHash,createHmac,timingSafeEqual} from "node:crypto";
import {constants} from "node:fs";
import {lstat,realpath,open,readFile} from "node:fs/promises";
import {isAbsolute,resolve,join} from "node:path";
import {
 PHASE0_PURPOSE,PHASE0_PROJECT,PHASE0_SOURCE_SHA,
 PHASE0_MIGRATION_SHA256,PHASE0_EXPLICIT_ACTION
} from "./issue1947_policy_b_phase0_bootstrap_intent.mjs";

const HEX64=/^[a-f0-9]{64}$/;
const UUID=/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const MAX_BYTES=8192;
const CLAIM_LIFETIME_MS=15*60*1000;
const sha=x=>createHash("sha256").update(x,"utf8").digest("hex");
const mac=(key,x)=>createHmac("sha256",key).update(x,"utf8").digest("hex");
const same=(a,b)=>typeof a==="string"&&typeof b==="string"&&
  HEX64.test(a)&&HEX64.test(b)&&
  timingSafeEqual(Buffer.from(a,"hex"),Buffer.from(b,"hex"));
const invalid=code=>{throw Error("PHASE0_AUDIT_"+code)};
const readKey=s=>{
 if(typeof s!=="string"||!/^[A-Za-z0-9_-]{43}$/.test(s))invalid("KEY");
 const k=Buffer.from(s,"base64url");
 if(k.length!==32||k.toString("base64url")!==s)invalid("KEY");
 return k;
};
async function secureFolder(dir){
 const st=await lstat(dir);
 if(!st.isDirectory()||st.isSymbolicLink())invalid("DIRECTORY");
 if(process.platform!=="win32"){
  if((st.mode&0o077)!==0 || st.uid!==process.getuid())
    invalid("DIRECTORY_PRIVILEGES");
  if(await realpath(dir)!==dir)invalid("DIRECTORY_SYMLINK");
 }
}
async function fsyncFolder(dir){
 if(process.platform==="win32")return; // verified on Linux deployment gate
 const h=await open(dir,constants.O_RDONLY| (constants.O_NOFOLLOW??0));
 try{await h.sync()}finally{await h.close()}
}
function validatePayload(payload,digest,now,requireRecent=true){
 const keys=["action","confirmedAtMs","contextSha256","expiresAtMs",
  "migrationSha256","nonceHash","ownerId","project","purpose","roleState",
  "sessionHash","sourceSha"];
 if(!payload||typeof payload!=="object"||Array.isArray(payload) ||
    Object.keys(payload).sort().join(",")!==keys.slice().sort().join(","))
   invalid("PAYLOAD_KEYS");
 if(payload.purpose!==PHASE0_PURPOSE||payload.project!==PHASE0_PROJECT||
    payload.sourceSha!==PHASE0_SOURCE_SHA||
    payload.migrationSha256!==PHASE0_MIGRATION_SHA256||
    payload.action!==PHASE0_EXPLICIT_ACTION||
    payload.roleState!=="NOLOGIN"||
    !Number.isSafeInteger(payload.ownerId)||payload.ownerId<=0 ||
    ![payload.contextSha256,payload.nonceHash,payload.sessionHash]
      .every(x=>typeof x==="string"&&HEX64.test(x))||
    !Number.isSafeInteger(payload.confirmedAtMs)||
    !Number.isSafeInteger(payload.expiresAtMs)||
    payload.expiresAtMs<=payload.confirmedAtMs ||
    payload.expiresAtMs-payload.confirmedAtMs>120_000 ||
    (requireRecent &&
      (payload.confirmedAtMs>now+30_000 ||
       payload.confirmedAtMs<now-120_000)) ||
    !same(digest,sha(JSON.stringify(payload))))
   invalid("PAYLOAD_SCOPE");
}
export async function createPhase0PrivateAudit({
 directory,secretBase64url,clock=()=>Date.now()
}={}){
 if(typeof directory!=="string"||!isAbsolute(directory)||
    directory.length>1024||resolve(directory)!==directory ||
    typeof clock!=="function")invalid("CONFIGURATION");
 const key=readKey(secretBase64url);
 await secureFolder(directory);
 const filepath=id=>join(directory,"receipt-"+id+".json");
 const claimpath=id=>join(directory,"claim-"+id+".json");
 const read=async(receiptId)=>{
  if(typeof receiptId!=="string"||!UUID.test(receiptId))invalid("RECEIPT_ID");
  await secureFolder(directory);
  const h=await open(filepath(receiptId),constants.O_RDONLY|(constants.O_NOFOLLOW??0));
  let bytes;
  try{
   const st=await h.stat();
   if(!st.isFile()||st.size<64||st.size>MAX_BYTES)invalid("RECEIPT_FILE");
   bytes=await h.readFile({encoding:"utf8"});
  }finally{await h.close()}
  let parsed;
  try{parsed=JSON.parse(bytes)}catch{invalid("RECEIPT_JSON")}
  if(!parsed||typeof parsed!=="object" ||
     Object.keys(parsed).sort().join(",")!==["core","receiptMac"].sort().join(","))
    invalid("RECEIPT_SHAPE");
  const c=parsed.core;
  if(!c||typeof c!=="object"||
     Object.keys(c).sort().join(",")!==["payload","payloadSha256","receiptId","validUntilMs"].sort().join(",")||
     c.receiptId!==receiptId||!Number.isSafeInteger(c.validUntilMs)||
     c.validUntilMs!==c.payload.confirmedAtMs+CLAIM_LIFETIME_MS||
     !same(c.payloadSha256,sha(JSON.stringify(c.payload)))||
     !same(parsed.receiptMac,mac(key,"PHASE0_PRIVATE_RECEIPT_V1:"+JSON.stringify(c))))
    invalid("RECEIPT_MAC");
  validatePayload(c.payload,c.payloadSha256,clock(),false);
  if(clock()>=c.validUntilMs)invalid("RECEIPT_EXPIRED");
  return c;
 };
 return Object.freeze({
  recordDurableIntent:async(payload,digest)=>{
   await secureFolder(directory);
   validatePayload(payload,digest,clock());
   const receiptId=randomUUID();
   const core={receiptId,payloadSha256:digest,
    validUntilMs:payload.confirmedAtMs+CLAIM_LIFETIME_MS,payload};
   const record=JSON.stringify({core,receiptMac:mac(key,
    "PHASE0_PRIVATE_RECEIPT_V1:"+JSON.stringify(core))});
   if(Buffer.byteLength(record,"utf8")>MAX_BYTES)invalid("RECEIPT_TOO_LARGE");
   const h=await open(filepath(receiptId),constants.O_WRONLY|constants.O_CREAT|
    constants.O_EXCL|(constants.O_NOFOLLOW??0),0o600);
   try{await h.writeFile(record+"\n","utf8");await h.sync()}
   finally{await h.close()}
   await fsyncFolder(directory);
   const checked=await read(receiptId);
   if(!same(checked.payloadSha256,digest))invalid("WRITE_READBACK");
   return Object.freeze({stored:true,exclusiveCreateSynced:true,purpose:PHASE0_PURPOSE,
     receiptId,payloadSha256:digest});
  },
  verifyReceipt:async(receiptId,expectedDigest)=>{
   try{
    const c=await read(receiptId);
    return Object.freeze({verified:same(c.payloadSha256,expectedDigest),
     purpose:PHASE0_PURPOSE,scope:"DEV_ONLY_NOLOGIN_SCHEMA",
     canApplySchema:false,policyBOtpRecorded:false,releaseAuthorized:false});
   }catch{return Object.freeze({verified:false,canApplySchema:false})}
  },
  claimOneTime:async(receiptId,expectedDigest)=>{
   const result=await read(receiptId);
   if(!same(result.payloadSha256,expectedDigest))
     invalid("CLAIM_CONTEXT");
   const claim=JSON.stringify({receiptId,claimedAtMs:clock(),
      payloadSha256:result.payloadSha256});
   const h=await open(claimpath(receiptId),constants.O_WRONLY|constants.O_CREAT|
     constants.O_EXCL|(constants.O_NOFOLLOW??0),0o600);
   try{await h.writeFile(claim+"\n","utf8");await h.sync()}
   finally{await h.close()}
   await fsyncFolder(directory);
   return Object.freeze({claimed:true,receiptId,
     purpose:PHASE0_PURPOSE,scope:"DEV_ONLY_NOLOGIN_SCHEMA",
     canApplySchema:false,policyBOtpRecorded:false,
     releaseAuthorized:false,workerDispatchAuthorized:false,
     prodAuthorized:false});
  }
 });
}
