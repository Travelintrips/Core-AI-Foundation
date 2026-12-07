/**
 * CST-DEV #1947: password-authenticated READ-ONLY OTP role canary.
 * Deliberately refuses absent provisioning; no reset, prompt, secret dump,
 * database writes, session-role switching, migration, Owner OTP or PROD.
 * Usage only by an approved operator with a pre-provisioned scoped environment.
 */
"use strict";
const { createRequire } = require("node:module");
const { readFileSync } = require("node:fs");
const { resolve } = require("node:path");
const { createHash, X509Certificate } = require("node:crypto");

const PROJECT="xssrfshdrtdfupgqwfdw";
const HOST="aws-1-ap-southeast-2.pooler.supabase.com";
// Supavisor's pooler login identity includes project suffix, but the real
// PostgreSQL backend role has no tenant suffix. Never compare current_user
// or session_user against the pooler login string.
const BACKEND_ROLE="engineering_owner_otp_dev_login";
const USER=BACKEND_ROLE+"."+PROJECT;
// Certificate DER fingerprint of verified Supabase Root 2021 CA.
// Intentionally distinct from the hash of the PEM file's literal bytes.
// Checked from the trusted VPS CA and by TLS1.3/hostname validation against
// the official Supabase session-pooler endpoint, with no DB credentials.
const TRUSTED_SUPABASE_ROOT_2021_DER_SHA256=
  "807025ad50d4ed219d2c9c7d299c004f824eb00cf7f65afef607d07b72e6cafa";

function pinnedCaMatches(pem,expectedPemSha256){
  if(!Buffer.isBuffer(pem) ||
     !/^[a-f0-9]{64}$/.test(expectedPemSha256)) return false;
  // X509Certificate() inspects the FIRST cert only. node-postgres ssl.ca
  // trusts ALL certificates in the supplied buffer. Reject a bundle, or a
  // pinned first root followed by an attacker-provided additional root
  // would make the DER check meaningless for TLS trust.
  if(!/^-----BEGIN CERTIFICATE-----\r?\n(?:[A-Za-z0-9+/=]{1,76}\r?\n)+-----END CERTIFICATE-----\r?\n?$/.test(
      pem.toString("utf8"))) return false;
  if(createHash("sha256").update(pem).digest("hex")!==expectedPemSha256)
    return false;
  try{
    const cert=new X509Certificate(pem);
    const derHash=createHash("sha256").update(cert.raw).digest("hex");
    return derHash===TRUSTED_SUPABASE_ROOT_2021_DER_SHA256 &&
      Date.parse(cert.validFrom)<=Date.now() &&
      Date.now()<=Date.parse(cert.validTo);
  }catch{return false;}
}

function roleIdentityMatches(rows){
  if(!Array.isArray(rows) || rows.length!==1) return false;
  const x=rows[0];
  return !!x && x.db==="postgres" &&
    x.actor===BACKEND_ROLE && x.login===BACKEND_ROLE &&
    x.can_login===true && x.connection_limit===1 &&
    x.superuser===false && x.bypassrls===false &&
    x.createrole===false && x.createdb===false &&
    x.inherited===false && x.memberships===0;
}
function emit(code,status) {
  process.stdout.write("CST_DEV_OWNER_OTP_ROLE_CANARY="+code+"\n");
  process.exitCode=status;
}
async function main(){
  const env=process.env;
  if(env.APP_ENV!=="development" || env.NODE_ENV==="production" ||
      env.ENGINEERING_OWNER_OTP_PROJECT!==PROJECT){
    emit("BLOCKED_DEV_SCOPE",2);return;
  }
  const raw=env.ENGINEERING_OWNER_OTP_DB_URL;
  const caFile=env.ENGINEERING_OWNER_OTP_CA_PATH;
  const expectedFingerprint=env.ENGINEERING_OWNER_OTP_CA_SHA256;
  if(!raw || !caFile || !expectedFingerprint){
    emit("BLOCKED_CREDENTIAL_NOT_PROVISIONED",2);return;
  }
  let url;
  try{url=new URL(raw);}catch{emit("BLOCKED_DB_URL_INVALID",2);return;}
  if(url.protocol!=="postgresql:" || url.hostname!==HOST ||
     url.port!=="5432" || url.pathname!=="/postgres" ||
     url.username!==USER || url.search!=="" || url.hash!=="" ||
     !url.password || !/^[0-9a-f]{64}$/.test(expectedFingerprint)){
    emit("BLOCKED_DB_TARGET_OR_PIN_INVALID",2);return;
  }
  // Preflight validates the single CA and its hashes before connection.
  // TLS hostname verification occurs during the subsequent TLS handshake.
  let ca;
  try {
    ca=readFileSync(resolve(caFile));
    // An arbitrary CA plus a matching caller-supplied PEM hash is NOT
    // sufficient: also require the independently pinned Supabase root DER.
    if(!pinnedCaMatches(ca,expectedFingerprint)){
      emit("BLOCKED_CA_PIN_MISMATCH",2);return;
    }
  }catch{emit("BLOCKED_CA_UNAVAILABLE",2);return;}

  // Load only the pg driver's installed workspace package. No global app
  // writer, Supabase service role, logger or auth module is imported.
  let Pool;
  try {
    const readDb=createRequire(resolve(__dirname,"../../../../../lib/db/package.json"));
    ({Pool}=readDb("pg"));
  }catch{emit("BLOCKED_PG_CLIENT_UNAVAILABLE",2);return;}
  const pool=new Pool({
    host:HOST, port:5432, database:"postgres", user:USER,
    password:decodeURIComponent(url.password),
    ssl:{ca,servername:HOST,rejectUnauthorized:true},
    max:1,idleTimeoutMillis:1000,connectionTimeoutMillis:5000,
    application_name:"cst-dev-owner-otp-login-canary-readonly",
  });
  let client;
  try{
    client=await pool.connect();
    await client.query("BEGIN READ ONLY");
    const q=await client.query(
      "SELECT current_database() AS db,current_user AS actor,session_user AS login,"+
      "r.rolcanlogin AS can_login,r.rolconnlimit AS connection_limit,"+
      "r.rolsuper AS superuser,r.rolbypassrls AS bypassrls,"+
      "r.rolcreaterole AS createrole,r.rolcreatedb AS createdb,"+
      "r.rolinherit AS inherited,"+
      "(SELECT count(*)::integer FROM pg_auth_members m WHERE m.member=r.oid) AS memberships "+
      "FROM pg_roles r WHERE r.rolname=current_user"
    );
    const ok=roleIdentityMatches(q.rows);
    await client.query("ROLLBACK");
    // A successful TLS-authenticated session is not, by itself, proof of
    // the exact PostgreSQL wire authentication mechanism.
    emit(ok?"PASS_AUTHENTICATED_TLS_ROLE_READONLY":"FAIL_ROLE_SCOPE_MISMATCH",ok?0:1);
  }catch {
    // Never print raw exceptions, TLS certificates, URLs, password or token.
    emit("BLOCKED_CONNECTION_OR_ROLE_AUTH_FAILED",2);
  }finally{
    if(client)client.release();
    await pool.end().catch(()=>undefined);
  }
}
// Offline tests may import the pure assertion without starting any connection.
// Runtime execution still requires the pinned, pre-provisioned DEV-only scope.
if(require.main===module){
  main().catch(()=>emit("BLOCKED_UNEXPECTED_CANARY_FAILURE",2));
}
module.exports={
  BACKEND_ROLE,POOLER_USERNAME:USER,roleIdentityMatches,
  TRUSTED_SUPABASE_ROOT_2021_DER_SHA256,pinnedCaMatches,
};

