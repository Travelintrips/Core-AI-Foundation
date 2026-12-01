import { createHash, createPublicKey, X509Certificate, randomUUID, timingSafeEqual, verify } from "node:crypto";
import { createServer } from "node:https";
import { readFileSync, constants } from "node:fs";
import { lstat, open, rename, unlink } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, normalize } from "node:path";
import { pathToFileURL } from "node:url";

export const TARGET = Object.freeze({
  audience: "CST-DEV/GPT02/READER-CUSTODY/WORKER-ATTESTATION/v2",
  project: "xssrfshdrtdfupgqwfdw",
  scope: "GPT02_READER_CREDENTIAL_CUSTODY_CST_DEV",
  principal: "openclaw-vps-main",
  service: "openclaw-vps-dev-consumer",
});
const ISSUER="CST_DEV_AGENT_CREDENTIAL_ADMIN";
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const SHA=/^[a-f0-9]{64}$/;
const NONCE=/^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/;
const MAX_BYTES=8192, MAX_TTL=60*60*1000;
const HANDOFF_URL="https://dev.cstlogistic.co.id/api/gpt02-reader-custody/publisher-handoff";
const WORKER_FILE="/var/lib/gpt02-worker-proof-public-dev/worker-attestation.json";
const REPLAY_DIR="/var/lib/gpt02-worker-proof-publisher";
const WATERMARK="watermark-v1.json";
const OWNER=Object.freeze({uid:0,gid:0,allowStickyAncestor:false});

function deny(code,status=403){const e=new Error(code);e.code=code;e.status=status;throw e;}
function exactKeys(v,keys){return !!v&&typeof v==="object"&&!Array.isArray(v)&&Object.getPrototypeOf(v)===Object.prototype&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));}
function match(pattern,v){return typeof v==="string"&&pattern.test(v);}
function digest(bytes){return createHash("sha256").update(bytes).digest("hex");}
function validTime(v){return Number.isSafeInteger(v)&&v>=0;}
function trustFromEnv(env){
  const b64=env.GPT02_DEV_CUSTODY_ATTESTOR_PUBLIC_KEY_SPKI_B64,pin=env.GPT02_DEV_CUSTODY_ATTESTOR_PUBLIC_KEY_SPKI_SHA256;
  if(typeof b64!=="string"||b64.length>1024||b64.length%4!==0||!/^[A-Za-z0-9+/]+={0,2}$/.test(b64)||!match(SHA,pin))deny("PUBLISHER_TRUST_UNAVAILABLE",503);
  const der=Buffer.from(b64,"base64");
  if(der.toString("base64")!==b64||digest(der)!==pin)deny("PUBLISHER_TRUST_UNAVAILABLE",503);
  const key=createPublicKey({key:der,type:"spki",format:"der"});
  if(key.asymmetricKeyType!=="ed25519"||!key.export({type:"spki",format:"der"}).equals(der))deny("PUBLISHER_TRUST_UNAVAILABLE",503);
  return key;
}
function canonicalReceipt(r,legacy=false){return {
  ...TARGET,credentialId:r.credentialId,credentialBinding:r.credentialBinding,issuer:ISSUER,
  ...(!legacy?{nonce:r.nonce}:{}),notBefore:r.notBefore,expiresAt:r.expiresAt,
};}
function verifySigned(envelope,key,now,{historical=false,legacy=false}={}){
  if(!exactKeys(envelope,["receipt","signature"]))deny("PUBLISHER_ENVELOPE_INVALID",400);
  const r=envelope.receipt,keys=[...Object.keys(TARGET),"credentialId","credentialBinding","issuer",...(!legacy?["nonce"]:[]),"notBefore","expiresAt"];
  if(!exactKeys(r,keys)||Object.entries(TARGET).some(([k,v])=>r[k]!==v)||r.issuer!==ISSUER||
    !match(UUID,r.credentialId)||!match(SHA,r.credentialBinding)||(!legacy&&!match(NONCE,r.nonce))||
    !validTime(r.notBefore)||!validTime(r.expiresAt)||!validTime(now)||r.notBefore>now||
    (!historical&&r.expiresAt<=now)||r.expiresAt<=r.notBefore||r.expiresAt-r.notBefore>MAX_TTL)
    deny("PUBLISHER_ENVELOPE_INVALID",400);
  if(!match(/^[A-Za-z0-9_-]{85}[AQgw]$/,envelope.signature))deny("PUBLISHER_SIGNATURE_INVALID");
  const sig=Buffer.from(envelope.signature,"base64url"),receipt=canonicalReceipt(r,legacy),bytes=Buffer.from(JSON.stringify(receipt));
  if(sig.length!==64||sig.toString("base64url")!==envelope.signature||!verify(null,bytes,key,sig))deny("PUBLISHER_SIGNATURE_INVALID");
  return Object.freeze({receipt:Object.freeze(receipt),digest:digest(bytes),signature:envelope.signature});
}
export function verifyEnvelope(envelope,key,now=Date.now()){return verifySigned(envelope,key,now);}
function decode(bytes){return JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(bytes));}

