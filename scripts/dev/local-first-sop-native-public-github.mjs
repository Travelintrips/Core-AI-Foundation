// Explicit public-source read fallback only. No credential, redirect, mutable
// branch ref, worker or active database access. Private repos fail closed.
import {createHash} from "node:crypto";
const allowedRepo=repo=>/^Travelintrips\/[A-Za-z0-9_.-]+$/.test(repo)||
  ["bizportal/bizportal-app","divarestorxr-dev/Tenant-POS"].includes(repo);
const sha=x=>typeof x==="string"&&/^[a-f0-9]{40}$/.test(x);
const pathOK=x=>typeof x==="string"&&x.length<=512&&/^[A-Za-z0-9_.\/-]+$/.test(x)&&
  !x.split("/").some(p=>!p||p==="."||p==="..");
const blobHash=bytes=>createHash("sha1").update(Buffer.from("blob "+bytes.length+"\0")).update(bytes).digest("hex");
export async function readPublicGitHubPin(pin,{enabled=false,fetchImpl=fetch}={}){
  if(enabled!==true||!pin||!allowedRepo(pin.repo)||!sha(pin.commit)||!sha(pin.blob)||!pathOK(pin.path))
    throw Error("NATIVE_PUBLIC_SOURCE_DENIED");
  const url=new URL("https://api.github.com/repos/"+pin.repo+"/contents/"+pin.path.split("/").map(encodeURIComponent).join("/")+"?ref="+pin.commit);
  const res=await fetchImpl(url,{method:"GET",redirect:"error",cache:"no-store",signal:AbortSignal.timeout(12000),
    headers:{accept:"application/vnd.github+json","user-agent":"CST-SOP-READ-DEV"}});
  if(!res.ok||!res.body||!res.headers.get("content-type")?.toLowerCase().includes("json"))
    throw Error("NATIVE_PUBLIC_SOURCE_UNAVAILABLE");
  const chunks=[];let size=0;
  for await (const chunk of res.body){size+=chunk.length;if(size>1600000)throw Error("NATIVE_PUBLIC_RESPONSE_TOO_LARGE");chunks.push(Buffer.from(chunk));}
  const doc=JSON.parse(Buffer.concat(chunks).toString("utf8"));
  if(doc?.type!=="file"||doc.sha!==pin.blob||doc.encoding!=="base64"||typeof doc.content!=="string"||
    !Number.isSafeInteger(doc.size)||doc.size<1||doc.size>1048576)
    throw Error("NATIVE_PUBLIC_PIN_MISMATCH");
  const bytes=Buffer.from(doc.content.replace(/\r?\n/g,""),"base64");
  if(bytes.length!==doc.size||blobHash(bytes)!==pin.blob)throw Error("NATIVE_PUBLIC_BLOB_MISMATCH");
  return bytes;
}
