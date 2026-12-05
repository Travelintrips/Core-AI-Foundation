/**
 * Issue #1947 CST-DEV. Verify the EXISTING internal_session cookie only.
 * Reject other JWT purposes signed with the same SESSION_SECRET.
 * Stateless identity check; current Owner row must still be re-read separately.
 * No new accounts, password reset, auth provider or database connection.
 */
import jwt from "jsonwebtoken";

const JWT_SHAPE=/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const MAX_SESSION_SECONDS=12*60*60;

/** Returns only the internal user locator, never grants approval or role access. */
export function verifyEngineeringOwnerCookie(
  token: string,
  expectedOwnerId: number,
  sessionSecret: string | undefined = process.env["SESSION_SECRET"],
): number | null {
  if (typeof token!=="string" || token.length<48 || token.length>4096 ||
      !JWT_SHAPE.test(token) || !Number.isSafeInteger(expectedOwnerId) ||
      expectedOwnerId<=0 || typeof sessionSecret!=="string" ||
      sessionSecret.length<32) return null;
  try {
    const decoded:unknown=jwt.verify(token,sessionSecret,{
      algorithms:["HS256"],maxAge:"12h",clockTolerance:0,
    });
    if (!decoded || typeof decoded!=="object" || Array.isArray(decoded))
      return null;
    const claims=decoded as Record<string,unknown>;
    // issueSessionToken() signs exactly {sub:numeric ID} + JWT iat/exp.
    // Explicitly reject magic-login, password-reset and any extra claim,
    // even if they share the same signing key.
    if (Object.keys(claims).sort().join(",")!=="exp,iat,sub" ||
        claims["sub"]!==expectedOwnerId ||
        !Number.isSafeInteger(claims["sub"]) ||
        !Number.isSafeInteger(claims["iat"]) ||
        !Number.isSafeInteger(claims["exp"])) return null;
    const issued=Number(claims["iat"]),expires=Number(claims["exp"]);
    const now=Math.floor(Date.now()/1000);
    if(issued>now || expires<=now || expires<=issued ||
       expires-issued>MAX_SESSION_SECONDS) return null;
    return expectedOwnerId;
  } catch {
    return null;
  }
}
