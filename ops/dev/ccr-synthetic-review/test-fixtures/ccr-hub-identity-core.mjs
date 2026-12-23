// Synthetic fixture copy; the provider issuer is deliberately non-operational.
// Source-only: server-side identity port for the existing CCR owner pilot.
// No routes, job execution, credentials, or writes. Default OFF.
const DEV_ISSUER='https://fixture.example.invalid/auth/v1';
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const HUB_ID=/^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/;
const oauthWindow=600000;
const deny=()=>{throw Error('CCR_HUB_IDENTITY_DENIED')};
const normalizeEmail=x=>typeof x==='string'?x.trim().toLowerCase():'';
const token=x=>typeof x==='string'&&x.length>=20&&x.length<=8192&&/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(x);
const decode=x=>JSON.parse(Buffer.from(x.split('.')[1],'base64url').toString('utf8'));
function expires(payload,now){
 if(!Number.isSafeInteger(payload?.exp)||!Number.isSafeInteger(payload?.iat)||
   payload.iat*1000>now||payload.exp*1000<=now)deny();
 return payload.exp*1000;
}
export function createCcrHubIdentityVerifier({environment,enabled=false,verifyHubToken,getVerifiedProviderUser,
 readCurrentOwner,hasActiveSession,readPin,matchesPin,recentGoogleEvidence,clock=Date.now}={}){
 const ready=environment==='CST-DEV'&&enabled===true&&
 [verifyHubToken,getVerifiedProviderUser,readCurrentOwner,hasActiveSession,readPin,matchesPin,recentGoogleEvidence].every(x=>typeof x==='function');
 return async function verifyIdentity(serverContext){
  if(!ready)deny();
  try{
   const hubToken=serverContext?.hubToken, providerToken=serverContext?.providerToken;
   if(!token(hubToken)||!token(providerToken))deny();
   // Verify exact Hub JWT signature (HS256 and configured non-default secret in binding).
   // Never use req.user, browser claims, email-only matching or legacy header-derived roles.
   const app=await verifyHubToken(hubToken);
   const t=clock();
   const appExpiry=expires(app,t);
   if(app.role!=='super_admin'||app.authSource!=='supabase_google_identity'||
      typeof app.id!=='string'||!HUB_ID.test(app.id)||app.companyId!==null||
      typeof app.authSupabaseId!=='string'||!UUID.test(app.authSupabaseId)||
      !Number.isSafeInteger(app.authVerifiedAt)||app.authVerifiedAt>t||t-app.authVerifiedAt>=oauthWindow)deny();
   // Supabase Auth validates the same token online before decoding signed claims.
   const user=await getVerifiedProviderUser(providerToken);
   const claims=decode(providerToken);
   const providerExpiry=expires(claims,clock());
   const email=normalizeEmail(user?.email);
   if(!user||user.id!==app.authSupabaseId||claims.sub!==user.id||
      claims.iss!==DEV_ISSUER||claims.aud!=='authenticated'||claims.role!=='authenticated'||
      typeof claims.session_id!=='string'||!UUID.test(claims.session_id)||
      user.is_anonymous===true||typeof user.email_confirmed_at!=='string'||!email||
      email!==normalizeEmail(app.email))deny();
   const googleAt=recentGoogleEvidence(claims.amr,user.identities,user.app_metadata?.providers,clock(),user.last_sign_in_at);
   if(!Number.isSafeInteger(googleAt)||googleAt>clock()||
      Math.abs(googleAt-app.authVerifiedAt)>90000)deny();
   // Auth-admin pin is mandatory, including for a unique legacy email.
   const pin=readPin(user.app_metadata);
   if(!pin||typeof pin!=='object'||pin.id!==app.id||pin.role!=='super_admin'||pin.company!=='@NULL@')deny();
   const rows=await readCurrentOwner(pin.id,email);
   if(!Array.isArray(rows)||rows.length!==1)deny();
   const row=rows[0];
   if(row.id!==app.id||row.role!=='super_admin'||row.companyId!==null||
      row.isActive!==true||row.loginStatus!=='active'||normalizeEmail(row.email)!==email||!matchesPin(row,pin))deny();
   // Strict session revocation check; no access or ambiguous result => deny.
   // Supabase auth session_id is NOT a ChatGPT/GPT02 binding.
   if(await hasActiveSession(user.id,claims.session_id)!==true)deny();
   const verifiedAt=clock();
   const validUntil=Math.min(verifiedAt+60000,appExpiry,providerExpiry,googleAt+oauthWindow,app.authVerifiedAt+oauthWindow);
   if(validUntil<=verifiedAt)deny();
   return Object.freeze({environment:'CST-DEV',purpose:'CCR_OWNER_PILOT',source:'OFFICIAL_HUB_DEV_UI',
    identityNamespace:'AI_TASK_HUB',appVerified:true,providerVerified:true,canonicalMappingVerified:true,
    currentOwnerVerified:true,active:true,role:'super_admin',hubUserId:row.id,providerPinnedHubUserId:pin.id,
    ownerId:row.id,ownerAuthId:user.id,verifiedAt,validUntil});
  }catch{deny()}
 };
}
