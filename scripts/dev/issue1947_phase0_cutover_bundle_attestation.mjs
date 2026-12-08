/**
 * Phase-0 cutover source-only build attestation (NO deployment authority).
 * Called only when explicit CUTOVER opt-in is true, after verified Git HEAD.
 * Refuses a mismatched or mutable bundle; never executes bundled code.
 */
import {createHash} from "node:crypto";
import {lstatSync,realpathSync,readFileSync,readdirSync} from "node:fs";
import {resolve,isAbsolute,join} from "node:path";
const SHA=/^[a-f0-9]{64}$/;
const HEAD=/^[a-f0-9]{40}$/;
const FILE=/^[A-Za-z0-9_.-]+\.mjs$/;
const KIND="CST_ISSUE1947_RUNTIME_SOURCE_ONLY_STAGED_V2";
const deny=()=>{throw Error("CUTOVER_BUNDLE_ATTESTATION_DENIED")};
const hex=bytes=>createHash("sha256").update(bytes).digest("hex");
function protectedDirectory(path){
  if(typeof path!=="string"||path.length>900||!isAbsolute(path)||
     resolve(path)!==path)deny();
  const st=lstatSync(path);
  if(!st.isDirectory()||st.isSymbolicLink()||realpathSync(path)!==path)deny();
  if(process.platform!=="win32"&&
     ((st.mode&0o077)!==0||st.uid!==process.getuid()))deny();
}
function readPrivateFile(path,maxBytes){
  const stat=lstatSync(path);
  if(!stat.isFile()||stat.isSymbolicLink()||
     stat.size<=0||stat.size>maxBytes||realpathSync(path)!==path)deny();
  if(process.platform!=="win32"&&
     ((stat.mode&0o077)!==0||stat.uid!==process.getuid()))deny();
  return readFileSync(path);
}
export function verifyPhase0CutoverBundle({
  bundleDirectory,reviewedSourceSha,expectedDigestSha256
}={}){
  if(!HEAD.test(reviewedSourceSha??"")||!SHA.test(expectedDigestSha256??""))deny();
  protectedDirectory(bundleDirectory);
  let m;
  try {
    m=JSON.parse(readPrivateFile(join(bundleDirectory,"bundle-manifest.json"),256*1024)
      .toString("utf8"));
  } catch {deny()}
  if(m.kind!==KIND||m.sourceSha!==reviewedSourceSha||
     m.sourceGitClean!==true||m.compiler!=="esbuild 0.27.3"||
     !Number.isSafeInteger(m.sourceInputs)||m.sourceInputs<333||
     m.sourceInputs>500||
     !Number.isSafeInteger(m.bundleOutputs)||m.bundleOutputs<2||
     m.bundleOutputs>25||
     m.candidateActivated!==false||m.releaseAuthorized!==false||
     m.prodAuthorized!==false||
     !Array.isArray(m.outputs)||m.outputs.length!==m.bundleOutputs)deny();
  const seen=new Set(),files=[];
  for(const entry of m.outputs) {
    if(!entry||typeof entry.file!=="string"||!FILE.test(entry.file)||
       !SHA.test(entry.sha256??"")||
       !Number.isSafeInteger(entry.bytes)||entry.bytes<=0||
       seen.has(entry.file))deny();
    seen.add(entry.file);
    const bytes=readPrivateFile(join(bundleDirectory,entry.file),4*1024*1024);
    if(bytes.length!==entry.bytes||hex(bytes)!==entry.sha256)deny();
    files.push([entry.file,entry.bytes,entry.sha256]);
  }
  // Reject unlisted executable modules even if the listed hashes match.
  const actualMjs=readdirSync(bundleDirectory).filter(name=>name.endsWith(".mjs"));
  if(actualMjs.length!==seen.size||actualMjs.some(name=>!seen.has(name)))deny();
  // Canonical source+outputs digest with cross-platform ASCII ordering.
  files.sort((a,b)=>a[0]<b[0]?-1:a[0]>b[0]?1:0);
  const digest=hex(Buffer.from(JSON.stringify([
    KIND,reviewedSourceSha,files
  ]),"utf8"));
  if(digest!==expectedDigestSha256)deny();
  return Object.freeze({verified:true,sourceSha:reviewedSourceSha,
    digestSha256:digest,fileCount:files.length,releaseAuthorized:false});
}
