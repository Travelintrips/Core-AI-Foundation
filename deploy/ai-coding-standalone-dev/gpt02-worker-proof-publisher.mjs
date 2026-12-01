import { createHash, createPublicKey, timingSafeEqual, verify } from "node:crypto";
import { createServer } from "node:https";
import { readFileSync } from "node:fs";
import { constants } from "node:fs";
import { lstat, open, rename, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

export const TARGET = Object.freeze({
  audience: "CST-DEV/GPT02/READER-CUSTODY/WORKER-ATTESTATION/v2",
  project: "xssrfshdrtdfupgqwfdw",
  scope: "GPT02_READER_CREDENTIAL_CUSTODY_CST_DEV",
  principal: "openclaw-vps-main",
  service: "openclaw-vps-dev-consumer",
});
const ISSUER = "CST_DEV_AGENT_CREDENTIAL_ADMIN";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const SHA = /^[a-f0-9]{64}$/;
const NONCE = /^[A-Za-z0-9_-]{43}$/;
const MAX_BYTES = 8192, MAX_TTL = 60 * 60 * 1000;
const BROKER_URL = "https://dev.cstlogistic.co.id/api/gpt02-reader-custody/attestation-request";
const WORKER_FILE = "/run/credentials/gpt02-reader-custody/worker-attestation.json";
const REPLAY_DIR = "/var/lib/gpt02-worker-proof-publisher";

function deny(code, status = 403) { const e = new Error(code); e.code = code; e.status = status; throw e; }
function exactKeys(v, keys) { return !!v && typeof v === "object" && !Array.isArray(v) &&
  Object.getPrototypeOf(v) === Object.prototype && Object.keys(v).length === keys.length && keys.every(k => Object.hasOwn(v,k)); }
function trustFromEnv(env) {
  const b64=env.GPT02_DEV_CUSTODY_ATTESTOR_PUBLIC_KEY_SPKI_B64, pin=env.GPT02_DEV_CUSTODY_ATTESTOR_PUBLIC_KEY_SPKI_SHA256;
  if(typeof b64!=="string"||b64.length>1024||b64.length%4!==0||!/^[A-Za-z0-9+/]+={0,2}$/.test(b64)||!SHA.test(pin??"")) deny("PUBLISHER_TRUST_UNAVAILABLE",503);
  const der=Buffer.from(b64,"base64"), digest=createHash("sha256").update(der).digest("hex");
  if(der.toString("base64")!==b64||digest!==pin) deny("PUBLISHER_TRUST_UNAVAILABLE",503);
  const key=createPublicKey({key:der,type:"spki",format:"der"});
  if(key.asymmetricKeyType!=="ed25519"||!key.export({type:"spki",format:"der"}).equals(der)) deny("PUBLISHER_TRUST_UNAVAILABLE",503);
  return key;
}
function canonicalReceipt(r) { return {
  audience:TARGET.audience,project:TARGET.project,scope:TARGET.scope,principal:TARGET.principal,service:TARGET.service,
  credentialId:r.credentialId,credentialBinding:r.credentialBinding,issuer:ISSUER,
  nonce:r.nonce,notBefore:r.notBefore,expiresAt:r.expiresAt,
};}
export function verifyEnvelope(envelope,key,now=Date.now()) {
  if(!exactKeys(envelope,["receipt","signature"])) deny("PUBLISHER_ENVELOPE_INVALID",400);
  const r=envelope.receipt, keys=[...Object.keys(TARGET),"credentialId","credentialBinding","issuer","nonce","notBefore","expiresAt"];
  if(!exactKeys(r,keys)||Object.entries(TARGET).some(([k,v])=>r[k]!==v)||r.issuer!==ISSUER||!UUID.test(r.credentialId??"")||
    !SHA.test(r.credentialBinding??"")||!NONCE.test(r.nonce??"")||!Number.isSafeInteger(r.notBefore)||
    !Number.isSafeInteger(r.expiresAt)||!Number.isSafeInteger(now)||r.notBefore>now||r.expiresAt<=now||
    r.expiresAt<=r.notBefore||r.expiresAt-r.notBefore>MAX_TTL) deny("PUBLISHER_ENVELOPE_INVALID",400);
  if(typeof envelope.signature!=="string"||!/^[A-Za-z0-9_-]{86}$/.test(envelope.signature)) deny("PUBLISHER_SIGNATURE_INVALID");
  const sig=Buffer.from(envelope.signature,"base64url"), canonical=canonicalReceipt(r);
  if(sig.length!==64||sig.toString("base64url")!==envelope.signature||
    !verify(null,Buffer.from(JSON.stringify(canonical)),key,sig)) deny("PUBLISHER_SIGNATURE_INVALID");
  return Object.freeze({receipt:Object.freeze(canonical),digest:createHash("sha256").update(JSON.stringify(canonical)).digest("hex")});
}
async function assertRootDirectory(path) {
  const s=await lstat(path);
  if(!s.isDirectory()||s.isSymbolicLink()||s.uid!==0||s.gid!==0||(s.mode&0o077)!==0) deny("PUBLISHER_DIRECTORY_UNSAFE",503);
}
async function atomicPublish(path,bytes) {
  const dir=dirname(path); await assertRootDirectory(dir);
  const tmp=join(dir,`.worker-attestation.${process.pid}.${createHash("sha256").update(bytes).digest("hex").slice(0,16)}.tmp`);
  let h;
  try {
    h=await open(tmp,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);
    await h.writeFile(bytes); await h.sync(); const s=await h.stat();
    if(!s.isFile()||s.uid!==0||s.gid!==0||(s.mode&0o077)!==0||s.nlink!==1||s.size!==bytes.length) deny("PUBLISHER_TEMP_UNSAFE",503);
    await h.close(); h=undefined; await rename(tmp,path);
    const d=await open(dir,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);
    try{await d.sync();}finally{await d.close();}
  } catch(e){await h?.close().catch(()=>{});await unlink(tmp).catch(()=>{});throw e;}
}
async function readBack(path,expected) {
  let h;
  try {
    h=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
    const before=await h.stat();
    if(!before.isFile()||before.uid!==0||before.gid!==0||(before.mode&0o077)!==0||before.nlink!==1||before.size<1||before.size>MAX_BYTES) deny("PUBLISHER_READBACK_UNSAFE",503);
    const b=await h.readFile();
    const after=await h.stat();
    if(!after.isFile()||after.dev!==before.dev||after.ino!==before.ino||after.size!==before.size||after.mtimeMs!==before.mtimeMs||
      !b.equals(expected)||!timingSafeEqual(createHash("sha256").update(b).digest(),createHash("sha256").update(expected).digest())) deny("PUBLISHER_READBACK_MISMATCH",503);
    return createHash("sha256").update(b).digest("hex");
  } catch(e) { if(e?.code?.startsWith?.("PUBLISHER_")) throw e; deny("PUBLISHER_READBACK_UNSAFE",503); }
  finally { await h?.close().catch(()=>{}); }
}
async function consumeNonce(path,nonce,digest) {
  await assertRootDirectory(path); const marker=join(path,nonce); let h;
  try{
    h=await open(marker,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);
    await h.writeFile(digest+"\n");await h.sync();await h.close();h=undefined;
    const d=await open(path,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);
    try{await d.sync();}finally{await d.close();}
  }catch(e){await h?.close().catch(()=>{});if(e?.code==="EEXIST")deny("PUBLISHER_REPLAY_REJECTED",409);throw e;}
}
async function brokerBinding(token,fetchImpl) {
  const response=await fetchImpl(BROKER_URL,{method:"GET",headers:{Authorization:`Bearer ${token}`,Accept:"application/json"},signal:AbortSignal.timeout(5000),redirect:"error"});
  if(!response.ok)deny("PUBLISHER_WORKER_AUTH_FAILED",403);
  const body=await response.json(),claim=body?.unsignedRequest;
  if(body?.state!=="AWAITING_AUTHORIZED_WORKER_ATTESTOR"||body.authorizationGranted!==false||
    body.signingPermitted!==false||body.dispatchPermitted!==false||!claim||!UUID.test(claim.credentialId??"")||
    !SHA.test(claim.credentialBinding??""))deny("PUBLISHER_BROKER_BINDING_INVALID",403);
  return claim;
}
let queue=Promise.resolve();
function serialize(fn){const p=queue.then(fn,fn);queue=p.catch(()=>{});return p;}
export function createPublisherServer({env=process.env,fetchImpl=fetch,workerPath=WORKER_FILE,replayDir=REPLAY_DIR,now=Date.now,tls}={}) {
  if(!tls || !Buffer.isBuffer(tls.key) || !Buffer.isBuffer(tls.cert)) throw new Error("PUBLISHER_TLS_REQUIRED");
  const server=createServer({key:tls.key,cert:tls.cert,minVersion:"TLSv1.2"},async(req,res)=>{
    res.setHeader("Cache-Control","no-store");res.setHeader("X-Content-Type-Options","nosniff");
    if(req.method==="GET"&&req.url==="/healthz"){res.writeHead(200,{"Content-Type":"application/json"}).end('{"service":"gpt02-worker-proof-publisher","ready":true}');return;}
    if(req.method!=="POST"||req.url!=="/v1/worker-attestation"){res.writeHead(404,{"Content-Type":"application/json"}).end('{"error":"NOT_FOUND"}');return;}
    try{
      if(!env.GPT02_PUBLISHER_BIND_ADDRESS||server.address()?.address!==env.GPT02_PUBLISHER_BIND_ADDRESS)deny("PUBLISHER_BIND_NOT_CONFIGURED",503);
      const auth=req.headers.authorization;
      if(typeof auth!=="string"||!auth.startsWith("Bearer ")||auth.length<48||auth.length>4096)deny("PUBLISHER_WORKER_AUTH_REQUIRED",401);
      if(!req.headers["content-type"]?.toLowerCase().startsWith("application/json"))deny("PUBLISHER_JSON_REQUIRED",415);
      const chunks=[];let size=0;for await(const c of req){size+=c.length;if(size>MAX_BYTES)deny("PUBLISHER_BODY_TOO_LARGE",413);chunks.push(c);}
      const envelope=JSON.parse(Buffer.concat(chunks).toString("utf8")),verified=verifyEnvelope(envelope,trustFromEnv(env),now());
      const claim=await brokerBinding(auth.slice(7),fetchImpl);
      if(claim.credentialId!==verified.receipt.credentialId||claim.credentialBinding!==verified.receipt.credentialBinding)deny("PUBLISHER_CREDENTIAL_BINDING_MISMATCH",403);
      await serialize(async()=>{
        const bytes=Buffer.from(JSON.stringify(envelope)+"\n");
        await consumeNonce(replayDir,verified.receipt.nonce,verified.digest);
        await atomicPublish(workerPath,bytes);const digest=await readBack(workerPath,bytes);
        res.writeHead(201,{"Content-Type":"application/json"}).end(JSON.stringify({
          state:"WORKER_ATTESTATION_PUBLISHED",project:TARGET.project,principal:TARGET.principal,digest,
          nonceConsumed:true,independentReadback:true,dbaReceiptPublished:false,readerCredentialChanged:false,dispatchPermitted:false,
        }));
      });
    }catch(e){const status=Number.isInteger(e?.status)?e.status:503,code=/^[A-Z0-9_]{3,80}$/.test(e?.code??"")?e.code:"PUBLISHER_UNAVAILABLE";
      if(!res.headersSent)res.writeHead(status,{"Content-Type":"application/json"}).end(JSON.stringify({error:code}));}
  });
  server.headersTimeout=10_000;
  server.requestTimeout=15_000;
  server.keepAliveTimeout=2_000;
  return server;
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  const e=process.env,host=e.GPT02_PUBLISHER_BIND_ADDRESS,port=Number(e.GPT02_PUBLISHER_PORT??"18892");
  if(host!=="172.20.0.1"||port!==18892||e.APP_ENV!=="development"||e.NODE_ENV!=="development"||e.GPT02_PUBLISHER_ENABLED!=="true")process.exit(78);
  const credentials=e.CREDENTIALS_DIRECTORY;
  if(!credentials)process.exit(78);
  const tls={key:readFileSync(join(credentials,"publisher-tls-key.pem")),cert:readFileSync(join(credentials,"publisher-tls-cert.pem"))};
  createPublisherServer({env:e,tls}).listen(port,host,()=>process.stdout.write("GPT02_HOST_PUBLISHER_LISTENING_TLS\n"));
}
