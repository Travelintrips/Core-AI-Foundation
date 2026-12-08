/**
 * Issue1947 Phase-0 trusted Hub Owner adapter; executable TypeScript source
 * compiled locally into a disposable API-package subdirectory.
 * NO Google/Hub API, SMTP, database, GitHub or PROD access.
 */
import test from "node:test";
import assert from "node:assert/strict";
import {createRequire} from "node:module";
import {readFileSync,writeFileSync,mkdirSync,mkdtempSync,rmSync} from "node:fs";
import {join,resolve,dirname} from "node:path";
import {fileURLToPath} from "node:url";
import {randomUUID} from "node:crypto";

const repo=resolve(dirname(fileURLToPath(import.meta.url)),"../..");
const api=join(repo,"artifacts","api-server");
const req=createRequire(join(api,"package.json"));
const ts=req("typescript");
const temp=mkdtempSync(join(api,".issue1947-phase0-owner-port-"));
const paths=[
 "src/services/engineeringOwnerSession.ts",
 "src/services/engineeringOwnerOtpScopedOwnerRead.ts",
 "src/services/cstHubGpt02OwnerIdentityVerifier.ts",
 "src/services/engineeringStage2PolicyBPhase0TrustedOwner.ts"
];
let module;
try{
 for(const path of paths){
  const source=join(api,path);
  const code=readFileSync(source,"utf8");
  const out=ts.transpileModule(code,{
   fileName:source,reportDiagnostics:true,
   compilerOptions:{target:ts.ScriptTarget.ES2022,
     module:ts.ModuleKind.ESNext,
     moduleResolution:ts.ModuleResolutionKind.Bundler,
     esModuleInterop:true}
  });
  if(out.diagnostics.some(d=>d.category===ts.DiagnosticCategory.Error))
   throw Error("PHASE0_OWNER_PORT_TS_TRANSPILE_FAILED");
  const dest=join(temp,path.replace(/\.ts$/,".js"));
  mkdirSync(dirname(dest),{recursive:true});
  writeFileSync(dest,out.outputText);
 }
 module=await import(new URL("file:///"+join(temp,"src/services/engineeringStage2PolicyBPhase0TrustedOwner.js").replaceAll("\\","/")).href);
}catch(error){rmSync(temp,{recursive:true,force:true});throw error}