async function trustedDirectory(path,leaf,policy){
  const s=await lstat(path);
  if(!s.isDirectory()||s.isSymbolicLink()||
    (leaf?(s.uid!==policy.uid||s.gid!==policy.gid||(s.mode&0o777)!==0o700):
      ((s.uid!==0&&s.uid!==policy.uid)||((s.mode&0o022)!==0&&!(policy.allowStickyAncestor&&s.uid===0&&(s.mode&0o1000)!==0)))))
    deny("PUBLISHER_DIRECTORY_UNSAFE",503);
  return s;
}
async function withDirectory(path,policy,fn){
  if(!isAbsolute(path)||normalize(path)!==path||path==="/")deny("PUBLISHER_DIRECTORY_UNSAFE",503);
  for(let p=path;;p=dirname(p)){await trustedDirectory(p,p===path,policy);if(p==="/")break;}
  const handle=await open(path,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);
  try{
    const initial=await handle.stat();
    const check=async()=>{const current=await trustedDirectory(path,true,policy);
      if(!initial.isDirectory()||initial.uid!==policy.uid||initial.gid!==policy.gid||(initial.mode&0o777)!==0o700||
        initial.dev!==current.dev||initial.ino!==current.ino)deny("PUBLISHER_DIRECTORY_UNSAFE",503);};
    await check();
    return await fn({handle,base:"/proc/self/fd/"+handle.fd,check,policy});
  }finally{await handle.close();}
}
function trustedFile(s,policy){
  if(!s.isFile()||s.uid!==policy.uid||s.gid!==policy.gid||(s.mode&0o777)!==0o600||s.nlink!==1||s.size<1||s.size>MAX_BYTES)
    deny("PUBLISHER_FILE_UNSAFE",503);
}
async function snapshot(dir,name){
  let h;
  try{h=await open(join(dir.base,name),constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);}
  catch(e){if(e?.code==="ENOENT")return null;throw e;}
  try{
    const before=await h.stat();trustedFile(before,dir.policy);
    const b=Buffer.alloc(MAX_BYTES+1);let total=0;
    while(total<b.length){const {bytesRead}=await h.read(b,total,b.length-total,null);if(!bytesRead)break;total+=bytesRead;}
    const after=await h.stat();trustedFile(after,dir.policy);
    if(total!==before.size||total!==after.size||before.dev!==after.dev||before.ino!==after.ino||
      before.mtimeMs!==after.mtimeMs||before.ctimeMs!==after.ctimeMs)deny("PUBLISHER_FILE_UNSAFE",503);
    return {bytes:b.subarray(0,total),stat:after};
  }finally{await h.close();}
}
function sameSnapshot(a,b){
  return a===null||b===null?a===b:
    a.stat.dev===b.stat.dev&&a.stat.ino===b.stat.ino&&a.stat.mtimeMs===b.stat.mtimeMs&&a.stat.ctimeMs===b.stat.ctimeMs&&a.bytes.equals(b.bytes);
}
async function atomicReplace(dir,name,bytes,expected,beforeCommit=async()=>{},finalCheck=()=>{}){
  if(bytes.length<1||bytes.length>MAX_BYTES)deny("PUBLISHER_FILE_UNSAFE",503);
  const tmp=join(dir.base,"."+name+"."+randomUUID()+".tmp");
  let h,owned=false;
  try{
    h=await open(tmp,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);owned=true;
    await h.chmod(0o600);await h.writeFile(bytes);await h.sync();
    const s=await h.stat();trustedFile(s,dir.policy);if(s.size!==bytes.length)deny("PUBLISHER_FILE_UNSAFE",503);
    await h.close();h=undefined;
    await beforeCommit();
    await dir.check();
    if(!sameSnapshot(await snapshot(dir,name),expected))deny("PUBLISHER_TARGET_CHANGED",409);
    finalCheck();
    await rename(tmp,join(dir.base,name));owned=false;await dir.handle.sync();
  }finally{await h?.close().catch(()=>{});if(owned)await unlink(tmp).catch(()=>{});}
}
async function consumeNonce(dir,nonce,proofDigest){
  let h;
  try{
    h=await open(join(dir.base,nonce),constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);
    await h.chmod(0o600);await h.writeFile(proofDigest+"\n");await h.sync();
    trustedFile(await h.stat(),dir.policy);await h.close();h=undefined;await dir.handle.sync();
  }catch(e){if(e?.code==="EEXIST")deny("PUBLISHER_REPLAY_REJECTED",409);throw e;}
  finally{await h?.close().catch(()=>{});}
}
async function readJsonResponse(response){
  if(!response.ok||response.status!==200)deny("PUBLISHER_HANDOFF_NOT_AUTHORIZED",403);
  if(!/^application\/json(?:\s*;|$)/i.test(response.headers.get("content-type")??"")||!response.body)
    deny("PUBLISHER_HANDOFF_INVALID",403);
  const reader=response.body.getReader(),chunks=[];let length=0;
  try{
    for(;;){const {done,value}=await reader.read();if(done)break;length+=value.byteLength;
      if(length>MAX_BYTES)deny("PUBLISHER_HANDOFF_INVALID",403);chunks.push(Buffer.from(value));}
    return decode(Buffer.concat(chunks,length));
  }finally{await reader.cancel().catch(()=>{});reader.releaseLock();}
}
async function authorizeHandoff(token,fetchImpl,expected,key,now){
  const response=await fetchImpl(HANDOFF_URL,{method:"GET",headers:{Authorization:"Bearer "+token,Accept:"application/json", "Cache-Control":"no-store"},signal:AbortSignal.timeout(5000),redirect:"error"});
  const body=await readJsonResponse(response);
  if(!exactKeys(body,["state","envelope","readerE2eVerified","signingPermitted","dispatchPermitted"])||
    body.state!=="PENDING_PUBLICATION"||body.readerE2eVerified!==false||body.signingPermitted!==false||body.dispatchPermitted!==false)
    deny("PUBLISHER_HANDOFF_NOT_AUTHORIZED",403);
  const granted=verifyEnvelope(body.envelope,key,now());
  if(granted.digest!==expected.digest||granted.signature!==expected.signature)deny("PUBLISHER_HANDOFF_MISMATCH",403);
}
function priorTimestamp(existing,key,now){
  if(!existing)return -1;
  try{
    const doc=decode(existing.bytes);
    const legacy=!!doc?.receipt&&!Object.hasOwn(doc.receipt,"nonce");
    const prior=verifySigned(doc,key,now,{historical:true,legacy});
    // Migration is only permitted from an authentic, expired legacy proof.
    if(legacy&&prior.receipt.expiresAt>now)deny("PUBLISHER_LEGACY_PROOF_ACTIVE",409);
    return prior.receipt.notBefore;
  }catch(e){if(e?.code==="PUBLISHER_LEGACY_PROOF_ACTIVE")throw e;deny("PUBLISHER_PRIOR_PROOF_UNSAFE",503);}
}
function watermarkTimestamp(existing,now){
  if(!existing)return -1;
  try{const data=decode(existing.bytes);
    if(!exactKeys(data,["version","notBefore","digest"])||data.version!==1||!validTime(data.notBefore)||
      data.notBefore>now||!match(SHA,data.digest))throw new Error();
    return data.notBefore;
  }catch{deny("PUBLISHER_WATERMARK_UNSAFE",503);}
}
export function createPublisherServer({env=process.env,fetchImpl=fetch,workerPath=WORKER_FILE,replayDir=REPLAY_DIR,now=Date.now,tls,owner=OWNER}={}){
  if(!tls||!Buffer.isBuffer(tls.key)||!Buffer.isBuffer(tls.cert))throw new Error("PUBLISHER_TLS_REQUIRED");
  if(basename(workerPath)!=="worker-attestation.json")throw new Error("PUBLISHER_TARGET_INVALID");
  let queue=Promise.resolve(),queued=0;
  function serialize(fn){
    if(queued>=4)deny("PUBLISHER_BUSY",503);
    queued++;const p=queue.then(fn,fn);queue=p.catch(()=>{});return p.finally(()=>{queued--;});
  }
  const server=createServer({key:tls.key,cert:tls.cert,minVersion:"TLSv1.2"},async(req,res)=>{
    res.setHeader("Cache-Control","no-store");res.setHeader("X-Content-Type-Options","nosniff");
    const send=(status,data)=>res.writeHead(status,{"Content-Type":"application/json"}).end(JSON.stringify(data));
    try{
      if(!env.GPT02_PUBLISHER_BIND_ADDRESS||server.address()?.address!==env.GPT02_PUBLISHER_BIND_ADDRESS)deny("PUBLISHER_BIND_NOT_CONFIGURED",503);
      const key=trustFromEnv(env);
      if(req.method==="GET"&&req.url==="/healthz"){
        await withDirectory(dirname(workerPath),owner,async()=>{});
        await withDirectory(replayDir,owner,async()=>{});
        return send(200,{service:"gpt02-worker-proof-publisher",ready:true,publicationAuthorized:false});
      }
      if(req.method!=="POST"||req.url!=="/v1/worker-attestation")return send(404,{error:"NOT_FOUND"});
      const auth=req.headers.authorization;
      if(typeof auth!=="string"||!/^Bearer [A-Za-z0-9_-]{43,256}$/.test(auth))deny("PUBLISHER_WORKER_AUTH_REQUIRED",401);
      if(!/^application\/json(?:\s*;|$)/i.test(req.headers["content-type"]??""))deny("PUBLISHER_JSON_REQUIRED",415);
      const chunks=[];let size=0;for await(const c of req){size+=c.length;if(size>MAX_BYTES)deny("PUBLISHER_BODY_TOO_LARGE",413);chunks.push(c);}
      let envelope;try{envelope=decode(Buffer.concat(chunks));}catch{deny("PUBLISHER_ENVELOPE_INVALID",400);}
      const verified=verifyEnvelope(envelope,key,now());
      await serialize(async()=>{
        await withDirectory(dirname(workerPath),owner,async dir=>withDirectory(replayDir,owner,async replay=>{
          // Only the matching current Owner-requested handoff can publish.
          await authorizeHandoff(auth.slice(7),fetchImpl,verified,key,now);
          const checkClock=()=>{verifyEnvelope(envelope,key,now());};
          checkClock();
          const prior=await snapshot(dir,basename(workerPath)),mark=await snapshot(replay,WATERMARK);
          // Fail closed on a used nonce without touching the current proof.
          try{await lstat(join(replay.base,verified.receipt.nonce));deny("PUBLISHER_REPLAY_REJECTED",409);}catch(e){if(e?.code!=="ENOENT")throw e;}
          const previous=Math.max(priorTimestamp(prior,key,now()),watermarkTimestamp(mark,now()));
          if(verified.receipt.notBefore<=previous)deny("PUBLISHER_ROLLBACK_REJECTED",409);
          const bytes=Buffer.from(JSON.stringify({receipt:verified.receipt,signature:verified.signature})+"\n");
          await consumeNonce(replay,verified.receipt.nonce,verified.digest);
          await atomicReplace(replay,WATERMARK,Buffer.from(JSON.stringify({version:1,notBefore:verified.receipt.notBefore,digest:verified.digest})+"\n"),mark);
          // Final reauthorization is bounded, just before atomic publication.
          // It cannot make two separate systems transactionally atomic.
          await atomicReplace(dir,basename(workerPath),bytes,prior,
            ()=>authorizeHandoff(auth.slice(7),fetchImpl,verified,key,now),checkClock);
          const after=await snapshot(dir,basename(workerPath));
          if(!after||after.bytes.length!==bytes.length||!timingSafeEqual(after.bytes,bytes))deny("PUBLISHER_READBACK_MISMATCH",503);
          send(201,{state:"WORKER_ATTESTATION_PUBLISHED",project:TARGET.project,principal:TARGET.principal,
            digest:digest(after.bytes),signedReceiptDigest:verified.digest,nonceConsumed:true,
            publicationReadbackVerified:true,runtimeReadbackVerified:false,dbaReceiptPublished:false,
            readerCredentialChanged:false,dispatchPermitted:false});
        }));
      });
    }catch(e){const status=Number.isInteger(e?.status)?e.status:503,code=/^PUBLISHER_[A-Z0-9_]{3,80}$/.test(e?.code??"")?e.code:"PUBLISHER_UNAVAILABLE";
      if(!res.headersSent)send(status,{error:code});}
  });
  server.maxConnections=16;server.headersTimeout=10_000;server.requestTimeout=15_000;server.keepAliveTimeout=2_000;
  return server;
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  const e=process.env,host=e.GPT02_PUBLISHER_BIND_ADDRESS,port=Number(e.GPT02_PUBLISHER_PORT??"18892");
  // This source replaces the legacy host-root service. The launch wrapper
  // publishes only the fixed bridge address from an isolated container.
  if(host!=="0.0.0.0"||port!==18892||e.APP_ENV!=="development"||e.NODE_ENV!=="development"||
    e.GPT02_PUBLISHER_ENABLED!=="true"||e.GPT02_PUBLISHER_CONTAINER_MODE!=="true"||
    e.CREDENTIALS_DIRECTORY!=="/run/publisher-tls")process.exit(78);
  try{
    const credentials=e.CREDENTIALS_DIRECTORY;
    const tls={key:readFileSync(join(credentials,"publisher-tls-key.pem")),cert:readFileSync(join(credentials,"publisher-tls-cert.pem"))};
    const cert=new X509Certificate(tls.cert);
    const hostName="gpt02-publisher.dev.cstlogistic.co.id";
    if(cert.subjectAltName!=="DNS:"+hostName||cert.checkHost(hostName)!==hostName||
      Date.now()<Date.parse(cert.validFrom)||Date.now()>=Date.parse(cert.validTo))throw new Error();
    trustFromEnv(e);
    createPublisherServer({env:e,tls}).listen(port,host,()=>process.stdout.write("GPT02_ISOLATED_PUBLISHER_LISTENING_TLS\n"));
  }catch{process.stdout.write("GPT02_PUBLISHER_START_DENIED\n");process.exit(78);}
}
