import test from "node:test";
import assert from "node:assert/strict";
import {createHash,randomBytes} from "node:crypto";
import {mkdtemp,writeFile,readFile,rm,chmod,unlink} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {verifyPhase0CutoverBundle} from "./issue1947_phase0_cutover_bundle_attestation.mjs";
const KIND="CST_ISSUE1947_RUNTIME_SOURCE_ONLY_STAGED_V2";
const HEAD="d1c294bc29984f4fdfb99ea45240514e5bd785e6";
const hex=bytes=>createHash("sha256").update(bytes).digest("hex");
const deny=/CUTOVER_BUNDLE_ATTESTATION_DENIED/;
async function fixture(){
  const dir=await mkdtemp(join(tmpdir(),"cst-cutover-bundle-"));
  await chmod(dir,0o700);
  const outputs=[];
  for(let i=0;i<9;i++){
    const file=i===0?"engineering-owner-otp-phase0-candidate-standalone.mjs":"chunk-"+i+".mjs";
    const bytes=Buffer.from("export const synthetic="+i+";\n");
    await writeFile(join(dir,file),bytes,{mode:0o600});
    outputs.push({file,bytes:bytes.length,sha256:hex(bytes)});
  }
  const m={kind:KIND,sourceSha:HEAD,sourceGitClean:true,
    compiler:"esbuild 0.27.3",sourceInputs:333,bundleOutputs:9,
    candidateActivated:false,releaseAuthorized:false,prodAuthorized:false,outputs};
  await writeFile(join(dir,"bundle-manifest.json"),JSON.stringify(m),{mode:0o600});
  const files=outputs.map(z=>[z.file,z.bytes,z.sha256])
    .sort((a,b)=>a[0]<b[0]?-1:a[0]>b[0]?1:0);
  const digest=hex(Buffer.from(JSON.stringify([KIND,HEAD,files])));
  return {dir,m,outputs,digest,opts:{bundleDirectory:dir,
    reviewedSourceSha:HEAD,expectedDigestSha256:digest},
    save:async()=>writeFile(join(dir,"bundle-manifest.json"),JSON.stringify(m)),
    cleanup:async()=>rm(dir,{recursive:true,force:true})};
}
test("exact clean pinned bundle with nine files verifies, never authorizes release",async()=>{
  const f=await fixture();try{
    const res=verifyPhase0CutoverBundle(f.opts);
    assert.equal(res.verified,true);assert.equal(res.fileCount,9);
    assert.equal(res.sourceSha,HEAD);assert.equal(res.releaseAuthorized,false);
    assert.equal(res.digestSha256,f.digest);
  }finally{await f.cleanup()}
});
test("wrong expected digest and wrong Git reviewed SHA fail closed",async()=>{
  const f=await fixture();try{
    assert.throws(()=>verifyPhase0CutoverBundle({...f.opts,expectedDigestSha256:"0".repeat(64)}),deny);
    assert.throws(()=>verifyPhase0CutoverBundle({...f.opts,reviewedSourceSha:"0".repeat(40)}),deny);
  }finally{await f.cleanup()}
});
test("tampering any executable file fails the hash verifier",async()=>{
  const f=await fixture();try{
    await writeFile(join(f.dir,f.outputs[4].file),"export const compromised=true;");
    assert.throws(()=>verifyPhase0CutoverBundle(f.opts),deny);
  }finally{await f.cleanup()}
});
test("extra executable module not in the manifest is denied",async()=>{
  const f=await fixture();try{
    await writeFile(join(f.dir,"unreviewed.mjs"),"export const additional=true;");
    assert.throws(()=>verifyPhase0CutoverBundle(f.opts),deny);
  }finally{await f.cleanup()}
});
test("removed output fails; duplicate manifest entries fail",async()=>{
  const f=await fixture();try{
    await unlink(join(f.dir,f.outputs[0].file));
    assert.throws(()=>verifyPhase0CutoverBundle(f.opts),/ENOENT|CUTOVER_BUNDLE_ATTESTATION_DENIED/);
    f.m.outputs[8]=f.m.outputs[7];
    await f.save();
    assert.throws(()=>verifyPhase0CutoverBundle(f.opts),/ENOENT|CUTOVER_BUNDLE_ATTESTATION_DENIED/);
  }finally{await f.cleanup()}
});
test("manifest admitting activation, PROD or release is rejected",async()=>{
  const f=await fixture();try{
    for(const flag of ["candidateActivated","releaseAuthorized","prodAuthorized"]){
      f.m[flag]=true;await f.save();
      assert.throws(()=>verifyPhase0CutoverBundle(f.opts),deny);
      f.m[flag]=false;
    }
  }finally{await f.cleanup()}
});
test("compiler, source input count and source clean proof cannot drift",async()=>{
  const f=await fixture();try{
    f.m.sourceGitClean=false;await f.save();
    assert.throws(()=>verifyPhase0CutoverBundle(f.opts),deny);
    f.m.sourceGitClean=true;f.m.sourceInputs=332;await f.save();
    assert.throws(()=>verifyPhase0CutoverBundle(f.opts),deny);
  }finally{await f.cleanup()}
});
test("invalid manifest and symlink-like path cannot be accepted",async()=>{
  const f=await fixture();try{
    f.m.outputs[0].file="../evil.mjs";await f.save();
    assert.throws(()=>verifyPhase0CutoverBundle(f.opts),deny);
    await writeFile(join(f.dir,"bundle-manifest.json"),"invalid json");
    assert.throws(()=>verifyPhase0CutoverBundle(f.opts),deny);
  }finally{await f.cleanup()}
});

test("a new reviewed build with ten outputs succeeds only with all hashes pinned",async()=>{
  const f=await fixture();try{
    const file="chunk-10.mjs";
    const bytes=Buffer.from("export const newlyReviewedChunk=true;\n");
    await writeFile(join(f.dir,file),bytes,{mode:0o600});
    f.m.outputs.push({file,bytes:bytes.length,sha256:hex(bytes)});
    f.m.bundleOutputs=10;f.m.sourceInputs=340;await f.save();
    const records=f.m.outputs.map(x=>[x.file,x.bytes,x.sha256])
      .sort((a,b)=>a[0]<b[0]?-1:a[0]>b[0]?1:0);
    const digest=hex(Buffer.from(JSON.stringify([KIND,HEAD,records])));
    const result=verifyPhase0CutoverBundle({
      ...f.opts,expectedDigestSha256:digest});
    assert.equal(result.verified,true);
    assert.equal(result.fileCount,10);
    assert.equal(result.releaseAuthorized,false);
  }finally{await f.cleanup()}
});