test.after(()=>rmSync(temp,{recursive:true,force:true}));
const bearer=()=>{
 const data=o=>Buffer.from(JSON.stringify(o)).toString("base64url");
 return [data({alg:"HS256",typ:"JWT"}),data({jti:randomUUID(),aud:"gpt02"}),
   Buffer.alloc(32,48).toString("base64url")].join(".");
};
const owner=()=>({
 id:27,email:"owner@example.test",role:"owner",
 accountType:"internal",status:"active",mustChangePassword:false
});
function fixture(override={}){
 const calls=[];
 let authorized=true;
 let user=owner();
 let google={
  id:"google_synthetic-01",email:"owner@example.test",
  role:"super_admin",authSource:"supabase_google_identity",
  authSupabaseId:"11111111-1111-4111-8111-111111111111",
  authVerifiedAt:Date.now()
 };
 const port=module.createPhase0VerifiedOwnerPortFromTrustedPorts({
  expectedOwnerId:27,
  verifyHubGoogleSession:async token=>{
   calls.push("hub");
   if(!token.includes("."))throw Error("bad token");
   return google;
  },
  verifyHubOwnerLink:async()=>{
   calls.push("link");return authorized;
  },
  lookupOwner:async email=>{
   calls.push("rls-owner-read");
   return user && user.email.toLowerCase()===email.toLowerCase()?user:null;
  },
  ...override
 });
 return {port,calls,setAuth:x=>{authorized=x},setUser:x=>{user=x},
   setGoogle:x=>{google=x},getGoogle:()=>google};
}
test("new Phase-0 port binds REAL existing session resolver to 3 trusted steps",async()=>{
 const x=fixture(),result=await x.port.verifyHubOwner(bearer());
 assert.deepEqual(result,{
  identitySource:"VERIFIED_CST_HUB_GOOGLE_SUPERADMIN",
  ownerLinked:true,ownerId:27,role:"owner",accountType:"internal",
  status:"active",mustChangePassword:false,verifiedAtMs:x.getGoogle().authVerifiedAt
 });
 assert.deepEqual(x.calls,["hub","link","rls-owner-read"]);
});
test("JWT-shaped bearer required; cookies and spoofed user labels rejected before IO",async()=>{
 const x=fixture();
 for(const token of ["",undefined,"fake_owner=true", "Bearer 123",
   "a.b.c", "x".repeat(4200)]){
  assert.equal(await x.port.verifyHubOwner(token),null);
 }
 assert.deepEqual(x.calls,[]);
});
test("Hub login must be current Google Super Admin",async()=>{
 for(const changed of [
  {role:"admin"},{authSource:"user_editable_metadata"},
  {authSupabaseId:"broken"},{authVerifiedAt:Date.now()-360_000},
  {authVerifiedAt:Date.now()+90_000}
 ]){
  const x=fixture();
  x.setGoogle({...x.getGoogle(),...changed});
  assert.equal(await x.port.verifyHubOwner(bearer()),null,
    JSON.stringify(Object.keys(changed)));
 }
});
test("revoked Hub owner identity link denies Phase0",async()=>{
 const x=fixture();x.setAuth(false);
 assert.equal(await x.port.verifyHubOwner(bearer()),null);
 assert.deepEqual(x.calls,["hub","link"]);
});
test("signed Google identity email must match scoped DB Owner email",async()=>{
 const x=fixture();x.setGoogle({...x.getGoogle(),email:"other@example.test"});
 assert.equal(await x.port.verifyHubOwner(bearer()),null);
 assert.equal(x.calls.at(-1),"rls-owner-read");
});
test("Owner role and status are rechecked on each request, never cached",async()=>{
 const x=fixture(),token=bearer();
 assert.ok(await x.port.verifyHubOwner(token));
 x.setUser({...owner(),status:"suspended"});
 assert.equal(await x.port.verifyHubOwner(token),null);
 assert.deepEqual(x.calls,["hub","link","rls-owner-read",
  "hub","link","rls-owner-read"]);
});
test("another internal Owner ID cannot substitute pinned user",async()=>{
 const x=fixture();x.setUser({...owner(),id:99});
 assert.equal(await x.port.verifyHubOwner(bearer()),null);
});
test("signed Google identity verifier error fails closed",async()=>{
 const x=fixture({verifyHubGoogleSession:async()=>{throw Error("unavailable")}});
 assert.equal(await x.port.verifyHubOwner(bearer()),null);
});
test("scoped Owner reader errors fail closed without access escalation",async()=>{
 const x=fixture({lookupOwner:async()=>{throw Error("postgres read refused")}});
 assert.equal(await x.port.verifyHubOwner(bearer()),null);
});
test("tampered Owner resolver result cannot fake real bearer mode",async()=>{
 const x=fixture({resolveOwner:async()=>({
  owner:owner(),sessionToken:"unexpected",method:"INTERNAL_COOKIE"
 })});
 assert.equal(await x.port.verifyHubOwner(bearer()),null);
});
test("bad constructor rejects missing or invalid pinned Owner identity",()=>{
 for(const bad of [0,-1,99999999999,1.5]){
  assert.throws(()=>module.createPhase0VerifiedOwnerPortFromTrustedPorts({
   expectedOwnerId:bad,verifyHubGoogleSession:async()=>null,
   verifyHubOwnerLink:async()=>true,lookupOwner:async()=>null
  }),/PHASE0_SIGNED_OWNER_TRUSTED_PORTS_REQUIRED/);
 }
});
test("production constructor refuses a shared writer pool",()=>{
 assert.throws(()=>module.createPhase0LiveExistingOwnerVerifier({
   expectedOwnerId:27,
   restrictedLegacyOwnerPool:{options:{max:10}}
 }),/PHASE0_LEGACY_OWNER_READONLY_POOL_REQUIRED/);
});
test("no OTP, SQL, policy approval, worker dispatch or merge method exported",()=>{
 const x=fixture();
 assert.deepEqual(Object.keys(x.port),["verifyHubOwner"]);
 for(const key of ["approve","issueOtp","applyMigration","sendMail",
   "grantLogin","dispatch","release","merge"]){
  assert.equal(x.port[key],undefined);
 }
});
